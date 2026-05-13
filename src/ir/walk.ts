import type { FigmaNode } from '../input/types.js';
import type { Bounds } from './bbox.js';
import { resolveDefaults, type NodeDefaults } from './defaults.js';
import {
  IDENTITY,
  aabbOfRect,
  multiply,
  nodeLocalTransform,
  type Affine,
} from './affine.js';

export interface IRNode {
  source: FigmaNode;
  type: string;
  name: string;
  depth: number;
  /** Axis-aligned bbox of the node's local rect under `absoluteTransform`. */
  absoluteBounds: Bounds;
  /** Full affine (parent · local). Raster/path code needs this to rotate/scale. */
  absoluteTransform: Affine;
  /** Width/height in the node's own local frame. */
  localSize: { width: number; height: number };
  defaults: NodeDefaults;
  children: IRNode[];
  parent: IRNode | null;
}

export interface IRTree {
  root: IRNode;
  nodeCount: number;
}

/**
 * Skip nodes that a PSD writer never wants (document/canvas wrappers).
 * fig2json roots at "0:0" which is often a DOCUMENT; the first meaningful
 * artboard lives deeper. We keep the outermost FRAME/GROUP as PSD root.
 *
 * Multi-page handling: a Figma `Document` has one CANVAS per page. The
 * default render behaviour was to follow `children[0]` only, dropping every
 * page beyond the first. Now we collapse all CANVAS pages into one synthetic
 * CANVAS whose children are every page's top-level frames, shifted so each
 * page lands in its own column with a gutter — same trick `basic`'s real
 * canvas already uses, so the rest of the pipeline doesn't need to know
 * pages exist.
 */
const PAGE_GUTTER = 200;

function findRootFrame(node: FigmaNode): FigmaNode {
  if (node.type === 'DOCUMENT') {
    const pages = (node.children ?? []).filter((c) => c.type === 'CANVAS');
    if (pages.length > 1) return mergePagesIntoSyntheticCanvas(pages);
    const first = node.children?.[0];
    if (first) return findRootFrame(first);
  }
  // For CANVAS with a single frame-like child, unwrap it.
  // Otherwise keep CANVAS as root so all page children are included.
  if (node.type === 'CANVAS') {
    const kids = node.children ?? [];
    if (kids.length === 1 && kids[0]) return findRootFrame(kids[0]);
  }
  return node;
}

/** Merge per-page top-level frames into one CANVAS, shifting each page's
 *  frames horizontally so adjacent pages don't overlap. Each page's frames
 *  are wrapped in a synthetic GROUP so the writer keeps them as a folder. */
function mergePagesIntoSyntheticCanvas(pages: FigmaNode[]): FigmaNode {
  const merged: FigmaNode[] = [];
  let xCursor = 0;
  for (const page of pages) {
    const frames = (page.children ?? []).filter((c) => (c.size?.x ?? 0) > 0 && (c.size?.y ?? 0) > 0);
    if (frames.length === 0) continue;
    let pageMinX = Infinity;
    let pageMaxX = -Infinity;
    for (const f of frames) {
      const x = f.transform?.x ?? 0;
      const w = f.size?.x ?? 0;
      if (x < pageMinX) pageMinX = x;
      if (x + w > pageMaxX) pageMaxX = x + w;
    }
    if (!Number.isFinite(pageMinX)) continue;
    const offset = xCursor - pageMinX;
    const shifted = frames.map((f) => shiftFrameX(f, offset));
    merged.push({
      type: 'GROUP',
      name: page.name ?? 'Page',
      children: shifted,
    });
    xCursor += (pageMaxX - pageMinX) + PAGE_GUTTER;
  }
  return {
    type: 'CANVAS',
    name: 'Document',
    children: merged,
  };
}

function shiftFrameX(node: FigmaNode, dx: number): FigmaNode {
  if (dx === 0) return node;
  const transform = node.transform ?? { x: 0, y: 0 };
  return {
    ...node,
    transform: { ...transform, x: (transform.x ?? 0) + dx, y: transform.y ?? 0 },
  };
}

function build(
  source: FigmaNode,
  parent: IRNode | null,
  depth: number,
  parentAbs: Affine,
): { node: IRNode; count: number } {
  const localXform = nodeLocalTransform(source);
  const absoluteTransform = multiply(parentAbs, localXform);
  const width = source.size?.x ?? 0;
  const height = source.size?.y ?? 0;
  const absoluteBounds = aabbOfRect(absoluteTransform, width, height);

  const ir: IRNode = {
    source,
    type: String(source.type),
    name: typeof source.name === 'string' && source.name.length > 0 ? source.name : source.type,
    depth,
    absoluteBounds,
    absoluteTransform,
    localSize: { width, height },
    defaults: resolveDefaults(source),
    children: [],
    parent,
  };

  let count = 1;
  const kids = source.children ?? [];
  for (const child of kids) {
    const { node, count: subCount } = build(child, ir, depth + 1, absoluteTransform);
    ir.children.push(node);
    count += subCount;
  }

  // For group-like nodes without explicit size, derive bounds from children.
  if (ir.absoluteBounds.width === 0 && ir.absoluteBounds.height === 0 && ir.children.length > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const c of ir.children) {
      const b = c.absoluteBounds;
      if (b.width <= 0 && b.height <= 0) continue;
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height);
    }
    if (Number.isFinite(minX)) {
      ir.absoluteBounds = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    }
  }

  return { node: ir, count };
}

export function buildIR(document: FigmaNode): IRTree {
  const rootSource = findRootFrame(document);
  const { node, count } = build(rootSource, null, 0, IDENTITY);
  return { root: node, nodeCount: count };
}

/**
 * Build IR rooted at a specific FigmaNode without going through
 * `findRootFrame`'s document/canvas unwrapping or page-merging. Used by the
 * per-layer export pipeline, which feeds the IR builder one top-level layer
 * at a time so each layer becomes its own PSD.
 *
 * `scale` injects a uniform zoom at the root by seeding the parent absolute
 * transform with `[scale, 0, 0, scale, 0, 0]` instead of identity. Every
 * descendant inherits it via `multiply(parentAbs, localXform)`, so absolute
 * bounds, raster canvas sizes, and stroke widths all come out at `scale`×
 * automatically. Effect/text-layer fields that bypass the canvas transform
 * (drop-shadow distance, fontSize for the embedded text data) need to be
 * scaled separately by the writer — see `mapEffects` / `buildTextLayerData`.
 */
export function buildIRFromNode(source: FigmaNode, scale: number = 1): IRTree {
  const parentAbs: Affine = scale === 1 ? IDENTITY : [scale, 0, 0, scale, 0, 0];
  const { node, count } = build(source, null, 0, parentAbs);
  return { root: node, nodeCount: count };
}

export function walkIR(node: IRNode, visitor: (n: IRNode) => void): void {
  visitor(node);
  for (const c of node.children) walkIR(c, visitor);
}

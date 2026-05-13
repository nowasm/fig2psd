import { createCanvas, Path2D } from '@napi-rs/canvas';
import type { Layer, LayerMaskData } from 'ag-psd';
import type { IRNode } from '../ir/walk.js';
import { clampToVisibleRegion } from '../ir/clip.js';
import type { RasterResult } from '../render/rasterize.js';
import { rasterizeNode } from '../render/rasterize.js';
import { buildShapePath } from '../render/paths.js';
import { mapBlendMode } from './blend.js';
import { mapEffects } from './effects.js';
import { buildTextLayerData } from './text.js';

const GROUP_TYPES = new Set(['FRAME', 'GROUP', 'SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'CANVAS']);

function hasPaintable(node: IRNode): boolean {
  const s = node.source;
  const fills = (s.fillPaints ?? []).some((p) => p.visible !== false && (p.opacity ?? 1) > 0);
  const strokes = (s.strokePaints ?? []).some((p) => p.visible !== false && (p.opacity ?? 1) > 0);
  return fills || strokes;
}

/** True when any descendant (not counting `node` itself) is also a hydrated
 *  component instance. Lets the outer structure stay as a folder while
 *  each leaf-icon instance flattens into its own pixel layer. */
function containsNestedHydratedInstance(node: IRNode): boolean {
  for (const c of node.children) {
    if (c.source.hydratedFromComponent) return true;
    if (containsNestedHydratedInstance(c)) return true;
  }
  return false;
}

/** Hard cap on mask raster area. ~256M px ≈ 1 GB of RGBA pixels — past this
 *  Skia tends to fail and a folder rendered without a clip mask is a better
 *  outcome than the whole conversion aborting. */
const MAX_MASK_AREA = 16384 * 16384;

/**
 * Rasterise the frame's shape (its local rect, respecting corner radii or
 * vector geometry) as a grayscale mask canvas. Attached to the emitted
 * group folder, Photoshop uses it to clip every descendant — exactly what
 * Figma's `clipsContent: true` flag means at render time.
 *
 * `defaultColor: 0` marks "outside the mask bounds is hidden", so any
 * descendant pixel that lands outside the mask's bbox gets hidden. Inside
 * the bbox, the grayscale canvas decides visibility: white pixels show the
 * layer, transparent/black hide it.
 *
 * Frames with `strokeAlign: OUTSIDE` need the mask EXPANDED past the path
 * by `strokeWeight` so the bg layer's outside-stroke pixels survive — the
 * synthetic bg layer that carries the frame's own paint is a child of
 * the same folder and would otherwise get its outside-stroke band sliced
 * off (visible on the wallet's "Ethereum" coin card, where an 8 px
 * OUTSIDE stroke vanished entirely against the bg). Figma's clipsContent
 * applies to descendants only, so the frame's OWN paint semantically
 * belongs outside the clip; expanding the mask to cover the bg's full
 * extent is the simplest approximation that keeps that paint visible
 * without restructuring the layer hierarchy.
 */
function buildClipMask(
  node: IRNode,
  rootOffsetX: number,
  rootOffsetY: number,
): LayerMaskData | null {
  // How far past the path the frame's own paint reaches: stroke half-
  // weight or full weight depending on alignment.
  const overhang = clipMaskOverhang(node);
  let bb = clampToVisibleRegion(node, node.absoluteBounds);
  if (!bb || bb.width <= 0 || bb.height <= 0) return null;
  if (overhang > 0) {
    bb = {
      x: bb.x - overhang,
      y: bb.y - overhang,
      width: bb.width + overhang * 2,
      height: bb.height + overhang * 2,
    };
  }
  const width = Math.max(1, Math.ceil(bb.width));
  const height = Math.max(1, Math.ceil(bb.height));
  if (width * height > MAX_MASK_AREA) {
    if (process.env.FIG_TRACE) {
      console.error(`[clip] skipping mask for ${node.name}: ${width}x${height} exceeds cap`);
    }
    return null;
  }
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const [a, b, c, d, e, f] = node.absoluteTransform;
  ctx.setTransform(a, b, c, d, e - bb.x, f - bb.y);

  const path = new Path2D();
  buildShapePath(
    path as unknown as Parameters<typeof buildShapePath>[0],
    node.source,
    { x: 0, y: 0, width: node.localSize.width, height: node.localSize.height },
  );
  ctx.fillStyle = '#ffffff';
  ctx.fill(path);
  // Mark the outside-stroke band as visible in the mask too — descendants
  // are typically inside the path so this doesn't let them spill out, but
  // the bg layer's OUTSIDE stroke pixels survive instead of being clipped.
  if (overhang > 0) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = overhang * 2;
    ctx.stroke(path);
  }

  const left = Math.round(bb.x - rootOffsetX);
  const top = Math.round(bb.y - rootOffsetY);
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    canvas: canvas as unknown as LayerMaskData['canvas'],
    defaultColor: 0,
  };
}

/**
 * Pixels-past-the-path the frame's own paint reaches, in absolute
 * coords. Driven by stroke alignment:
 *   INSIDE   → 0 (stroke fully inside)
 *   CENTER   → strokeWeight / 2 (default canvas behaviour)
 *   OUTSIDE  → strokeWeight (full weight past the edge)
 * Mirrors the same factor used by `computeStrokeOverflow` in the
 * rasterizer, so the clip mask matches what the bg layer actually paints.
 */
function clipMaskOverhang(node: IRNode): number {
  const paints = node.source.strokePaints ?? [];
  if (!paints.some((p) => p.visible !== false && (p.opacity ?? 1) > 0)) return 0;
  const weight = typeof node.source.strokeWeight === 'number' && node.source.strokeWeight > 0
    ? node.source.strokeWeight
    : 1;
  const align = (node.source.strokeAlign as string | undefined) ?? 'INSIDE';
  const factor = align === 'OUTSIDE' ? 1 : align === 'INSIDE' ? 0 : 0.5;
  if (factor === 0) return 0;
  const [a, b, c, d] = node.absoluteTransform;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  return Math.ceil(weight * factor * Math.max(sx, sy));
}

/**
 * Composite an entire IR subtree into a single canvas. Used for hydrated
 * component instances whose master-derived subtree would otherwise explode
 * the document's layer count past Photoshop's read tolerance. The caller
 * emits the result as one pixel layer instead of a folder of many.
 */
async function rasterizeSubtree(node: IRNode, imagesDir: string): Promise<RasterResult | null> {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (n: IRNode): void => {
    if (!n.defaults.visible) return;
    const b = n.absoluteBounds;
    if (b.width > 0 && b.height > 0) {
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y + b.height > maxY) maxY = b.y + b.height;
    }
    for (const c of n.children) expand(c);
  };
  expand(node);
  if (!Number.isFinite(minX)) return null;
  const width = Math.max(1, Math.ceil(maxX - minX));
  const height = Math.max(1, Math.ceil(maxY - minY));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const render = async (n: IRNode): Promise<void> => {
    if (!n.defaults.visible) return;
    // Group-like nodes without paint contribute no pixels themselves; leaves
    // and frames-with-paint get rasterised. rasterizeNode already produces a
    // canvas sized to the node's own bbox, so we just drawImage at its
    // absolute offset relative to our combined canvas.
    const isGroup = GROUP_TYPES.has(n.type) && n.children.length > 0;
    if (!isGroup || hasPaintable(n)) {
      const r = await rasterizeNode(n, imagesDir);
      if (r) {
        ctx.drawImage(
          r.canvas as unknown as Parameters<typeof ctx.drawImage>[0],
          Math.round(r.offsetX - minX),
          Math.round(r.offsetY - minY),
        );
      }
    }
    for (const c of n.children) await render(c);
  };
  await render(node);

  return { canvas, width, height, offsetX: minX, offsetY: minY };
}

/**
 * Convert one IR node (plus its already-resolved rasters) into an ag-psd
 * layer record. Group-like nodes become folders; leaves become pixel layers.
 * Coordinates are absolute within the PSD canvas.
 *
 * `scale` matches the scale baked into the IR's absoluteTransforms — used to
 * scale effect-size and text-fontSize fields that bypass the canvas transform.
 */
export async function nodeToLayer(
  node: IRNode,
  imagesDir: string,
  rootOffsetX: number,
  rootOffsetY: number,
  scale: number = 1,
): Promise<Layer | null> {
  if (!node.defaults.visible) return null;

  const baseName = node.name ?? node.type;
  const blendMode = mapBlendMode(node.defaults.blendMode);
  const opacity = node.defaults.opacity;
  const effects = mapEffects(node.source.effects, scale);

  // Instances hydrated from a component master carry a whole icon's worth
  // of descendants each. For icon-library docs (coolicons' ~2400 instances)
  // that pushes the layer record count past what Photoshop will read. Flatten
  // "leaf" instances (no nested hydrated instances inside) into a single
  // pixel layer so one icon = one layer; keep container instances as folders
  // so the user still has a visible icon-grid structure to edit at.
  if (
    node.source.hydratedFromComponent
    && node.children.length > 0
    && !containsNestedHydratedInstance(node)
  ) {
    const raster = await rasterizeSubtree(node, imagesDir);
    if (!raster) return null;
    const left = Math.round(raster.offsetX - rootOffsetX);
    const top = Math.round(raster.offsetY - rootOffsetY);
    const flat: Layer = {
      name: baseName,
      left,
      top,
      right: left + raster.width,
      bottom: top + raster.height,
      opacity,
      blendMode,
      canvas: raster.canvas as unknown as Layer['canvas'],
    };
    if (effects) flat.effects = effects;
    return flat;
  }

  if (GROUP_TYPES.has(node.type) && node.children.length > 0) {
    const children: Layer[] = [];
    // Frames can carry their own paint (fills/strokes). Since a PSD group has
    // no paint of its own, rasterise the frame's fill/stroke as a synthetic
    // background layer placed under all real children.
    let bgLayer: Layer | null = null;
    if (hasPaintable(node)) {
      const raster = await rasterizeNode(node, imagesDir);
      if (raster) {
        const left = Math.round(raster.offsetX - rootOffsetX);
        const top = Math.round(raster.offsetY - rootOffsetY);
        bgLayer = {
          name: `${baseName} · bg`,
          left,
          top,
          right: left + raster.width,
          bottom: top + raster.height,
          canvas: raster.canvas as unknown as Layer['canvas'],
        };
        children.push(bgLayer);
      }
    }
    for (const child of node.children) {
      const layer = await nodeToLayer(child, imagesDir, rootOffsetX, rootOffsetY, scale);
      if (layer) children.push(layer);
    }
    const folder: Layer = {
      name: baseName,
      opacity,
      blendMode,
      children,
      opened: true,
    };
    // Frame-level effects (e.g. drop shadow on a navigation bar with a fill)
    // semantically belong on the bg fill: that's what's painted for Figma's
    // shadow to project from. PSD does technically allow effects on a group,
    // but Photoshop refuses to read groups that combine `effects` with the
    // section-divider record we have to write for folders ("无法读取图层 X
    // 因为该文件的设置是无效的"). Move them onto the synthesised bg layer
    // when one exists so Photoshop sees the effect on a normal pixel layer.
    if (effects) {
      if (bgLayer) bgLayer.effects = effects;
      // If the frame has no fill, there's nowhere safe to attach the effects:
      // putting them on the folder breaks Photoshop's reader, and putting
      // them on each child would double-apply visually. Drop them rather
      // than corrupt the file.
    }
    // Figma clips descendants to the frame's shape when its mask is enabled.
    // The raw binary stores this as `frameMaskDisabled` (inverted: false =
    // clipping ON, true = OFF). The public API uses `clipsContent: true`.
    // Attach a rasterised mask to the folder so Photoshop does the same on
    // load. CANVAS nodes represent the whole page and shouldn't clip.
    const clipping = node.source.clipsContent === true
      || node.source.frameMaskDisabled === false;
    if (clipping && node.type !== 'CANVAS') {
      const mask = buildClipMask(node, rootOffsetX, rootOffsetY);
      if (mask) folder.mask = mask;
    }
    return folder;
  }

  const raster: RasterResult | null = await rasterizeNode(node, imagesDir);
  if (!raster) return null;

  const left = Math.round(raster.offsetX - rootOffsetX);
  const top = Math.round(raster.offsetY - rootOffsetY);
  const layer: Layer = {
    name: baseName,
    left,
    top,
    right: left + raster.width,
    bottom: top + raster.height,
    opacity,
    blendMode,
    canvas: raster.canvas as unknown as Layer['canvas'],
  };
  if (effects) layer.effects = effects;
  if (node.type === 'TEXT') {
    const textData = buildTextLayerData(node.source, left, top, scale);
    if (textData) layer.text = textData;
  }
  return layer;
}

import polygonClipping from 'polygon-clipping';
import type { MultiPolygon, Polygon, Ring } from 'polygon-clipping';

import type { FigmaNode, PathCommand, VectorNetwork } from '../input/types.js';
import type { IRNode } from '../ir/walk.js';
import { multiply, type Affine } from '../ir/affine.js';
import { paintIsVisible } from './paint.js';

/**
 * Real boolean-path operations for nodes with `booleanOperation` but no
 * precomputed `vectorData`. Children's painted regions (fill interior ∪
 * stroke outline) are converted to polygons and combined via UNION / SUBTRACT
 * / INTERSECT / EXCLUDE. The result is a MultiPolygon in the boolean-op
 * node's LOCAL coordinates, ready to render with the node's own paints.
 *
 * The stroke-to-region step tessellates each polyline segment into a
 * rectangle (bevel joins, square/butt caps — round caps aren't approximated
 * yet) and unions them. This is coarse but good enough for filled booleans
 * at typical icon resolutions.
 */

type Point = [number, number];

const TOLERANCE = 0.25;
const ELLIPSE_SEGMENTS = 48;
const MAX_SUBDIVISION_DEPTH = 12;

// ---- Affine helpers -------------------------------------------------------

function invertAffine(m: Affine): Affine {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) return [1, 0, 0, 1, 0, 0];
  const invDet = 1 / det;
  return [
    d * invDet,
    -b * invDet,
    -c * invDet,
    a * invDet,
    (c * f - d * e) * invDet,
    (b * e - a * f) * invDet,
  ];
}

function transformPoint(p: Point, m: Affine): Point {
  return [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
}

function transformMP(mp: MultiPolygon, m: Affine): MultiPolygon {
  return mp.map((poly) => poly.map((ring) => ring.map((p) => transformPoint(p as Point, m))));
}

// ---- Curve flattening -----------------------------------------------------

function flattenCubic(
  p0: Point,
  c1: Point,
  c2: Point,
  p1: Point,
  tol: number,
  out: Point[],
  depth = 0,
): void {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const len2 = dx * dx + dy * dy;
  if (depth >= MAX_SUBDIVISION_DEPTH || len2 < 1e-12) {
    out.push(p1);
    return;
  }
  const len = Math.sqrt(len2);
  const dist = (c: Point): number => {
    const ex = c[0] - p0[0];
    const ey = c[1] - p0[1];
    return Math.abs(ex * dy - ey * dx) / len;
  };
  if (dist(c1) + dist(c2) < tol) {
    out.push(p1);
    return;
  }
  const m01: Point = [(p0[0] + c1[0]) / 2, (p0[1] + c1[1]) / 2];
  const m12: Point = [(c1[0] + c2[0]) / 2, (c1[1] + c2[1]) / 2];
  const m23: Point = [(c2[0] + p1[0]) / 2, (c2[1] + p1[1]) / 2];
  const m012: Point = [(m01[0] + m12[0]) / 2, (m01[1] + m12[1]) / 2];
  const m123: Point = [(m12[0] + m23[0]) / 2, (m12[1] + m23[1]) / 2];
  const m0123: Point = [(m012[0] + m123[0]) / 2, (m012[1] + m123[1]) / 2];
  flattenCubic(p0, m01, m012, m0123, tol, out, depth + 1);
  flattenCubic(m0123, m123, m23, p1, tol, out, depth + 1);
}

function flattenQuad(p0: Point, c: Point, p1: Point, tol: number, out: Point[]): void {
  const c1: Point = [p0[0] + (2 / 3) * (c[0] - p0[0]), p0[1] + (2 / 3) * (c[1] - p0[1])];
  const c2: Point = [p1[0] + (2 / 3) * (c[0] - p1[0]), p1[1] + (2 / 3) * (c[1] - p1[1])];
  flattenCubic(p0, c1, c2, p1, tol, out);
}

// ---- Shape flatteners (in node-local coords) ------------------------------

interface FlattenedShape {
  filled: Polygon[]; // closed filled regions
  openChains: Point[][]; // open polylines (only meaningful when stroked)
}

function flattenVectorNetwork(
  vn: VectorNetwork,
  scaleX: number,
  scaleY: number,
  tol: number,
): FlattenedShape {
  const vertices = vn.vertices ?? [];
  const segments = vn.segments ?? [];
  const regions = vn.regions ?? [];
  const vx = (i: number): number => (vertices[i]?.x ?? 0) * scaleX;
  const vy = (i: number): number => (vertices[i]?.y ?? 0) * scaleY;

  const emitSeg = (segIdx: number, reversed: boolean, out: Point[]): void => {
    const seg = segments[segIdx];
    if (!seg) return;
    const s = reversed ? seg.end : seg.start;
    const e = reversed ? seg.start : seg.end;
    const sx = vx(s.vertex);
    const sy = vy(s.vertex);
    const ex = vx(e.vertex);
    const ey = vy(e.vertex);
    const sdx = (s.dx ?? 0) * scaleX;
    const sdy = (s.dy ?? 0) * scaleY;
    const edx = (e.dx ?? 0) * scaleX;
    const edy = (e.dy ?? 0) * scaleY;
    if (sdx === 0 && sdy === 0 && edx === 0 && edy === 0) {
      out.push([ex, ey]);
    } else {
      flattenCubic([sx, sy], [sx + sdx, sy + sdy], [ex + edx, ey + edy], [ex, ey], tol, out);
    }
  };

  const emitLoop = (segIndices: number[]): Point[] => {
    const ring: Point[] = [];
    const first = segments[segIndices[0] ?? -1];
    if (!first) return ring;
    const firstReversed = (() => {
      if (segIndices.length < 2) return false;
      const next = segments[segIndices[1] ?? -1];
      if (!next) return false;
      if (first.end.vertex === next.start.vertex) return false;
      if (first.end.vertex === next.end.vertex) return false;
      return true;
    })();
    const startV = firstReversed ? first.end.vertex : first.start.vertex;
    ring.push([vx(startV), vy(startV)]);
    let cursor = firstReversed ? first.start.vertex : first.end.vertex;
    emitSeg(segIndices[0]!, firstReversed, ring);
    for (let i = 1; i < segIndices.length; i++) {
      const idx = segIndices[i]!;
      const seg = segments[idx];
      if (!seg) continue;
      const reversed = seg.end.vertex === cursor;
      emitSeg(idx, reversed, ring);
      cursor = reversed ? seg.start.vertex : seg.end.vertex;
    }
    return ring;
  };

  const filled: Polygon[] = [];
  const openChains: Point[][] = [];

  if (regions.length > 0) {
    for (const region of regions) {
      const polygon: Polygon = [];
      for (const loop of region.loops ?? []) {
        const ring = emitLoop(loop.segments ?? []);
        if (ring.length >= 3) polygon.push(ring as Ring);
      }
      if (polygon.length > 0) filled.push(polygon);
    }
    return { filled, openChains };
  }

  // No regions → purely open path(s). Stitch segments into chains, matching
  // the logic in paths.ts so strokes land on the same geometry Figma drew.
  const remaining = new Set<number>();
  for (let i = 0; i < segments.length; i++) remaining.add(i);
  const byVertex = new Map<number, number[]>();
  const pushIdx = (v: number, i: number): void => {
    const arr = byVertex.get(v) ?? [];
    arr.push(i);
    byVertex.set(v, arr);
  };
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    pushIdx(s.start.vertex, i);
    pushIdx(s.end.vertex, i);
  }
  const endpoints: number[] = [];
  for (const [v, segs] of byVertex) if (segs.length === 1) endpoints.push(v);

  while (remaining.size > 0) {
    let startV: number | undefined;
    let startSegIdx: number | undefined;
    for (const v of endpoints) {
      const touching = (byVertex.get(v) ?? []).filter((i) => remaining.has(i));
      if (touching.length > 0) {
        startV = v;
        startSegIdx = touching[0];
        break;
      }
    }
    if (startSegIdx === undefined) {
      const first = remaining.values().next().value as number | undefined;
      if (first == null) break;
      startSegIdx = first;
      startV = segments[first]!.start.vertex;
    }
    const chain: Point[] = [[vx(startV!), vy(startV!)]];
    let cursor = startV!;
    let segIdx: number | undefined = startSegIdx;
    while (segIdx !== undefined && remaining.has(segIdx)) {
      const seg = segments[segIdx]!;
      const reversed = seg.end.vertex === cursor;
      emitSeg(segIdx, reversed, chain);
      remaining.delete(segIdx);
      cursor = reversed ? seg.start.vertex : seg.end.vertex;
      const candidates = (byVertex.get(cursor) ?? []).filter((i) => remaining.has(i));
      segIdx = candidates[0];
    }
    if (chain.length >= 2) openChains.push(chain);
  }
  return { filled, openChains };
}

function flattenCommands(cmds: PathCommand[], tol: number): FlattenedShape {
  let cur: Point = [0, 0];
  let subStart: Point = [0, 0];
  let sub: Point[] = [];
  const closed: Point[][] = [];
  const open: Point[][] = [];
  const flush = (wasClosed: boolean): void => {
    if (sub.length > 0) {
      (wasClosed ? closed : open).push(sub);
      sub = [];
    }
  };
  let i = 0;
  while (i < cmds.length) {
    const c = cmds[i];
    if (c === 'M') {
      flush(false);
      cur = [Number(cmds[i + 1]), Number(cmds[i + 2])];
      subStart = cur;
      sub = [cur];
      i += 3;
    } else if (c === 'L') {
      cur = [Number(cmds[i + 1]), Number(cmds[i + 2])];
      sub.push(cur);
      i += 3;
    } else if (c === 'Q') {
      const cx = Number(cmds[i + 1]);
      const cy = Number(cmds[i + 2]);
      const ex = Number(cmds[i + 3]);
      const ey = Number(cmds[i + 4]);
      flattenQuad(cur, [cx, cy], [ex, ey], tol, sub);
      cur = [ex, ey];
      i += 5;
    } else if (c === 'C') {
      const x1 = Number(cmds[i + 1]);
      const y1 = Number(cmds[i + 2]);
      const x2 = Number(cmds[i + 3]);
      const y2 = Number(cmds[i + 4]);
      const ex = Number(cmds[i + 5]);
      const ey = Number(cmds[i + 6]);
      flattenCubic(cur, [x1, y1], [x2, y2], [ex, ey], tol, sub);
      cur = [ex, ey];
      i += 7;
    } else if (c === 'Z') {
      flush(true);
      cur = subStart;
      i += 1;
    } else {
      i += 1;
    }
  }
  flush(false);
  const filled: Polygon[] = closed
    .filter((r) => r.length >= 3)
    .map((r) => [r as Ring]);
  return { filled, openChains: open };
}

function firstPositive(...candidates: Array<number | undefined>): number {
  for (const c of candidates) if (typeof c === 'number' && c > 0) return c;
  return 0;
}

function rectPolygon(w: number, h: number, node: FigmaNode, tol: number): Polygon {
  const base = Math.max(0, node.cornerRadius ?? 0);
  const clamp = (r: number): number => Math.max(0, Math.min(r, w / 2, h / 2));
  const tl = clamp(firstPositive(node.rectangleTopLeftCornerRadius, node.topLeftRadius, base));
  const tr = clamp(firstPositive(node.rectangleTopRightCornerRadius, node.topRightRadius, base));
  const br = clamp(firstPositive(node.rectangleBottomRightCornerRadius, node.bottomRightRadius, base));
  const bl = clamp(firstPositive(node.rectangleBottomLeftCornerRadius, node.bottomLeftRadius, base));
  if (tl === 0 && tr === 0 && br === 0 && bl === 0) {
    return [[[0, 0], [w, 0], [w, h], [0, h]]];
  }
  const ring: Point[] = [];
  ring.push([tl, 0]);
  ring.push([w - tr, 0]);
  if (tr > 0) flattenQuad([w - tr, 0], [w, 0], [w, tr], tol, ring);
  ring.push([w, h - br]);
  if (br > 0) flattenQuad([w, h - br], [w, h], [w - br, h], tol, ring);
  ring.push([bl, h]);
  if (bl > 0) flattenQuad([bl, h], [0, h], [0, h - bl], tol, ring);
  ring.push([0, tl]);
  if (tl > 0) flattenQuad([0, tl], [0, 0], [tl, 0], tol, ring);
  return [ring as Ring];
}

function ellipsePolygon(w: number, h: number): Polygon {
  const rx = w / 2;
  const ry = h / 2;
  const ring: Point[] = [];
  for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
    const t = (i / ELLIPSE_SEGMENTS) * Math.PI * 2;
    ring.push([rx + rx * Math.cos(t), ry + ry * Math.sin(t)]);
  }
  return [ring as Ring];
}

function flattenNodeShape(node: IRNode, tol: number): FlattenedShape {
  const s = node.source;
  const w = node.localSize.width;
  const h = node.localSize.height;
  if (w <= 0 || h <= 0) return { filled: [], openChains: [] };

  if (Array.isArray(s.commands) && s.commands.length > 0) {
    return flattenCommands(s.commands, tol);
  }
  if (s.vectorData?.vectorNetwork) {
    const vn = s.vectorData.vectorNetwork;
    const nx = s.vectorData.normalizedSize?.x ?? w;
    const ny = s.vectorData.normalizedSize?.y ?? h;
    const sx = nx > 0 ? w / nx : 1;
    const sy = ny > 0 ? h / ny : 1;
    return flattenVectorNetwork(vn, sx, sy, tol);
  }
  if (node.type === 'ELLIPSE') {
    return { filled: [ellipsePolygon(w, h)], openChains: [] };
  }
  return { filled: [rectPolygon(w, h, s, tol)], openChains: [] };
}

// ---- Stroke → filled polygon ---------------------------------------------

type Cap = 'BUTT' | 'SQUARE' | 'ROUND';

function normalizeCap(c: unknown): Cap {
  if (typeof c !== 'string') return 'BUTT';
  const u = c.toUpperCase();
  if (u.includes('SQUARE')) return 'SQUARE';
  if (u.includes('ROUND')) return 'ROUND';
  return 'BUTT';
}

function strokePolyline(
  pointsIn: Point[],
  halfWidth: number,
  cap: Cap,
  closed: boolean,
): MultiPolygon {
  if (pointsIn.length < 2 || halfWidth <= 0) return [];
  let pts = pointsIn;
  if (!closed && (cap === 'SQUARE' || cap === 'ROUND')) {
    // Extend endpoints by halfWidth along the tangent so the end segment's
    // quad covers the cap area. Round caps are approximated as square here.
    const first = pts[0]!;
    const second = pts[1]!;
    const last = pts[pts.length - 1]!;
    const prev = pts[pts.length - 2]!;
    const dx0 = first[0] - second[0];
    const dy0 = first[1] - second[1];
    const len0 = Math.hypot(dx0, dy0);
    const dx1 = last[0] - prev[0];
    const dy1 = last[1] - prev[1];
    const len1 = Math.hypot(dx1, dy1);
    if (len0 > 0 && len1 > 0) {
      pts = [
        [first[0] + (dx0 / len0) * halfWidth, first[1] + (dy0 / len0) * halfWidth],
        ...pts.slice(1, -1),
        [last[0] + (dx1 / len1) * halfWidth, last[1] + (dy1 / len1) * halfWidth],
      ];
    }
  }
  const segCount = closed ? pts.length : pts.length - 1;
  const quads: Polygon[] = [];
  for (let i = 0; i < segCount; i++) {
    const p0 = pts[i]!;
    const p1 = pts[(i + 1) % pts.length]!;
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy);
    if (len === 0) continue;
    const nx = (-dy / len) * halfWidth;
    const ny = (dx / len) * halfWidth;
    const ring: Ring = [
      [p0[0] + nx, p0[1] + ny],
      [p1[0] + nx, p1[1] + ny],
      [p1[0] - nx, p1[1] - ny],
      [p0[0] - nx, p0[1] - ny],
    ];
    quads.push([ring]);
  }
  if (quads.length === 0) return [];
  if (quads.length === 1) return [quads[0]!];
  try {
    return polygonClipping.union(quads[0]!, ...quads.slice(1));
  } catch {
    // polygon-clipping can throw on degenerate input; return the unmerged
    // quads as a MultiPolygon (they'll overlap but still fill correctly).
    return quads;
  }
}

// ---- Node contribution ---------------------------------------------------

function unionAll(parts: MultiPolygon[]): MultiPolygon {
  const nonEmpty = parts.filter((p) => p.length > 0);
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length === 1) return nonEmpty[0]!;
  try {
    return polygonClipping.union(nonEmpty[0]!, ...nonEmpty.slice(1));
  } catch {
    // Fall back to concatenation; downstream fill will use non-zero winding,
    // so overlap stays covered.
    return nonEmpty.flat();
  }
}

function resolveStrokeWeight(node: FigmaNode): number {
  if (typeof node.strokeWeight === 'number' && node.strokeWeight > 0) return node.strokeWeight;
  return 1;
}

/**
 * Paint region of a node in its LOCAL coords. Fill contributes the shape's
 * interior when the node has a visible fill; stroke contributes a ring
 * around the outline when it has a visible stroke.
 */
function nodeLocalContribution(node: IRNode, tol: number): MultiPolygon {
  const s = node.source;
  const hasFill = (s.fillPaints ?? []).some(paintIsVisible);
  const hasStroke = (s.strokePaints ?? []).some(paintIsVisible);
  if (!hasFill && !hasStroke) return [];
  const shape = flattenNodeShape(node, tol);
  const parts: MultiPolygon[] = [];
  if (hasFill) {
    for (const poly of shape.filled) parts.push([poly]);
  }
  if (hasStroke) {
    const halfW = resolveStrokeWeight(s) / 2;
    const cap = normalizeCap(s.strokeCap);
    // Stroke the outline of each closed region
    for (const poly of shape.filled) {
      for (const ring of poly) {
        parts.push(strokePolyline(ring as unknown as Point[], halfW, cap, true));
      }
    }
    for (const chain of shape.openChains) {
      parts.push(strokePolyline(chain, halfW, cap, false));
    }
  }
  return unionAll(parts);
}

// ---- Boolean op over children --------------------------------------------

function collectChildContributions(root: IRNode, tol: number): MultiPolygon[] {
  const rootInv = invertAffine(root.absoluteTransform);
  const out: MultiPolygon[] = [];
  for (const child of root.children) {
    if (!child.defaults.visible) continue;
    let local: MultiPolygon;
    if (child.type === 'BOOLEAN_OPERATION' && child.source.vectorData == null) {
      local = computeBooleanPath(child, tol);
    } else {
      local = nodeLocalContribution(child, tol);
    }
    if (local.length === 0) continue;
    const childToRoot = multiply(rootInv, child.absoluteTransform);
    out.push(transformMP(local, childToRoot));
  }
  return out;
}

/**
 * Compute a BOOLEAN_OPERATION node's combined shape as a MultiPolygon in its
 * LOCAL coords. Callers render this with the node's own fill/stroke paints.
 */
export function computeBooleanPath(node: IRNode, tol: number = TOLERANCE): MultiPolygon {
  const op = String(node.source.booleanOperation ?? '').toUpperCase();
  const contribs = collectChildContributions(node, tol);
  if (contribs.length === 0) return [];
  const [first, ...rest] = contribs;
  if (!first) return [];
  if (rest.length === 0) return first;
  try {
    switch (op) {
      case 'SUBTRACT':
        return polygonClipping.difference(first, ...rest);
      case 'INTERSECT':
        return polygonClipping.intersection(first, ...rest);
      case 'EXCLUDE':
        return polygonClipping.xor(first, ...rest);
      case 'UNION':
      default:
        return polygonClipping.union(first, ...rest);
    }
  } catch {
    // Numerical failure — fall back to plain union so something renders.
    try {
      return polygonClipping.union(first, ...rest);
    } catch {
      return [];
    }
  }
}

// ---- Path2D emission -----------------------------------------------------

interface Path2DLike {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
}

export function multiPolygonToPath2D(mp: MultiPolygon, path: Path2DLike): void {
  for (const poly of mp) {
    for (const ring of poly) {
      if (ring.length === 0) continue;
      const [x0, y0] = ring[0]!;
      path.moveTo(x0, y0);
      for (let i = 1; i < ring.length; i++) {
        const [x, y] = ring[i]!;
        path.lineTo(x, y);
      }
      path.closePath();
    }
  }
}

export function multiPolygonBBox(mp: MultiPolygon): { x: number; y: number; w: number; h: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of mp) {
    for (const ring of poly) {
      for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

import type { FigmaNode } from '../input/types.js';

/**
 * 2D affine transform stored as a 6-tuple [a, b, c, d, e, f] that represents
 *   [a c e]
 *   [b d f]
 *   [0 0 1]
 * Applied to a column vector [x, y, 1]^T.
 */
export type Affine = [number, number, number, number, number, number];

export const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];

export function translate(tx: number, ty: number): Affine {
  return [1, 0, 0, 1, tx, ty];
}

export function rotateDeg(deg: number): Affine {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
}

export function scale(sx: number, sy: number): Affine {
  return [sx, 0, 0, sy, 0, 0];
}

export function skewX(deg: number): Affine {
  const t = Math.tan((deg * Math.PI) / 180);
  return [1, 0, t, 1, 0, 0];
}

export function multiply(a: Affine, b: Affine): Affine {
  // Column-vector convention: (a · b) applied to v = a · (b · v).
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

export function applyPoint(m: Affine, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/**
 * Derive the local affine transform from a fig2json node's `transform` bag.
 * Matches fig2json's decomposition: CSS-style translate → rotate → scale → skewX.
 */
export function nodeLocalTransform(node: FigmaNode): Affine {
  const t = node.transform;
  const tx = t?.x ?? 0;
  const ty = t?.y ?? 0;
  const rot = t?.rotation ?? 0;
  const sx = t?.scaleX ?? 1;
  const sy = t?.scaleY ?? 1;
  const skx = t?.skewX ?? 0;
  let m = translate(tx, ty);
  if (rot !== 0) m = multiply(m, rotateDeg(rot));
  if (sx !== 1 || sy !== 1) m = multiply(m, scale(sx, sy));
  if (skx !== 0) m = multiply(m, skewX(skx));
  return m;
}

export function aabbOfRect(m: Affine, w: number, h: number): { x: number; y: number; width: number; height: number } {
  const pts = [
    applyPoint(m, 0, 0),
    applyPoint(m, w, 0),
    applyPoint(m, w, h),
    applyPoint(m, 0, h),
  ];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

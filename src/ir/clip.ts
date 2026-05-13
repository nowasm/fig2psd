import type { Bounds } from './bbox.js';
import type { IRNode } from './walk.js';

export function intersectBounds(a: Bounds, b: Bounds): Bounds | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/**
 * The portion of `bb` that any pixel could actually contribute to the final
 * PSD: the bbox intersected with every ancestor clip frame, plus the
 * document root's bbox as a final safety bound. Frames like the wallet's
 * "Waves Background" carry a 42k×44k local rect that an ancestor artboard
 * crops down to ~1080×1920; rasterising the full rect at absolute scale
 * would ask Skia for ~2 billion pixels and OOM the surface allocator.
 *
 * Returns null when the bbox is entirely outside every visible region.
 */
export function clampToVisibleRegion(node: IRNode, bb: Bounds): Bounds | null {
  let out: Bounds | null = bb;
  let p: IRNode | null = node.parent;
  while (p) {
    const clipping = p.source.clipsContent === true || p.source.frameMaskDisabled === false;
    // Always intersect with the root: pixels outside the PSD canvas can't
    // affect any layer regardless of clipping, so trimming there is free.
    if (clipping || p.parent == null) {
      out = intersectBounds(out, p.absoluteBounds);
      if (!out) return null;
    }
    p = p.parent;
  }
  return out;
}

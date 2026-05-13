import type { FigmaNode } from '../input/types.js';
import { resolveDefaults } from './defaults.js';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function localBounds(node: FigmaNode): Bounds {
  const tx = node.transform?.x ?? 0;
  const ty = node.transform?.y ?? 0;
  const width = node.size?.x ?? 0;
  const height = node.size?.y ?? 0;
  return { x: tx, y: ty, width, height };
}

/**
 * Compose a child's local bounds with its parent's absolute origin.
 * MVP: we ignore rotation/skew in bbox composition — the rotation value is
 * passed through to the writer/raster step, but the bbox is axis-aligned
 * based on position + size. This is enough for the all-raster first pass.
 */
export function composeAbsolute(parentAbs: Bounds, child: FigmaNode): Bounds {
  const local = localBounds(child);
  return {
    x: parentAbs.x + local.x,
    y: parentAbs.y + local.y,
    width: local.width,
    height: local.height,
  };
}

export function rotationOf(node: FigmaNode): number {
  return resolveDefaults(node).rotation;
}

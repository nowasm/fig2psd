import type { FigmaNode } from '../input/types.js';

export interface NodeDefaults {
  visible: boolean;
  opacity: number;
  blendMode: string;
  rotation: number;
  scaleX: number;
  scaleY: number;
  skewX: number;
}

/**
 * fig2json strips "default" values to keep the JSON small (see lib.rs:258-264):
 *   opacity == 1, blendMode == "NORMAL", visible == true, rotation == 0.
 * We need the concrete values when writing PSD layers, so resolve them here.
 */
export function resolveDefaults(node: FigmaNode): NodeDefaults {
  const t = node.transform;
  return {
    visible: node.visible !== false,
    opacity: typeof node.opacity === 'number' ? node.opacity : 1,
    blendMode: typeof node.blendMode === 'string' ? node.blendMode : 'NORMAL',
    rotation: typeof t?.rotation === 'number' ? t.rotation : 0,
    scaleX: typeof t?.scaleX === 'number' ? t.scaleX : 1,
    scaleY: typeof t?.scaleY === 'number' ? t.scaleY : 1,
    skewX: typeof t?.skewX === 'number' ? t.skewX : 0,
  };
}

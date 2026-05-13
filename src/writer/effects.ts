import type { LayerEffectsInfo } from 'ag-psd';
import type { Effect } from '../input/types.js';
import { parseColor } from '../render/paint.js';

/**
 * Map Figma effects (drop / inner shadow) onto ag-psd layer effect records.
 * LAYER_BLUR (a.k.a. FOREGROUND_BLUR in the .fig binary) has no PSD-native
 * analog and is baked into the rasterised layer upstream by `applyLayerBlur`
 * in `render/rasterize.ts`. BACKGROUND_BLUR isn't supported — Figma's
 * frosted-glass behaviour would need access to whatever's behind the layer
 * at compose time.
 */
/**
 * Photoshop's UI clamps drop-shadow blur to 250 px, but in practice the
 * compositor crashes when reading a layer whose blur radius is anywhere
 * near that ceiling — "无法读取图层 X 因为程序错误". Figma routinely
 * uses 200 px for ambient-glow effects (large fuzzy halo behind a hero
 * artwork), so we hit this every time. Hard-cap at 100 px: visually it
 * still reads as a soft glow at this size, and the PSD opens reliably.
 */
const MAX_SHADOW_BLUR_PX = 100;

export function mapEffects(
  effects: Effect[] | undefined,
  scale: number = 1,
): LayerEffectsInfo | undefined {
  if (!effects || effects.length === 0) return undefined;

  const dropShadows: NonNullable<LayerEffectsInfo['dropShadow']> = [];
  const innerShadows: NonNullable<LayerEffectsInfo['innerShadow']> = [];

  for (const e of effects) {
    if (e.visible === false) continue;
    const offsetX = (e.offset?.x ?? 0) * scale;
    const offsetY = (e.offset?.y ?? 0) * scale;
    const distance = Math.sqrt(offsetX * offsetX + offsetY * offsetY);
    const angle = (Math.atan2(-offsetY, offsetX) * 180) / Math.PI;
    const color = parseColor(e.color);
    const blurPx = Math.min(MAX_SHADOW_BLUR_PX, Math.max(0, (e.radius ?? 0) * scale));

    const record = {
      enabled: true,
      present: true,
      blendMode: 'normal' as const,
      color: { r: color.r, g: color.g, b: color.b },
      opacity: color.a,
      useGlobalLight: false,
      angle,
      distance: { units: 'Pixels' as const, value: distance },
      size: { units: 'Pixels' as const, value: blurPx },
      choke: { units: 'Pixels' as const, value: Math.max(0, (e.spread ?? 0) * scale) },
      // Photoshop's drop-shadow descriptor requires a non-empty `TrnS`
      // (transfer-spec) curve. ag-psd defaults it to `{Nm: '', Crv: []}`
      // when we don't supply one, which Photoshop rejects with "无法读取
      // 图层 X 因为该文件的设置是无效的". Mirror Photoshop's own default —
      // the "Linear" contour, a straight ramp from (0, 0) to (255, 255) —
      // so the descriptor is valid out of the box.
      contour: {
        name: 'Linear',
        curve: [
          { x: 0, y: 0 },
          { x: 255, y: 255 },
        ],
      },
    };

    if (e.type === 'DROP_SHADOW') dropShadows.push(record);
    else if (e.type === 'INNER_SHADOW') innerShadows.push(record);
  }

  if (dropShadows.length === 0 && innerShadows.length === 0) return undefined;
  const out: LayerEffectsInfo = {};
  if (dropShadows.length > 0) out.dropShadow = dropShadows;
  if (innerShadows.length > 0) out.innerShadow = innerShadows;
  return out;
}

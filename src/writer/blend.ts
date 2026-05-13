import type { BlendMode as PsdBlendMode } from 'ag-psd';

/**
 * Figma blend mode string → ag-psd BlendMode string.
 * Unknown/unsupported modes (HUE, SATURATION, COLOR, LUMINOSITY, PASS_THROUGH)
 * fall back to 'normal' — safe, visually close enough for MVP.
 */
const MAP: Record<string, PsdBlendMode> = {
  NORMAL: 'normal',
  MULTIPLY: 'multiply',
  SCREEN: 'screen',
  OVERLAY: 'overlay',
  DARKEN: 'darken',
  LIGHTEN: 'lighten',
  COLOR_DODGE: 'color dodge',
  COLOR_BURN: 'color burn',
  HARD_LIGHT: 'hard light',
  SOFT_LIGHT: 'soft light',
  DIFFERENCE: 'difference',
  EXCLUSION: 'exclusion',
  HUE: 'hue',
  SATURATION: 'saturation',
  COLOR: 'color',
  LUMINOSITY: 'luminosity',
  PASS_THROUGH: 'pass through',
};

export function mapBlendMode(figma: string | undefined): PsdBlendMode {
  if (!figma) return 'normal';
  return MAP[figma] ?? 'normal';
}

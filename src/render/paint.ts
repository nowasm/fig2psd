import { existsSync, readdirSync } from 'node:fs';
import { join, isAbsolute, extname, basename } from 'node:path';
import { Image, loadImage } from '@napi-rs/canvas';
import type { Paint } from '../input/types.js';

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * Parse "#rgb", "#rgba", "#rrggbb", or "#rrggbbaa" into 0..255 channels.
 * Returns opaque black on malformed input (fail-soft: MVP needs a pixel, not an exception).
 */
export function parseColor(input: string | undefined): Rgba {
  if (!input || typeof input !== 'string') return { r: 0, g: 0, b: 0, a: 1 };
  let hex = input.trim().replace(/^#/, '');
  if (hex.length === 3 || hex.length === 4) {
    hex = hex.split('').map((c) => c + c).join('');
  }
  if (hex.length !== 6 && hex.length !== 8) return { r: 0, g: 0, b: 0, a: 1 };
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  if ([r, g, b].some((v) => Number.isNaN(v))) return { r: 0, g: 0, b: 0, a: 1 };
  return { r, g, b, a };
}

export function rgbaToCss({ r, g, b, a }: Rgba): string {
  return `rgba(${r},${g},${b},${a})`;
}

export function paintIsVisible(p: Paint): boolean {
  return p.visible !== false && (p.opacity ?? 1) > 0;
}

/** Resolve a SOLID paint to its final RGBA, folding `paint.opacity` into the
 *  alpha channel. `paint.opacity` is Figma's per-paint transparency (distinct
 *  from the node's own `opacity`), so a card with white fill at `opacity: 0.02`
 *  should render as a near-transparent tint — not solid white. */
export function resolvePaintColor(p: Paint): Rgba {
  const base = parseColor(p.color);
  const mult = typeof p.opacity === 'number' ? p.opacity : 1;
  return { r: base.r, g: base.g, b: base.b, a: base.a * mult };
}

// fig2json sometimes emits image refs without their `.jpg` / `.png` suffix
// (observed across duplicate fills in the same document). Scan the images
// directory once and build an extensionless → real-filename index so lookups
// tolerate either form.
const dirIndexCache = new Map<string, Map<string, string>>();
function indexImagesDir(imagesDir: string): Map<string, string> {
  const cached = dirIndexCache.get(imagesDir);
  if (cached) return cached;
  const idx = new Map<string, string>();
  if (existsSync(imagesDir)) {
    for (const entry of readdirSync(imagesDir)) {
      const stem = basename(entry, extname(entry));
      if (!idx.has(stem)) idx.set(stem, entry);
      idx.set(entry, entry);
    }
  }
  dirIndexCache.set(imagesDir, idx);
  return idx;
}

export function resolveImagePath(filename: string, imagesDir: string): string {
  if (isAbsolute(filename)) return filename;
  const stripped = filename.replace(/^images[\\/]/, '');
  const direct = join(imagesDir, stripped);
  if (existsSync(direct)) return direct;
  // Try matching on stem (handles missing extensions).
  const stem = basename(stripped, extname(stripped));
  const idx = indexImagesDir(imagesDir);
  const match = idx.get(stripped) ?? idx.get(stem);
  return match ? join(imagesDir, match) : direct;
}

const imageCache = new Map<string, Promise<Image | null>>();

export async function loadFillImage(filename: string, imagesDir: string): Promise<Image | null> {
  const full = resolveImagePath(filename, imagesDir);
  const cached = imageCache.get(full);
  if (cached) return cached;
  if (!existsSync(full)) {
    const miss = Promise.resolve(null);
    imageCache.set(full, miss);
    return miss;
  }
  // napi-rs/canvas's `new Image(); img.src = buf` decode is asynchronous and
  // returning the object before decode completes leaves drawImage painting
  // nothing. `loadImage(buf)` resolves only once decode is done.
  const pending = loadImage(full).catch(() => null);
  imageCache.set(full, pending);
  return pending;
}

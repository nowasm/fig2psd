import { GlobalFonts, createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import type { FigmaNode, TextRun } from '../input/types.js';
import { parseColor, paintIsVisible, resolvePaintColor, rgbaToCss } from './paint.js';

export interface TextMeasurement {
  /** Visual lines after wrapping / newline split. */
  lineCount: number;
  /** Widest line in pixels (fallback-font metrics). */
  maxLineWidth: number;
  /** Space between lines in pixels. */
  lineHeight: number;
}

export function measureNodeText(node: FigmaNode, maxWidth: number): TextMeasurement | null {
  const content = firstString(
    node.content,
    node.textData?.content,
    node.textData?.characters,
  );
  if (!content) return null;
  const firstRun = node.textData?.runs?.[0];
  const family =
    firstString(node.fontName?.family, firstRun?.fontName?.family) ?? 'sans-serif';
  const size = node.fontSize ?? firstRun?.fontSize ?? 16;
  const weight = resolveFontWeight(node, firstRun);
  const style = node.fontName?.style?.toLowerCase().includes('italic') ? 'italic' : 'normal';
  // Use a throwaway canvas sized big enough to hold the longest line; napi-rs
  // requires a real context for measureText.
  const measureCanvas = measureContextFactory();
  measureCanvas.font = `${style} ${weight} ${size}px ${pickFallbackChain(family, weight)}`;
  const autoResize = node.textAutoResize ?? 'NONE';
  const shouldWrap = autoResize === 'HEIGHT' || autoResize === 'NONE';
  const lines = shouldWrap
    ? wrapText(measureCanvas, content, Math.max(1, maxWidth))
    : content.split(/\r?\n/);
  let max = 0;
  for (const line of lines) max = Math.max(max, measureCanvas.measureText(line).width);
  return {
    lineCount: lines.length,
    maxLineWidth: max,
    lineHeight: resolveLineHeight(node.lineHeight, size),
  };
}

let sharedMeasureCtx: SKRSContext2D | null = null;
function measureContextFactory(): SKRSContext2D {
  if (sharedMeasureCtx) return sharedMeasureCtx;
  sharedMeasureCtx = createCanvas(1, 1).getContext('2d');
  return sharedMeasureCtx;
}

const missingFontWarnings = new Set<string>();
function warnMissingFont(family: string): void {
  if (missingFontWarnings.has(family)) return;
  missingFontWarnings.add(family);
  if (process.env.FIG2PSD_QUIET) return;
  console.error(
    `[fig2psd] font "${family}" not registered — preview will use a system fallback. ` +
      `Pass --fonts <dir> to embed this font family's files.`,
  );
}

function firstString(...candidates: Array<unknown>): string | undefined {
  for (const c of candidates) if (typeof c === 'string' && c.length > 0) return c;
  return undefined;
}

/**
 * Build the CSS fillStyle string for a text node, honouring the per-paint
 * opacity on its first visible SOLID `fillPaints` entry. Fall back to the
 * first run's `color` (rare — Figma usually puts colour on the node level)
 * and finally to opaque black.
 */
function resolveTextFillStyle(node: FigmaNode, firstRun: TextRun | undefined): string {
  const solid = (node.fillPaints ?? []).find((p) => p.type === 'SOLID' && paintIsVisible(p));
  if (solid && typeof solid.color === 'string') {
    return rgbaToCss(resolvePaintColor(solid));
  }
  if (firstRun?.color) {
    return rgbaToCss(parseColor(firstRun.color));
  }
  return rgbaToCss(parseColor(undefined));
}

/**
 * Resolve a numeric font weight from a node + first-run pair. fig2json
 * almost never emits an explicit `fontWeight` — it relies on the
 * postscript / style strings ("TitilliumWeb-Bold", style "Bold") to
 * carry the weight. Without parsing those, every Bold caption fell back
 * to weight 400 (Regular) and rendered visibly thinner than Figma.
 *
 * Style names follow the W3C / OpenType weight nomenclature; both the
 * style ("Bold", "Semi Bold") and the postscript suffix ("-Bold",
 * "-SemiBold") are checked.
 */
function resolveFontWeight(
  node: FigmaNode,
  firstRun: TextRun | undefined,
): number {
  if (typeof node.fontWeight === 'number') return node.fontWeight;
  if (typeof firstRun?.fontWeight === 'number') return firstRun.fontWeight;
  return weightFromName(node.fontName?.style, node.fontName?.postscript)
    ?? weightFromName(firstRun?.fontName?.style, firstRun?.fontName?.postscript)
    ?? 400;
}

function weightFromName(style: string | undefined, postscript: string | undefined): number | null {
  // Concatenate so a postscript like "TitilliumWeb-SemiBoldItalic" matches
  // "semibold" via inclusion regardless of whether `style` was set.
  const haystack = `${style ?? ''} ${postscript ?? ''}`.toLowerCase();
  if (!haystack.trim()) return null;
  // Order matters: longer/more specific names first so "extrabold" doesn't
  // match the "bold" rule and end up at 700.
  if (/(thin|hairline)/.test(haystack)) return 100;
  if (/(ultralight|extralight|extra\s+light)/.test(haystack)) return 200;
  if (/light/.test(haystack)) return 300;
  if (/(ultrablack|extrablack|extra\s+black)/.test(haystack)) return 950;
  if (/(black|heavy)/.test(haystack)) return 900;
  if (/(ultrabold|extrabold|extra\s+bold)/.test(haystack)) return 800;
  if (/(semibold|demibold|semi\s+bold|demi\s+bold)/.test(haystack)) return 600;
  if (/medium/.test(haystack)) return 500;
  if (/bold/.test(haystack)) return 700;
  if (/(regular|normal|book|roman)/.test(haystack)) return 400;
  return null;
}

/**
 * MVP text renderer. Uses the first text run's style for the whole string,
 * breaks on whitespace, and wraps to the node's width. Loses:
 *   - per-character styling
 *   - Figma's exact line-height/letter-spacing math
 *   - text-align other than left
 * These are acceptable losses for a first pass; text fidelity is earmarked
 * for v2 (real PSD text layers).
 */
export function drawText(
  ctx: SKRSContext2D,
  node: FigmaNode,
  width: number,
  height: number,
): void {
  const content = firstString(
    node.content,
    node.textData?.content,
    node.textData?.characters,
  );
  if (!content) return;

  const firstRun = node.textData?.runs?.[0];
  const family =
    firstString(node.fontName?.family, firstRun?.fontName?.family) ?? 'sans-serif';
  const size = node.fontSize ?? firstRun?.fontSize ?? 16;
  const weight = resolveFontWeight(node, firstRun);

  // Resolve the fill colour through `resolvePaintColor` so the SOLID
  // paint's per-paint `opacity` (separate from the colour's hex alpha)
  // folds into the rendered alpha channel. The wallet's "NFT" badge under
  // the post-card header has fillPaints `{ color: "#c2ccc9", opacity: 0.6 }` —
  // reading just `paint.color` left it at a near-white pixel; the
  // renderer needs the 0.6 alpha to render the designed medium-grey.
  ctx.fillStyle = resolveTextFillStyle(node, firstRun);
  const style = node.fontName?.style?.toLowerCase().includes('italic') ? 'italic' : 'normal';
  if (!GlobalFonts.has(family)) warnMissingFont(family);
  // Quote family so multi-word names like "Whyte Inktrap" parse correctly.
  // A fallback chain favours geometric fallbacks for display families and
  // ends at the generic sans-serif so browsers/napi-rs can always resolve.
  const fallbacks = pickFallbackChain(family, weight);
  ctx.font = `${style} ${weight} ${size}px ${fallbacks}`;
  ctx.textBaseline = 'alphabetic';

  const align = node.textAlignHorizontal ?? 'LEFT';
  const valign = node.textAlignVertical ?? 'TOP';
  // Figma's auto-resize mode tells us whether the node's width is authoritative.
  //   HEIGHT / NONE → width is fixed, wrap at node width.
  //   WIDTH_AND_HEIGHT / TRUNCATE → node grew to fit a single line, don't wrap
  //     (our fallback font is often wider than the original and would otherwise
  //     fold correctly-laid-out text into multiple lines).
  const autoResize = node.textAutoResize ?? 'NONE';
  const shouldWrap = autoResize === 'HEIGHT' || autoResize === 'NONE';
  let lines = shouldWrap
    ? wrapText(ctx, content, Math.max(1, width))
    : content.split(/\r?\n/);
  // `textTruncation: "ENDING"` + a `maxLines` cap → truncate overflow with
  // an ellipsis. Without this, fixed-width fields like the wallet's
  // 0xc4c1…b21a address renders the full 76-char hex past the right edge.
  // Skip in `WIDTH_AND_HEIGHT` mode: the rasterizer already grew the
  // canvas to accommodate the measured text, so a one-line "Transfer
  // amount" label that happens to read 9 px wider than the source bbox
  // (fallback-font drift) shouldn't suddenly become "Transfer amo…".
  const truncation = (node.textTruncation as string | undefined) ?? 'DISABLED';
  const maxLines = typeof node.maxLines === 'number' ? node.maxLines : undefined;
  if (truncation === 'ENDING' && autoResize !== 'WIDTH_AND_HEIGHT') {
    lines = applyEndingTruncation(ctx, lines, Math.max(1, width), maxLines);
  }
  const lineHeightVal = resolveLineHeight(node.lineHeight, size);
  // CAP_HEIGHT trim: Figma sets the text bbox to cap height, not full line
  // height. Baseline for row 0 is (approximately) cap height below the top.
  // Approximate cap height as ~0.7 of the em size across fallback fonts.
  const capHeight = Math.round(size * 0.7);
  const firstBaseline = node.leadingTrim === 'CAP_HEIGHT' ? capHeight : Math.round(size * 0.82);
  const totalTextHeight = (lines.length - 1) * lineHeightVal + size;
  let yStart = firstBaseline;
  if (valign === 'CENTER') yStart += Math.max(0, (height - totalTextHeight) / 2);
  else if (valign === 'BOTTOM') yStart += Math.max(0, height - totalTextHeight);
  // If the node has rich-text overrides — `characterStyleIDs` plus a
  // `styleOverrideTable` keyed by `styleID` — split each line into
  // run segments and draw each with its own font/colour. Otherwise fall
  // back to a single fillText per line.
  const richTextRuns = buildRichTextSegments(node, content, ctx, family, weight, size, style);
  let cursor = 0;
  let y = yStart;
  for (const line of lines) {
    if (y - size > height) break;
    if (richTextRuns) {
      // Match this line's characters back into the original `content`
      // string by string-searching from the cursor. wrapText trims
      // trailing whitespace at line breaks, so the cursor may need to
      // skip over a space or two.
      const found = content.indexOf(line, cursor);
      const lineStart = found >= 0 ? found : cursor;
      drawRichLine(
        ctx, line, lineStart, richTextRuns, width, align, y,
      );
      cursor = lineStart + line.length;
    } else {
      let x = 0;
      if (align === 'CENTER') {
        const metrics = ctx.measureText(line);
        x = Math.round((width - metrics.width) / 2);
      } else if (align === 'RIGHT') {
        const metrics = ctx.measureText(line);
        x = Math.round(width - metrics.width);
      }
      ctx.fillText(line, x, y);
    }
    y += lineHeightVal;
  }
}

/** A character-range slice of the original text with its own resolved
 *  font / fillStyle. `start` and `end` index into the node's full content
 *  string so the renderer can find which segments fall inside a wrapped
 *  output line. */
interface RichTextSegment {
  start: number;
  end: number;
  font: string;
  fillStyle: string;
}

/**
 * Walk `characterStyleIDs` and group consecutive same-styleID characters
 * into segments. Each segment carries its own font / fillStyle string,
 * pre-baked so the draw loop just sets ctx props and calls fillText.
 * Returns null when the node has no rich-text data — caller falls back
 * to the single-style fast path.
 */
function buildRichTextSegments(
  node: FigmaNode,
  content: string,
  ctx: SKRSContext2D,
  baseFamily: string,
  baseWeight: number,
  baseSize: number,
  baseStyle: string,
): RichTextSegment[] | null {
  const ids = node.textData?.characterStyleIDs;
  const table = node.textData?.styleOverrideTable;
  if (!Array.isArray(ids) || ids.length === 0) return null;
  if (!Array.isArray(table) || table.length === 0) return null;
  // Index the override table by `styleID`. A characterStyleID of 0 means
  // "use the base style" — no override.
  const byId = new Map<number, NonNullable<FigmaNode['textData']>['styleOverrideTable'] extends (infer E)[] | undefined ? E : never>();
  for (const entry of table) {
    if (entry && typeof entry.styleID === 'number') byId.set(entry.styleID, entry);
  }
  const baseColor = resolveTextFillStyle(node, node.textData?.runs?.[0]);
  const baseFont = `${baseStyle} ${baseWeight} ${baseSize}px ${pickFallbackChain(baseFamily, baseWeight)}`;

  const segments: RichTextSegment[] = [];
  // Walk the full content. `characterStyleIDs` can be SHORTER than the
  // content (Figma trims trailing zeroes — e.g. the wallet's
  // "Get up to 0.10 ETH for each of the referral that joins crypto."
  // has only 18 IDs because the rest are all `0`/base style). Treat any
  // missing index as `0` so the trailing characters still get rendered
  // with the base style.
  const length = content.length;
  let i = 0;
  while (i < length) {
    const id = ids[i] ?? 0;
    let j = i + 1;
    while (j < length && (ids[j] ?? 0) === id) j++;
    if (id === 0) {
      segments.push({ start: i, end: j, font: baseFont, fillStyle: baseColor });
    } else {
      const entry = byId.get(id);
      if (!entry) {
        segments.push({ start: i, end: j, font: baseFont, fillStyle: baseColor });
      } else {
        const family = entry.fontName?.family ?? baseFamily;
        const sz = typeof entry.fontSize === 'number' ? entry.fontSize : baseSize;
        const weight = typeof entry.fontWeight === 'number'
          ? entry.fontWeight
          : (weightFromName(entry.fontName?.style, entry.fontName?.postscript) ?? baseWeight);
        const styl = entry.fontName?.style?.toLowerCase().includes('italic') ? 'italic' : baseStyle;
        const overridePaint = entry.fillPaints?.find((p) => p.type === 'SOLID' && paintIsVisible(p));
        const fillStyle = overridePaint && typeof overridePaint.color === 'string'
          ? rgbaToCss(resolvePaintColor(overridePaint))
          : baseColor;
        segments.push({
          start: i,
          end: j,
          font: `${styl} ${weight} ${sz}px ${pickFallbackChain(family, weight)}`,
          fillStyle,
        });
      }
    }
    i = j;
  }
  if (segments.length === 0) return null;
  return segments;
}

/**
 * Draw one wrapped line by walking all segments that intersect the
 * line's character range and fillText-ing each substring with its own
 * ctx state. Computes the total line width up front so CENTER / RIGHT
 * alignment can position correctly.
 */
function drawRichLine(
  ctx: SKRSContext2D,
  line: string,
  lineStart: number,
  segments: RichTextSegment[],
  frameWidth: number,
  align: string,
  y: number,
): void {
  const lineEnd = lineStart + line.length;
  // Build the slice of segments that overlap [lineStart, lineEnd).
  type Slice = { text: string; font: string; fillStyle: string; width: number };
  const slices: Slice[] = [];
  for (const seg of segments) {
    if (seg.end <= lineStart) continue;
    if (seg.start >= lineEnd) break;
    const a = Math.max(seg.start, lineStart);
    const b = Math.min(seg.end, lineEnd);
    if (b <= a) continue;
    const text = line.slice(a - lineStart, b - lineStart);
    if (text.length === 0) continue;
    ctx.font = seg.font;
    const width = ctx.measureText(text).width;
    slices.push({ text, font: seg.font, fillStyle: seg.fillStyle, width });
  }
  if (slices.length === 0) return;
  let total = 0;
  for (const s of slices) total += s.width;
  let x = 0;
  if (align === 'CENTER') x = Math.round((frameWidth - total) / 2);
  else if (align === 'RIGHT') x = Math.round(frameWidth - total);
  for (const s of slices) {
    ctx.font = s.font;
    ctx.fillStyle = s.fillStyle;
    ctx.fillText(s.text, x, y);
    x += s.width;
  }
}

/**
 * Figma commonly uses display families (Whyte Inktrap, Inter, etc.) that are
 * rarely installed on headless machines. Keep the requested family first so
 * Photoshop renders it correctly when available, but chain through common
 * near-matches for the preview rasteriser.
 */
function pickFallbackChain(family: string, weight: number): string {
  const quoted = `"${family}"`;
  const lower = family.toLowerCase();
  const chain = [quoted];
  if (weight >= 700) chain.push('"Arial Black"', '"Helvetica Neue"');
  if (lower.includes('mono') || lower.includes('code')) chain.push('"Menlo"', 'monospace');
  else if (lower.includes('serif') && !lower.includes('sans')) chain.push('"Georgia"', 'serif');
  else chain.push('"Arial"', '"Helvetica"', 'sans-serif');
  // Dedupe while preserving order.
  return Array.from(new Set(chain)).join(', ');
}

function resolveLineHeight(lh: unknown, size: number): number {
  if (lh == null) return Math.round(size * 1.2);
  if (typeof lh === 'number') return lh;
  if (typeof lh === 'string') {
    const m = /([\d.]+)\s*%/.exec(lh);
    if (m && m[1]) return (parseFloat(m[1]) / 100) * size;
    const n = parseFloat(lh);
    if (Number.isFinite(n)) return n;
    return Math.round(size * 1.2);
  }
  if (typeof lh === 'object' && lh && 'value' in (lh as object)) {
    const obj = lh as { value?: number; units?: string };
    if (typeof obj.value === 'number') {
      if (obj.units === 'RAW' || obj.units === 'FONT_SIZE') return size * obj.value;
      return obj.value;
    }
  }
  return Math.round(size * 1.2);
}

/**
 * Cap `lines` to `maxLines` and add a trailing ellipsis when content was
 * cut off. Also handles single unbreakable tokens that exceed `maxWidth`
 * on the visible last line (e.g. a long hex address with no spaces): chop
 * characters off the end until `text + "…"` fits.
 */
function applyEndingTruncation(
  ctx: SKRSContext2D,
  lines: string[],
  maxWidth: number,
  maxLines: number | undefined,
): string[] {
  if (lines.length === 0) return lines;
  const cap = typeof maxLines === 'number' && maxLines > 0 ? maxLines : lines.length;
  const visible = lines.length > cap ? lines.slice(0, cap) : lines.slice();
  const lastIdx = visible.length - 1;
  const last = visible[lastIdx] ?? '';
  const overflowedLines = lines.length > cap;
  const overflowedWidth = ctx.measureText(last).width > maxWidth;
  if (!overflowedLines && !overflowedWidth) return visible;
  visible[lastIdx] = truncateWithEllipsis(ctx, last, maxWidth);
  return visible;
}

function truncateWithEllipsis(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  const ell = '…';
  if (text.length === 0) return ell;
  const ellWidth = ctx.measureText(ell).width;
  if (ellWidth >= maxWidth) return ell;
  // Binary search for the longest prefix where prefix + "…" still fits.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid)).width + ellWidth <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo).trimEnd() + ell;
}

function wrapText(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  const paragraphs = text.split(/\r?\n/);
  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      out.push('');
      continue;
    }
    const words = paragraph.split(/(\s+)/);
    let current = '';
    for (const token of words) {
      const candidate = current + token;
      if (ctx.measureText(candidate).width > maxWidth && current.length > 0) {
        out.push(current.trimEnd());
        current = token.trimStart();
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) out.push(current.trimEnd());
  }
  return out;
}

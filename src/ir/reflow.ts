import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import type { FigmaNode } from '../input/types.js';

/**
 * Reflow horizontal-stack auto-layout to accommodate wider fallback-font
 * text. The wallet's "Transaction fee" Item frame is the canonical case:
 * the source design lays out a 90-px-wide "Transaction fee" label at x=0
 * and a 14-px info icon at x=98 (90 + 8 stackSpacing). Our Arial
 * fallback measures the same string at ~94 px, so without reflow the
 * trailing "e" ends up touching the icon. Walk every HORIZONTAL stack
 * frame and, when a `textAutoResize: "WIDTH_AND_HEIGHT"` text leaf
 * measures wider than its source `size.x`, push the leaf's right edge
 * out to the measured width and shift every later sibling in the same
 * stack right by the same delta — recreating the gap the auto-layout
 * intended.
 *
 * Only handles the leaf-text case. Nested frames whose own size.x would
 * auto-grow with their content aren't touched: fig2json strips
 * `stackPrimarySizing`, so we can't tell `AUTO` apart from `FIXED`, and
 * blindly resizing parents would break designs that *deliberately* fix
 * a frame's width and let content overflow.
 */
export function reflowHorizontalStacks(node: FigmaNode): void {
  // Depth-first: settle each child's own internal layout before we use
  // its size.x to lay out its siblings.
  for (const child of node.children ?? []) {
    reflowHorizontalStacks(child);
  }
  if (node.stackMode !== 'HORIZONTAL' || !Array.isArray(node.children)) return;

  // Children in fig2json output aren't guaranteed to be in left-to-right
  // order — sort by transform.x so cumulative shifts apply correctly.
  const ordered = node.children
    .map((c, idx) => ({ child: c, idx, x: c.transform?.x ?? 0 }))
    .sort((a, b) => a.x - b.x);

  let cumulativeShift = 0;
  for (const { child } of ordered) {
    if (cumulativeShift > 0) {
      const t = child.transform ?? { x: 0, y: 0 };
      child.transform = { ...t, x: (t.x ?? 0) + cumulativeShift };
    }
    if (
      isTextLeaf(child)
      && child.textAutoResize === 'WIDTH_AND_HEIGHT'
      && typeof child.size?.x === 'number'
    ) {
      const measured = measureUnwrappedWidth(child);
      if (measured != null && measured > child.size.x) {
        const extra = measured - child.size.x;
        child.size = { ...child.size, x: measured };
        cumulativeShift += extra;
      }
    }
  }
}

function isTextLeaf(node: FigmaNode): boolean {
  if (node.type === 'TEXT') return true;
  // `inferNodeType` runs before reflow, so node.type is already set —
  // but guard against nodes that don't have a type yet (e.g. styles
  // applied without the inference pass).
  return node.textData != null || node.fontSize != null;
}

let sharedMeasureCtx: SKRSContext2D | null = null;
function getMeasureCtx(): SKRSContext2D {
  if (sharedMeasureCtx) return sharedMeasureCtx;
  sharedMeasureCtx = createCanvas(1, 1).getContext('2d');
  return sharedMeasureCtx;
}

function measureUnwrappedWidth(node: FigmaNode): number | null {
  const content = firstString(
    node.content,
    node.textData?.content,
    node.textData?.characters,
  );
  if (!content) return null;
  const family = node.fontName?.family ?? 'sans-serif';
  const firstRun = node.textData?.runs?.[0];
  const size = node.fontSize ?? firstRun?.fontSize ?? 16;
  // Same weight-from-style derivation as `render/text.ts` — Bold captions
  // measure noticeably narrower at weight 400, which would under-estimate
  // the reflow shift.
  const weight = resolveWeightFromName(
    node.fontName?.style,
    node.fontName?.postscript,
    firstRun?.fontName?.style,
    firstRun?.fontName?.postscript,
    typeof node.fontWeight === 'number' ? node.fontWeight : undefined,
    typeof firstRun?.fontWeight === 'number' ? firstRun.fontWeight : undefined,
  );
  const style = node.fontName?.style?.toLowerCase().includes('italic') ? 'italic' : 'normal';
  const ctx = getMeasureCtx();
  ctx.font = `${style} ${weight} ${size}px ${pickFallbackChain(family, weight)}`;
  // WIDTH_AND_HEIGHT doesn't wrap, so split only on explicit newlines and
  // take the longest line.
  let max = 0;
  for (const line of content.split(/\r?\n/)) {
    max = Math.max(max, ctx.measureText(line).width);
  }
  return Math.ceil(max);
}

function firstString(...candidates: Array<unknown>): string | undefined {
  for (const c of candidates) if (typeof c === 'string' && c.length > 0) return c;
  return undefined;
}

/**
 * Same weight derivation as `render/text.ts` (kept duplicated to avoid
 * a render→ir import cycle). Try explicit `fontWeight` first, then
 * parse the OpenType-style name out of `style` / `postscript`.
 */
function resolveWeightFromName(...candidates: Array<string | number | undefined>): number {
  for (const c of candidates) {
    if (typeof c === 'number') return c;
  }
  const haystack = candidates.filter((c): c is string => typeof c === 'string').join(' ').toLowerCase();
  if (!haystack.trim()) return 400;
  if (/(thin|hairline)/.test(haystack)) return 100;
  if (/(ultralight|extralight|extra\s+light)/.test(haystack)) return 200;
  if (/light/.test(haystack)) return 300;
  if (/(ultrablack|extrablack|extra\s+black)/.test(haystack)) return 950;
  if (/(black|heavy)/.test(haystack)) return 900;
  if (/(ultrabold|extrabold|extra\s+bold)/.test(haystack)) return 800;
  if (/(semibold|demibold|semi\s+bold|demi\s+bold)/.test(haystack)) return 600;
  if (/medium/.test(haystack)) return 500;
  if (/bold/.test(haystack)) return 700;
  return 400;
}

/**
 * Mirrors the fallback chain in `render/text.ts`. Keeping this duplicated
 * is intentional: pulling it into a shared helper would create a
 * `render/text` ↔ `ir/reflow` import cycle (text imports types, reflow
 * sits between input and render).
 */
function pickFallbackChain(family: string, weight: number): string {
  const quoted = `"${family}"`;
  const lower = family.toLowerCase();
  const chain = [quoted];
  if (weight >= 700) chain.push('"Arial Black"', '"Helvetica Neue"');
  if (lower.includes('mono') || lower.includes('code')) chain.push('"Menlo"', 'monospace');
  else if (lower.includes('serif') && !lower.includes('sans')) chain.push('"Georgia"', 'serif');
  else chain.push('"Arial"', '"Helvetica"', 'sans-serif');
  return Array.from(new Set(chain)).join(', ');
}

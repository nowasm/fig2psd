import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { initializeCanvas } from 'ag-psd';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { loadInput } from './input/load.js';
import {
  buildIRFromNode,
  walkIR,
  type IRNode,
  type IRTree,
} from './ir/walk.js';
import { reflowHorizontalStacks } from './ir/reflow.js';
import type { FigmaNode } from './input/types.js';
import { buildPsd, writePsdFile } from './writer/psd.js';
import type { Layer } from 'ag-psd';

const FRAME_LIKE_TYPES = new Set([
  'FRAME',
  'GROUP',
  'SECTION',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
]);

/** Frames bigger than this turn into Photoshop layers/masks whose pixel
 *  allocation Skia (and Photoshop on load) struggles to keep in memory.
 *  4096 covers retina-class artboards while flagging the multi-page giants
 *  (e.g. background frames whose local rect spans 40k+ px). */
const LARGE_FRAME_AXIS = 4096;
const MAX_LARGE_FRAME_WARNINGS = 10;

function nodePath(node: IRNode): string {
  const segs: string[] = [];
  let n: IRNode | null = node;
  while (n) {
    segs.unshift(n.name);
    n = n.parent;
  }
  return segs.join(' / ');
}

/**
 * Warn once per oversized frame so users know which node will eat memory.
 * Photoshop refuses to load PSDs whose flattened layer pixels exceed its
 * working-memory budget — those failures look like "scratch disk full" or
 * silent layer drops, with no hint pointing back at the offending frame.
 */
function warnLargeFrames(tree: IRTree, scope: string): void {
  if (process.env.FIG2PSD_QUIET) return;
  const seen = new Set<string>();
  const offenders: Array<{ path: string; type: string; w: number; h: number }> = [];
  walkIR(tree.root, (n: IRNode) => {
    if (!FRAME_LIKE_TYPES.has(n.type)) return;
    const bb = n.absoluteBounds;
    const w = Math.ceil(bb.width);
    const h = Math.ceil(bb.height);
    if (w <= LARGE_FRAME_AXIS && h <= LARGE_FRAME_AXIS) return;
    const path = nodePath(n);
    const key = `${path}|${n.type}|${w}x${h}`;
    if (seen.has(key)) return;
    seen.add(key);
    offenders.push({ path, type: n.type, w, h });
  });
  if (offenders.length === 0) return;
  console.error(
    `[fig2psd] warning (${scope}): ${offenders.length} frame(s) exceed ${LARGE_FRAME_AXIS}px on at least one axis. ` +
      `Photoshop may run out of memory while loading the resulting .psd — consider trimming or rasterising these frames in Figma first:`,
  );
  for (const o of offenders.slice(0, MAX_LARGE_FRAME_WARNINGS)) {
    console.error(`[fig2psd]   - ${o.w}×${o.h} (${o.type}) ${o.path}`);
  }
  if (offenders.length > MAX_LARGE_FRAME_WARNINGS) {
    console.error(`[fig2psd]   … and ${offenders.length - MAX_LARGE_FRAME_WARNINGS} more`);
  }
}

// ag-psd uses createCanvas internally to decode pixel data during reads
// and certain compose paths during writes. Wire it up once per process.
let canvasInitialized = false;
function ensureCanvas(): void {
  if (canvasInitialized) return;
  initializeCanvas(createCanvas as unknown as Parameters<typeof initializeCanvas>[0]);
  canvasInitialized = true;
}

const loadedFontDirs = new Set<string>();
function registerFontsFromDirs(dirs: string[] | undefined, verbose: boolean): void {
  for (const dir of dirs ?? []) {
    const abs = resolve(dir);
    if (loadedFontDirs.has(abs)) continue;
    if (!existsSync(abs)) {
      if (verbose) console.error(`[fig2psd] fonts dir not found: ${abs}`);
      continue;
    }
    const count = GlobalFonts.loadFontsFromDir(abs);
    loadedFontDirs.add(abs);
    if (verbose) console.error(`[fig2psd] loaded ${count} font file(s) from ${abs}`);
  }
}

interface PageLayer {
  pageName: string;
  layer: FigmaNode;
}

/**
 * Walk the loaded document and yield one (page, layer) pair per top-level
 * frame-like child of every CANVAS page. Zero-size children are dropped —
 * fig2json sometimes emits stub nodes that produce a 1×1 PSD otherwise.
 *
 * Document shapes we accept:
 *   DOCUMENT → CANVAS[] → frame-like[]   (typical multi-page file)
 *   CANVAS   → frame-like[]              (single-page file, document was unwrapped upstream)
 *   anything else                        → emit as a single anonymous "Document" page with one layer
 */
function enumeratePageLayers(document: FigmaNode): PageLayer[] {
  const pages: FigmaNode[] = [];
  if (document.type === 'DOCUMENT') {
    for (const c of document.children ?? []) {
      if (c.type === 'CANVAS') pages.push(c);
    }
  } else if (document.type === 'CANVAS') {
    pages.push(document);
  }

  if (pages.length === 0) {
    return [{ pageName: 'Document', layer: document }];
  }

  const out: PageLayer[] = [];
  for (const page of pages) {
    const pageName = (typeof page.name === 'string' && page.name.length > 0) ? page.name : 'Page';
    for (const child of page.children ?? []) {
      const w = child.size?.x ?? 0;
      const h = child.size?.y ?? 0;
      // Allow groups/sections without explicit size — buildIR derives bounds
      // from descendants for them. Only skip leaves with no extent at all.
      const hasExtent = (w > 0 && h > 0) || (child.children?.length ?? 0) > 0;
      if (!hasExtent) continue;
      out.push({ pageName, layer: child });
    }
  }
  return out;
}

/** Strip path-unsafe characters so a Figma layer name can become a filename. */
function sanitizeName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\/\\:*?"<>|\x00-\x1F]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[.\s]+$/, '')
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Disambiguate when two siblings share a sanitized name. */
function uniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let i = 2;
  while (used.has(`${base} (${i})`)) i += 1;
  const next = `${base} (${i})`;
  used.add(next);
  return next;
}

export interface RunOptions {
  inputDir: string;
  /** Output directory. Defaults to `<inputDir>/out`. One PSD is written per
   *  top-level layer per page, under `<outputDir>/<page>/<layer>.psd`. */
  outputDir?: string;
  verbose?: boolean;
  fontDirs?: string[];
  /** Uniform export scale (e.g. 2 for 2× resolution). Default: 1. */
  scale?: number;
}

export interface RunFile {
  path: string;
  bytes: number;
  pageName: string;
  layerName: string;
  nodeCount: number;
  layerCount: number;
}

export interface RunResult {
  outputDir: string;
  files: RunFile[];
  totalBytes: number;
  totalLayers: number;
}

function countLayersDeep(layers: Layer[] | undefined): number {
  let n = 0;
  for (const l of layers ?? []) {
    n += 1;
    if (l.children) n += countLayersDeep(l.children);
  }
  return n;
}

export async function run(opts: RunOptions): Promise<RunResult> {
  ensureCanvas();
  registerFontsFromDirs(opts.fontDirs, opts.verbose ?? false);

  const input = loadInput(opts.inputDir);
  // Reflow horizontal-stack auto-layout against the now-registered fonts:
  // a `WIDTH_AND_HEIGHT` text leaf whose fallback measure exceeds its
  // source `size.x` would otherwise make following siblings (e.g. the
  // info icon next to "Transaction fee") sit too close. Has to run after
  // `registerFontsFromDirs` so canvas's measureText sees the right
  // glyph widths, and before `buildIRFromNode` so the shifted child
  // transforms feed into the IR's absoluteTransform composition.
  reflowHorizontalStacks(input.document);
  const outputDir = resolve(opts.outputDir ?? join(input.inputDir, 'out'));
  mkdirSync(outputDir, { recursive: true });

  const scale = Number.isFinite(opts.scale) && (opts.scale ?? 0) > 0 ? (opts.scale as number) : 1;

  const targets = enumeratePageLayers(input.document);
  if (opts.verbose) {
    console.error(
      `[fig2psd] exporting ${targets.length} layer(s) at ${scale}× → ${outputDir}`,
    );
  }

  const files: RunFile[] = [];
  let totalBytes = 0;
  let totalLayers = 0;
  const usedPerPage = new Map<string, Set<string>>();

  for (const { pageName, layer } of targets) {
    const tree = buildIRFromNode(layer, scale);
    const layerLabel = `${pageName} / ${tree.root.name}`;
    warnLargeFrames(tree, layerLabel);

    const psd = await buildPsd({ tree, imagesDir: input.imagesDir, scale });
    const layerCount = countLayersDeep(psd.children);

    const safePage = sanitizeName(pageName, 'Page');
    const pageDir = join(outputDir, safePage);
    mkdirSync(pageDir, { recursive: true });

    const used = usedPerPage.get(safePage) ?? new Set<string>();
    usedPerPage.set(safePage, used);

    const baseName = sanitizeName(tree.root.name, tree.root.type || 'Layer');
    const layerName = uniqueName(baseName, used);
    const outPath = join(pageDir, `${layerName}.psd`);
    const bytes = writePsdFile(psd, outPath);

    files.push({
      path: outPath,
      bytes,
      pageName,
      layerName,
      nodeCount: tree.nodeCount,
      layerCount,
    });
    totalBytes += bytes;
    totalLayers += layerCount;

    if (opts.verbose) {
      console.error(
        `[fig2psd] wrote ${outPath} nodes=${tree.nodeCount} layers=${layerCount} bytes=${bytes}`,
      );
    }
  }

  if (opts.verbose) {
    console.error(
      `[fig2psd] done: files=${files.length} layers=${totalLayers} bytes=${totalBytes}`,
    );
  }

  return { outputDir, files, totalBytes, totalLayers };
}

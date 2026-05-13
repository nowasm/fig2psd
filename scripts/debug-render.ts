#!/usr/bin/env node
/**
 * Debug helper: load a fig2json directory, build IR, rasterise each leaf,
 * and composite into a PNG for visual comparison against thumbnail.png.
 * Writes debug.png into the input directory.
 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCanvas, initializeCanvas as _init } from '@napi-rs/canvas';
import { initializeCanvas } from 'ag-psd';
import { loadInput } from '../src/input/load.js';
import { buildIR, walkIR, type IRNode } from '../src/ir/walk.js';
import { rasterizeNode } from '../src/render/rasterize.js';

initializeCanvas(createCanvas as unknown as Parameters<typeof initializeCanvas>[0]);

const input = loadInput(process.argv[2] ?? 'test/figma/single');
const tree = buildIR(input.document);
const root = tree.root;

const width = Math.max(1, Math.round(root.absoluteBounds.width));
const height = Math.max(1, Math.round(root.absoluteBounds.height));
const offX = root.absoluteBounds.x;
const offY = root.absoluteBounds.y;

console.log(`root=${root.name} type=${root.type} bounds=${JSON.stringify(root.absoluteBounds)}`);
console.log(`canvas = ${width}x${height}, offset=(${offX}, ${offY})`);

const canvas = createCanvas(width, height);
const ctx = canvas.getContext('2d');

// White background to match Figma canvas default
ctx.fillStyle = '#ffffff';
ctx.fillRect(0, 0, width, height);

let drawn = 0;
let skipped = 0;
const GROUP = new Set(['FRAME','GROUP','SECTION','COMPONENT','COMPONENT_SET','INSTANCE','CANVAS','DOCUMENT']);

function hasPaint(n: IRNode): boolean {
  const s = n.source;
  const fills = (s.fillPaints ?? []).some((p) => p.visible !== false && (p.opacity ?? 1) > 0);
  const strokes = (s.strokePaints ?? []).some((p) => p.visible !== false && (p.opacity ?? 1) > 0);
  return fills || strokes;
}

async function drawNode(n: IRNode): Promise<void> {
  const isGroup = GROUP.has(n.type) && n.children.length > 0;
  if (!isGroup || hasPaint(n)) {
    const r = await rasterizeNode(n, input.imagesDir);
    if (r) {
      const x = Math.round(r.offsetX - offX);
      const y = Math.round(r.offsetY - offY);
      ctx.globalAlpha = n.defaults.opacity;
      ctx.drawImage(r.canvas as any, x, y);
      ctx.globalAlpha = 1;
      drawn++;
      console.log(` ${n.type} "${n.name}" @(${x},${y}) ${r.width}x${r.height}`);
    } else {
      skipped++;
    }
  }
  if (isGroup) {
    for (const c of n.children) await drawNode(c);
  }
}

for (const child of root.children) await drawNode(child);

const outPath = join(resolve(process.argv[2] ?? 'test/figma/single'), 'debug.png');
writeFileSync(outPath, canvas.toBuffer('image/png'));
console.log(`drew=${drawn} skipped=${skipped} -> ${outPath}`);

#!/usr/bin/env node
/**
 * Read an out.psd and write its composite preview as a PNG alongside it.
 * Lets us eyeball what the writer produced without firing up Photoshop.
 *
 * Honors group masks: ag-psd attaches `mask` to a folder layer when fig2psd
 * emitted one for `clipsContent`. We composite each folder onto its own
 * sub-canvas, multiply the mask, then draw the result on the parent — which
 * matches Photoshop's "clip to mask" semantics for that subtree.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { initializeCanvas, readPsd } from 'ag-psd';
import { createCanvas } from '@napi-rs/canvas';

initializeCanvas(createCanvas as unknown as Parameters<typeof initializeCanvas>[0]);

const psdPath = process.argv[2];
if (!psdPath) {
  console.error('usage: render-psd <path-to-psd>');
  process.exit(1);
}
const buf = readFileSync(psdPath);
const psd = readPsd(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), {
  useImageData: false,
});
console.log(`psd ${psd.width}x${psd.height}`);

const W = psd.width;
const H = psd.height;
const canvas = createCanvas(W, H);
const ctx = canvas.getContext('2d');
ctx.fillStyle = '#ffffff';
ctx.fillRect(0, 0, W, H);

type AgLayer = NonNullable<typeof psd.children>[number];
type AnyCanvas = Parameters<typeof ctx.drawImage>[0];

function drawLayer(target: ReturnType<typeof createCanvas>['getContext'] extends (k: '2d') => infer C ? C : never, l: AgLayer): void {
  if (l.hidden) return;
  const op = (l.opacity ?? 1) > 1 ? (l.opacity as number) / 255 : (l.opacity ?? 1);

  if (l.children && l.children.length > 0) {
    // Folder: composite children onto a sub-canvas, apply the group mask,
    // then drawImage the result onto the target.
    const sub = createCanvas(W, H);
    const sctx = sub.getContext('2d');
    for (const c of l.children) drawLayer(sctx as unknown as typeof target, c);
    if (l.mask && l.mask.canvas) {
      const mleft = l.mask.left ?? 0;
      const mtop = l.mask.top ?? 0;
      const mright = l.mask.right ?? mleft;
      const mbottom = l.mask.bottom ?? mtop;
      const mWidth = mright - mleft;
      const mHeight = mbottom - mtop;
      // Build a binary alpha mask the size of the PSD: white where the
      // group's mask shape is opaque, transparent elsewhere. defaultColor
      // 0 means "outside the mask bounds is hidden".
      const fullMask = createCanvas(W, H);
      const fctx = fullMask.getContext('2d');
      if ((l.mask.defaultColor ?? 0) > 0) {
        fctx.fillStyle = '#ffffff';
        fctx.fillRect(0, 0, W, H);
      }
      if (mWidth > 0 && mHeight > 0) {
        fctx.drawImage(l.mask.canvas as unknown as AnyCanvas, mleft, mtop);
      }
      // Multiply the sub canvas's alpha by the mask's red channel.
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(fullMask as unknown as AnyCanvas, 0, 0);
      sctx.globalCompositeOperation = 'source-over';
    }
    target.globalAlpha = op;
    target.drawImage(sub as unknown as AnyCanvas, 0, 0);
    target.globalAlpha = 1;
    return;
  }

  if (l.canvas) {
    target.globalAlpha = op;
    target.drawImage(l.canvas as unknown as AnyCanvas, l.left ?? 0, l.top ?? 0);
    target.globalAlpha = 1;
  }
}

for (const l of psd.children ?? []) drawLayer(ctx as any, l);

const outPath = join(dirname(psdPath), basename(psdPath, '.psd') + '.preview.png');
writeFileSync(outPath, canvas.toBuffer('image/png'));
console.log('wrote', outPath);

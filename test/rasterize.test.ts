import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadInput } from '../src/input/load.js';
import { buildIR } from '../src/ir/walk.js';
import { rasterizeNode } from '../src/render/rasterize.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('rasterizeNode', () => {
  it('produces a valid PNG buffer for a solid rectangle', async () => {
    const input = loadInput(join(here, 'fixtures', 'hello-frame'));
    const { root } = buildIR(input.document);
    const box = root.children[0]!;
    const result = await rasterizeNode(box, input.imagesDir);
    expect(result).not.toBeNull();
    expect(result!.width).toBe(100);
    expect(result!.height).toBe(80);

    const png = await result!.canvas.toBuffer('image/png');
    // PNG magic: 89 50 4E 47 0D 0A 1A 0A
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);
    expect(png[2]).toBe(0x4e);
    expect(png[3]).toBe(0x47);
    expect(png.length).toBeGreaterThan(100);
  });

  it('paints the rectangle with the declared fill color', async () => {
    const input = loadInput(join(here, 'fixtures', 'hello-frame'));
    const { root } = buildIR(input.document);
    const box = root.children[0]!; // #ff5500 fill
    const result = await rasterizeNode(box, input.imagesDir);
    const ctx = result!.canvas.getContext('2d');
    const pixel = ctx.getImageData(10, 10, 1, 1).data;
    expect(pixel[0]).toBe(0xff);
    expect(pixel[1]).toBe(0x55);
    expect(pixel[2]).toBe(0x00);
    expect(pixel[3]).toBe(0xff);
  });
});

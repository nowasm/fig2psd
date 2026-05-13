import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync, unlinkSync } from 'node:fs';
import { readPsd, initializeCanvas, type Layer, type Psd } from 'ag-psd';
import { createCanvas } from '@napi-rs/canvas';

initializeCanvas(createCanvas as unknown as Parameters<typeof initializeCanvas>[0]);
import { loadInput } from '../src/input/load.js';
import { buildIR } from '../src/ir/walk.js';
import { buildPsd, writePsdFile } from '../src/writer/psd.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('psd writer', () => {
  it('round-trips the hello-frame fixture through write + read', async () => {
    const input = loadInput(join(here, 'fixtures', 'hello-frame'));
    const tree = buildIR(input.document);
    const psd = await buildPsd({ tree, imagesDir: input.imagesDir });
    expect(psd.width).toBe(400);
    expect(psd.height).toBe(300);
    // Root frame's white fill becomes a synthetic "Hello · bg" layer so the
    // page background isn't lost when the root flattens into the PSD canvas.
    expect(psd.children).toHaveLength(3);
    expect(psd.children?.[0]?.name).toBe('Hello · bg');
    expect(psd.children?.[1]?.name).toBe('Box');
    expect(psd.children?.[2]?.name).toBe('Outline');

    const out = join(tmpdir(), `fig2psd-test-${Date.now()}.psd`);
    const bytes = writePsdFile(psd, out);
    expect(bytes).toBeGreaterThan(0);

    const buf = readFileSync(out);
    const roundtrip = readPsd(buf);
    expect(roundtrip.width).toBe(400);
    expect(roundtrip.height).toBe(300);
    expect(roundtrip.children).toHaveLength(3);
    expect(roundtrip.children?.[1]?.name).toBe('Box');

    unlinkSync(out);
  });

  it('switches to PSB format when the layer count crosses the threshold', async () => {
    // Build a synthetic PSD with >2000 leaf layers. writePsdFile should
    // emit a file starting with magic "8BPS" version 2 (PSB) so Photoshop
    // accepts the layer count; below that threshold it stays version 1.
    function makeLayers(n: number): Layer[] {
      const out: Layer[] = [];
      for (let i = 0; i < n; i++) {
        out.push({ name: `L${i}`, left: 0, top: 0, right: 1, bottom: 1 });
      }
      return out;
    }
    const small: Psd = { width: 100, height: 100, children: makeLayers(10) };
    const large: Psd = { width: 100, height: 100, children: makeLayers(2500) };
    const smallOut = join(tmpdir(), `fig2psd-small-${Date.now()}.psd`);
    const largeOut = join(tmpdir(), `fig2psd-large-${Date.now()}.psd`);
    writePsdFile(small, smallOut);
    writePsdFile(large, largeOut);
    const smallBuf = readFileSync(smallOut);
    const largeBuf = readFileSync(largeOut);
    expect(smallBuf.subarray(0, 4).toString('ascii')).toBe('8BPS');
    expect(largeBuf.subarray(0, 4).toString('ascii')).toBe('8BPS');
    // Version byte at offset 5: 1 = PSD, 2 = PSB.
    expect(smallBuf[5]).toBe(1);
    expect(largeBuf[5]).toBe(2);
    unlinkSync(smallOut);
    unlinkSync(largeOut);
  });
});

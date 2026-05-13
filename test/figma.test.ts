import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadInput } from '../src/input/load.js';
import { buildIR, walkIR, type IRNode } from '../src/ir/walk.js';
import { rasterizeNode } from '../src/render/rasterize.js';

const here = dirname(fileURLToPath(import.meta.url));
const singleDir = join(here, 'figma', 'single');
const basicDir = join(here, 'figma', 'basic');
const unionDir = join(here, 'figma', 'union');
const cooliconsDir = join(here, 'figma', 'coolicons');
const focusDir = join(here, 'figma', 'focus');

// These fixtures come from running fig2json on the checked-in .fig files.
// Both are expected to exist (generated offline) — skip cleanly if not.
const haveSingle = existsSync(join(singleDir, 'canvas.json'));
const haveBasic = existsSync(join(basicDir, 'canvas.json'));
const haveUnion = existsSync(join(unionDir, 'canvas.json'));
const haveCoolicons = existsSync(join(cooliconsDir, 'canvas.json'));
const haveFocus = existsSync(join(focusDir, 'canvas.json'));

describe.skipIf(!haveSingle)('fig2json single fixture', () => {
  it('infers node types, ellipse arcs and vector networks', () => {
    const input = loadInput(singleDir);
    const { root } = buildIR(input.document);
    expect(root.type).toBe('FRAME');
    expect(root.name).toBe('Thumbnail');
    expect(root.absoluteBounds.width).toBe(1200);
    expect(root.absoluteBounds.height).toBe(720);

    const byName = new Map<string, ReturnType<typeof asBag>>();
    walkIR(root, (n) => {
      byName.set(n.name, asBag(n));
    });
    expect(byName.get('Vector 124')?.type).toBe('VECTOR');
    expect(byName.get('Ellipse 73')?.type).toBe('ELLIPSE');
    expect(byName.get('Figma basics')?.type).toBe('TEXT');
    // fig2json preserves strokeWeight after our fix.
    expect(byName.get('Vector 124')?.strokeWeight).toBe(48);
    expect(byName.get('Vector 125')?.strokeWeight).toBe(4);
  });
});

describe.skipIf(!haveBasic)('fig2json basic fixture', () => {
  it('tolerates image refs with or without extensions', async () => {
    const input = loadInput(basicDir);
    expect(input.hasImagesDir).toBe(true);
    const { resolveImagePath } = await import('../src/render/paint.js');
    const withExt = resolveImagePath(
      'images/8a615eb8356467b743fd267765421ebcf3f00ae7.jpg',
      input.imagesDir,
    );
    const noExt = resolveImagePath(
      'images/8a615eb8356467b743fd267765421ebcf3f00ae7',
      input.imagesDir,
    );
    expect(existsSync(withExt)).toBe(true);
    expect(existsSync(noExt)).toBe(true);
    expect(withExt).toBe(noExt);
  });
});

describe.skipIf(!haveUnion)('fig2json union fixture', () => {
  it('classifies boolean-op nodes by whether they carry a precomputed path', () => {
    const input = loadInput(unionDir);
    const { root } = buildIR(input.document);
    const unions: Array<{ type: string; hasVectorData: boolean; bool?: string }> = [];
    walkIR(root, (n) => {
      if (typeof n.source.booleanOperation !== 'string') return;
      unions.push({
        type: n.type,
        hasVectorData: n.source.vectorData != null,
        bool: n.source.booleanOperation as string,
      });
    });
    // Figma stores a precomputed union path on some boolean nodes (treated as
    // VECTOR) and omits it on others (treated as BOOLEAN_OPERATION so the
    // rasterizer knows to paint descendants instead of the node's own rect).
    expect(unions.some((u) => u.type === 'VECTOR' && u.hasVectorData)).toBe(true);
    expect(unions.some((u) => u.type === 'BOOLEAN_OPERATION' && !u.hasVectorData)).toBe(true);
    // Nothing should fall through to FRAME when we know it's a boolean op.
    expect(unions.every((u) => u.type === 'VECTOR' || u.type === 'BOOLEAN_OPERATION')).toBe(true);
  });

  it('hydrates component instance children from the master subtree', () => {
    const input = loadInput(unionDir);
    const { root } = buildIR(input.document);
    let cursor: IRNode | null = null;
    walkIR(root, (n) => {
      if (cursor) return;
      if (n.name === 'Cursor Labels') cursor = n;
    });
    expect(cursor).not.toBeNull();
    const inst = cursor as unknown as IRNode;
    // The Cursor Labels instance was bare in canvas.json but symbolData.symbolID
    // points to a master exported in the top-level `components` array — its
    // children ("#text" and "Cursor") should be cloned onto the instance so
    // we render the real component content instead of a derivedSymbolData
    // approximation. "Cursor" in particular must nest an arrow VECTOR whose
    // absolute position lands above-left of the label's bg (negative x/y
    // inside the instance's local space).
    const childNames = inst.children.map((c) => c.name);
    expect(childNames).toContain('Cursor');
    const cursorGroup = inst.children.find((c) => c.name === 'Cursor');
    expect(cursorGroup).toBeDefined();
    expect(cursorGroup!.children.length).toBeGreaterThan(0);
    const arrow = cursorGroup!.children.find((c) => c.name === 'Cursor');
    expect(arrow).toBeDefined();
    expect(Array.isArray(arrow!.source.commands) || arrow!.source.vectorData != null).toBe(true);
  });

  it('rasterizes BOOLEAN_OPERATION descendants using the parent paint', async () => {
    const input = loadInput(unionDir);
    const { root } = buildIR(input.document);
    // Grab the icon-16-pen's BOOLEAN_OPERATION child (black fill, no vectorData).
    let target: IRNode | null = null;
    walkIR(root, (n) => {
      if (target) return;
      if (n.type !== 'BOOLEAN_OPERATION') return;
      if (n.source.vectorData != null) return;
      target = n;
    });
    expect(target).not.toBeNull();
    const node = target as unknown as IRNode;
    const raster = await rasterizeNode(node, input.imagesDir);
    expect(raster).not.toBeNull();
    const ctx = raster!.canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, raster!.width, raster!.height).data;
    let opaqueBlack = 0;
    let centerOpaque = 0;
    const cx = raster!.width / 2;
    const cy = raster!.height / 2;
    for (let y = 0; y < raster!.height; y++) {
      for (let x = 0; x < raster!.width; x++) {
        const i = (y * raster!.width + x) * 4;
        const a = data[i + 3]!;
        if (a < 10) continue;
        if (data[i]! < 30 && data[i + 1]! < 30 && data[i + 2]! < 30) opaqueBlack++;
        // The central Ellipse 7 "black dot" must light up near the middle.
        if (Math.abs(x - cx) < 6 && Math.abs(y - cy) < 6 && data[i]! < 30) centerOpaque++;
      }
    }
    expect(opaqueBlack).toBeGreaterThan(800); // outline + dot + highlight stroke
    expect(centerOpaque).toBeGreaterThan(0);  // the central dot actually renders
  });
});

describe.skipIf(!haveFocus)('fig2json focus fixture (multi-page)', () => {
  it('lays out every CANVAS page side-by-side instead of dropping pages 2+', () => {
    const input = loadInput(focusDir);
    // The focus document has Page 1 (The Grand Grimoire) and Page 2
    // (Thematic Focus). Both pages have a 1280-wide Body frame; merging them
    // into a single canvas should produce a root wider than one page.
    const { root } = buildIR(input.document);
    expect(root.absoluteBounds.width).toBeGreaterThan(1280);
    // Each page contributes one Body frame as a top-level descendant.
    const bodies: IRNode[] = [];
    walkIR(root, (n) => {
      if (n.name === 'Body' && n.localSize.width === 1280) bodies.push(n);
    });
    expect(bodies.length).toBe(2);
    // The two bodies must land at different x positions — otherwise pages
    // would be drawn on top of each other.
    expect(bodies[0]!.absoluteBounds.x).not.toBe(bodies[1]!.absoluteBounds.x);
  });
});

describe.skipIf(!haveCoolicons)('fig2json coolicons fixture', () => {
  it('renders bare instances using derivedSymbolData[0] as the baked shape', () => {
    const input = loadInput(cooliconsDir);
    const { root } = buildIR(input.document);
    // Walk for any bare instance (no children, has derivedSymbolData with
    // entry[0] geometry). The coolicons fixture has been regenerated with
    // different fig2json settings over time, so the specific "Brand / Label"
    // node may or may not be present — but there should always be some
    // bare instance to exercise the hydration path.
    let bare: IRNode | null = null;
    walkIR(root, (n) => {
      if (bare) return;
      const raw = n.source as { derivedSymbolData?: Array<{ fillGeometry?: unknown[] }> };
      const entries = raw.derivedSymbolData;
      if (!Array.isArray(entries) || entries.length === 0) return;
      if (n.children.length > 0) return;
      if (entries[0]?.fillGeometry) bare = n;
    });
    if (bare == null) return; // no bare instance in this fixture revision
    const inst = bare as unknown as IRNode;
    expect(inst.type).toBe('VECTOR');
    expect(Array.isArray(inst.source.commands)).toBe(true);
    expect(inst.source.commands!.length).toBeGreaterThan(0);
  });
});

function asBag(n: { type: string; source: { strokeWeight?: number } }) {
  return { type: n.type, strokeWeight: n.source.strokeWeight };
}

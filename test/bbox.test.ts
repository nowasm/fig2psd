import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadInput } from '../src/input/load.js';
import { buildIR, walkIR } from '../src/ir/walk.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('IR walk + bbox', () => {
  it('composes absolute bounds for nested nodes', () => {
    const input = loadInput(join(here, 'fixtures', 'hello-frame'));
    const { root, nodeCount } = buildIR(input.document);
    expect(root.type).toBe('FRAME');
    expect(root.absoluteBounds).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    expect(nodeCount).toBe(3);

    const box = root.children[0]!;
    expect(box.name).toBe('Box');
    expect(box.absoluteBounds).toEqual({ x: 50, y: 60, width: 100, height: 80 });

    const outline = root.children[1]!;
    expect(outline.absoluteBounds).toEqual({ x: 200, y: 80, width: 120, height: 60 });
  });

  it('applies defaults (opacity 1, blendMode NORMAL) on nodes missing them', () => {
    const input = loadInput(join(here, 'fixtures', 'hello-frame'));
    const { root } = buildIR(input.document);
    const seen: string[] = [];
    walkIR(root, (n) => seen.push(`${n.name}:${n.defaults.opacity}:${n.defaults.blendMode}`));
    expect(seen[0]).toBe('Hello:1:NORMAL');
    expect(seen[1]).toBe('Box:1:NORMAL');
  });
});

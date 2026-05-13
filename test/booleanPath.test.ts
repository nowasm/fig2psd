import { describe, it, expect } from 'vitest';
import type { FigmaNode } from '../src/input/types.js';
import { buildIR } from '../src/ir/walk.js';
import { computeBooleanPath, multiPolygonBBox } from '../src/render/booleanPath.js';

function rect(name: string, x: number, y: number, w: number, h: number, fillColor = '#000000'): FigmaNode {
  return {
    type: 'RECTANGLE',
    name,
    size: { x: w, y: h },
    transform: { x, y },
    fillPaints: [{ type: 'SOLID', color: fillColor }],
  };
}

function ellipse(name: string, x: number, y: number, d: number, fillColor = '#000000'): FigmaNode {
  return {
    type: 'ELLIPSE',
    name,
    size: { x: d, y: d },
    transform: { x, y },
    arcData: { startingAngle: 0, endingAngle: Math.PI * 2, innerRadius: 0 },
    fillPaints: [{ type: 'SOLID', color: fillColor }],
  };
}

function area(mp: ReturnType<typeof computeBooleanPath>): number {
  // Shoelace sum across all outer rings; holes subtract. Rough but plenty
  // enough to distinguish UNION vs SUBTRACT vs INTERSECT on simple shapes.
  let total = 0;
  for (const poly of mp) {
    for (let r = 0; r < poly.length; r++) {
      const ring = poly[r]!;
      let a = 0;
      for (let i = 0; i < ring.length; i++) {
        const [x1, y1] = ring[i]!;
        const [x2, y2] = ring[(i + 1) % ring.length]!;
        a += x1 * y2 - x2 * y1;
      }
      // First ring is outer (positive), rest are holes (negative).
      total += (r === 0 ? 1 : -1) * Math.abs(a) / 2;
    }
  }
  return total;
}

function makeBoolNode(op: string, children: FigmaNode[]): FigmaNode {
  return {
    type: 'BOOLEAN_OPERATION',
    name: `Op ${op}`,
    booleanOperation: op,
    size: { x: 100, y: 100 },
    transform: { x: 0, y: 0 },
    fillPaints: [{ type: 'SOLID', color: '#ff0000' }],
    children,
  };
}

describe('computeBooleanPath', () => {
  const a = rect('A', 0, 0, 60, 60);
  const b = rect('B', 40, 40, 60, 60);

  it('UNION combines overlapping rects into 6400 − 400 = 6800 px²', () => {
    const node = makeBoolNode('UNION', [a, b]);
    const root = buildIR({ type: 'FRAME', name: 'root', size: { x: 200, y: 200 }, children: [node] }).root;
    const bool = root.children[0]!;
    const mp = computeBooleanPath(bool);
    expect(area(mp)).toBeCloseTo(3600 + 3600 - 400, 0);
  });

  it('SUBTRACT removes B from A → 3600 − 400 = 3200 px²', () => {
    const node = makeBoolNode('SUBTRACT', [a, b]);
    const root = buildIR({ type: 'FRAME', name: 'root', size: { x: 200, y: 200 }, children: [node] }).root;
    const bool = root.children[0]!;
    const mp = computeBooleanPath(bool);
    expect(area(mp)).toBeCloseTo(3600 - 400, 0);
  });

  it('INTERSECT keeps only the overlap = 400 px²', () => {
    const node = makeBoolNode('INTERSECT', [a, b]);
    const root = buildIR({ type: 'FRAME', name: 'root', size: { x: 200, y: 200 }, children: [node] }).root;
    const bool = root.children[0]!;
    const mp = computeBooleanPath(bool);
    expect(area(mp)).toBeCloseTo(400, 0);
  });

  it('EXCLUDE keeps the symmetric difference = 6800 − 400 = 6800 px² (same as UNION minus overlap twice)', () => {
    const node = makeBoolNode('EXCLUDE', [a, b]);
    const root = buildIR({ type: 'FRAME', name: 'root', size: { x: 200, y: 200 }, children: [node] }).root;
    const bool = root.children[0]!;
    const mp = computeBooleanPath(bool);
    // XOR = A + B − 2·(A∩B) = 3600 + 3600 − 800 = 6400
    expect(area(mp)).toBeCloseTo(6400, 0);
  });

  it('SUBTRACT of concentric circles gives a ring (bbox equals outer circle)', () => {
    const outer = ellipse('outer', 0, 0, 100);
    const inner = ellipse('inner', 30, 30, 40);
    const node = makeBoolNode('SUBTRACT', [outer, inner]);
    const root = buildIR({ type: 'FRAME', name: 'root', size: { x: 200, y: 200 }, children: [node] }).root;
    const bool = root.children[0]!;
    const mp = computeBooleanPath(bool);
    const bbox = multiPolygonBBox(mp);
    expect(bbox.x).toBeCloseTo(0, 1);
    expect(bbox.y).toBeCloseTo(0, 1);
    expect(bbox.w).toBeCloseTo(100, 1);
    expect(bbox.h).toBeCloseTo(100, 1);
    // A 100-circle minus 40-circle ≈ π(50² − 20²) ≈ 6597 px²
    const expected = Math.PI * (50 * 50 - 20 * 20);
    expect(area(mp) / expected).toBeGreaterThan(0.97);
    expect(area(mp) / expected).toBeLessThan(1.03);
  });
});

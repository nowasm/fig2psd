import type {
  FigmaNode,
  PathCommand,
  VectorData,
  VectorNetwork,
  VectorSegment,
} from '../input/types.js';
import type { Bounds } from '../ir/bbox.js';

type PathLike = {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  closePath(): void;
  rect?(x: number, y: number, w: number, h: number): void;
  ellipse?(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    start: number,
    end: number,
  ): void;
};

function firstNum(...candidates: Array<number | undefined>): number {
  for (const c of candidates) if (typeof c === 'number' && c > 0) return c;
  return 0;
}

function clampRadius(r: number, w: number, h: number): number {
  return Math.max(0, Math.min(r, w / 2, h / 2));
}

function nextNum(commands: PathCommand[], i: number): number {
  const v = commands[i];
  if (typeof v !== 'number') {
    throw new Error(`Expected number in commands at index ${i}, got ${typeof v}: ${String(v)}`);
  }
  return v;
}

/**
 * Consume the flat commands array produced by fig2json
 * (parser.rs:89-228) and drive a canvas path.
 * Command letters: M (move), L (line), Q (quad), C (cubic), Z (close).
 */
export function applyCommandsToPath(path: PathLike, commands: PathCommand[]): void {
  let i = 0;
  while (i < commands.length) {
    const cmd = commands[i];
    if (typeof cmd !== 'string') {
      throw new Error(`Expected command letter at index ${i}, got ${typeof cmd}`);
    }
    switch (cmd) {
      case 'M':
        path.moveTo(nextNum(commands, i + 1), nextNum(commands, i + 2));
        i += 3;
        break;
      case 'L':
        path.lineTo(nextNum(commands, i + 1), nextNum(commands, i + 2));
        i += 3;
        break;
      case 'Q':
        path.quadraticCurveTo(
          nextNum(commands, i + 1),
          nextNum(commands, i + 2),
          nextNum(commands, i + 3),
          nextNum(commands, i + 4),
        );
        i += 5;
        break;
      case 'C':
        path.bezierCurveTo(
          nextNum(commands, i + 1),
          nextNum(commands, i + 2),
          nextNum(commands, i + 3),
          nextNum(commands, i + 4),
          nextNum(commands, i + 5),
          nextNum(commands, i + 6),
        );
        i += 7;
        break;
      case 'Z':
        path.closePath();
        i += 1;
        break;
      default:
        throw new Error(`Unknown path command "${cmd}" at index ${i}`);
    }
  }
}

/**
 * Walk a fig2json vectorNetwork and emit canvas path commands. Each segment
 * carries control-point deltas (`dx`/`dy`) from its start/end vertex; a zero
 * delta on both ends means straight line, otherwise cubic bezier.
 *
 * Segments within a loop are not guaranteed to be listed in traversal order,
 * so we stitch them by matching vertices (either direction).
 */
export function applyVectorNetworkToPath(
  path: PathLike,
  network: VectorNetwork,
  scaleX: number,
  scaleY: number,
): void {
  const vertices = network.vertices ?? [];
  const segments = network.segments ?? [];
  const regions = network.regions ?? [];
  if (vertices.length === 0 || segments.length === 0) return;

  const vx = (i: number): number => (vertices[i]?.x ?? 0) * scaleX;
  const vy = (i: number): number => (vertices[i]?.y ?? 0) * scaleY;

  const drawSeg = (seg: VectorSegment, reversed: boolean): void => {
    const s = reversed ? seg.end : seg.start;
    const e = reversed ? seg.start : seg.end;
    const sx = vx(s.vertex);
    const sy = vy(s.vertex);
    const ex = vx(e.vertex);
    const ey = vy(e.vertex);
    const sdx = (s.dx ?? 0) * scaleX;
    const sdy = (s.dy ?? 0) * scaleY;
    const edx = (e.dx ?? 0) * scaleX;
    const edy = (e.dy ?? 0) * scaleY;
    const straight = sdx === 0 && sdy === 0 && edx === 0 && edy === 0;
    if (straight) path.lineTo(ex, ey);
    else path.bezierCurveTo(sx + sdx, sy + sdy, ex + edx, ey + edy, ex, ey);
  };

  const emitLoop = (segIndices: number[]): void => {
    if (segIndices.length === 0) return;
    const first = segments[segIndices[0]!];
    if (!first) return;
    // Pick direction for the first segment: if its end matches the next seg
    // start/end, forward is correct; otherwise reverse.
    const firstReversed = (() => {
      if (segIndices.length < 2) return false;
      const next = segments[segIndices[1]!];
      if (!next) return false;
      if (first.end.vertex === next.start.vertex) return false;
      if (first.end.vertex === next.end.vertex) return false;
      return true;
    })();
    const startSeg = firstReversed ? first.end : first.start;
    path.moveTo(vx(startSeg.vertex), vy(startSeg.vertex));
    let cursorVertex = (firstReversed ? first.start : first.end).vertex;
    drawSeg(first, firstReversed);
    for (let i = 1; i < segIndices.length; i++) {
      const seg = segments[segIndices[i]!];
      if (!seg) continue;
      const reversed = seg.end.vertex === cursorVertex;
      if (!reversed && seg.start.vertex !== cursorVertex) {
        // Disconnected — restart.
        const s = seg.start;
        path.moveTo(vx(s.vertex), vy(s.vertex));
      }
      drawSeg(seg, reversed);
      cursorVertex = (reversed ? seg.start : seg.end).vertex;
    }
    path.closePath();
  };

  if (regions.length > 0) {
    for (const region of regions) {
      for (const loop of region.loops ?? []) {
        emitLoop(loop.segments ?? []);
      }
    }
  } else {
    // Open stroke-only network. Segments aren't guaranteed to be listed in
    // traversal order (fig2json sometimes emits v0→v1 last), so stitch them
    // into one or more chains by vertex adjacency. Without this, gaps between
    // stored segments draw phantom lines that shouldn't be there.
    emitOpenChains(segments, path, drawSeg, vx, vy);
  }
}

type DrawSegFn = (seg: VectorSegment, reversed: boolean) => void;

function emitOpenChains(
  segments: VectorSegment[],
  path: PathLike,
  drawSeg: DrawSegFn,
  vx: (i: number) => number,
  vy: (i: number) => number,
): void {
  const remaining = new Set<number>();
  for (let i = 0; i < segments.length; i++) remaining.add(i);
  // Index vertex → segment indices touching it, so we can pick endpoints
  // (vertices belonging to exactly one segment) as chain starts.
  const byVertex = new Map<number, number[]>();
  const push = (v: number, i: number) => {
    const arr = byVertex.get(v) ?? [];
    arr.push(i);
    byVertex.set(v, arr);
  };
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    push(s.start.vertex, i);
    push(s.end.vertex, i);
  }

  const endpointVerts: number[] = [];
  for (const [v, segs] of byVertex) if (segs.length === 1) endpointVerts.push(v);

  while (remaining.size > 0) {
    let startVertex: number | undefined;
    let startSegIdx: number | undefined;
    // Prefer a true endpoint so the resulting chain flows start-to-end.
    for (const v of endpointVerts) {
      const touching = (byVertex.get(v) ?? []).filter((i) => remaining.has(i));
      if (touching.length > 0) {
        startVertex = v;
        startSegIdx = touching[0]!;
        break;
      }
    }
    if (startSegIdx === undefined) {
      // Closed cycle: just pick any remaining segment.
      startSegIdx = remaining.values().next().value as number;
      startVertex = segments[startSegIdx]!.start.vertex;
    }
    let cursor = startVertex!;
    path.moveTo(vx(cursor), vy(cursor));
    let segIdx: number | undefined = startSegIdx;
    while (segIdx !== undefined && remaining.has(segIdx)) {
      const seg = segments[segIdx]!;
      const reversed = seg.end.vertex === cursor;
      const nextVertex = reversed ? seg.start.vertex : seg.end.vertex;
      drawSeg(seg, reversed);
      remaining.delete(segIdx);
      cursor = nextVertex;
      const candidates = (byVertex.get(cursor) ?? []).filter((i) => remaining.has(i));
      segIdx = candidates[0];
    }
  }
}

/**
 * Build a path covering the node's local bounds (width x height at 0,0).
 * Handles RECTANGLE (optionally rounded), ELLIPSE, and VECTOR-with-commands.
 * For anything else, falls back to the enclosing rectangle.
 */
export function buildShapePath(
  path: PathLike,
  node: FigmaNode,
  localBounds: Bounds,
): void {
  const { width, height } = localBounds;
  if (Array.isArray(node.commands) && node.commands.length > 0) {
    applyCommandsToPath(path, node.commands);
    return;
  }

  const vd: VectorData | undefined = node.vectorData;
  if (vd?.vectorNetwork) {
    const nx = vd.normalizedSize?.x ?? width;
    const ny = vd.normalizedSize?.y ?? height;
    const sx = nx > 0 ? width / nx : 1;
    const sy = ny > 0 ? height / ny : 1;
    applyVectorNetworkToPath(path, vd.vectorNetwork, sx, sy);
    return;
  }

  const type = String(node.type);
  if (type === 'ELLIPSE' && path.ellipse) {
    const rx = width / 2;
    const ry = height / 2;
    path.ellipse(rx, ry, rx, ry, 0, 0, Math.PI * 2);
    return;
  }

  // Figma per-corner radii win over the uniform cornerRadius when set.
  // fig2json names them `rectangleXxxCornerRadius`; some schemas shorten to
  // `topLeftRadius` etc., so accept both spellings.
  const base = Math.max(0, node.cornerRadius ?? 0);
  const tl = clampRadius(
    firstNum(node.rectangleTopLeftCornerRadius, node.topLeftRadius, base),
    width,
    height,
  );
  const tr = clampRadius(
    firstNum(node.rectangleTopRightCornerRadius, node.topRightRadius, base),
    width,
    height,
  );
  const br = clampRadius(
    firstNum(node.rectangleBottomRightCornerRadius, node.bottomRightRadius, base),
    width,
    height,
  );
  const bl = clampRadius(
    firstNum(node.rectangleBottomLeftCornerRadius, node.bottomLeftRadius, base),
    width,
    height,
  );
  if (tl > 0 || tr > 0 || br > 0 || bl > 0) {
    path.moveTo(tl, 0);
    path.lineTo(width - tr, 0);
    if (tr > 0) path.quadraticCurveTo(width, 0, width, tr);
    path.lineTo(width, height - br);
    if (br > 0) path.quadraticCurveTo(width, height, width - br, height);
    path.lineTo(bl, height);
    if (bl > 0) path.quadraticCurveTo(0, height, 0, height - bl);
    path.lineTo(0, tl);
    if (tl > 0) path.quadraticCurveTo(0, 0, tl, 0);
    path.closePath();
    return;
  }

  if (path.rect) {
    path.rect(0, 0, width, height);
    return;
  }
  path.moveTo(0, 0);
  path.lineTo(width, 0);
  path.lineTo(width, height);
  path.lineTo(0, height);
  path.closePath();
}

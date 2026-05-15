import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  CanvasJson,
  Effect,
  FigmaNode,
  Paint,
  PathCommand,
  StyleEntry,
  Transform,
} from './types.js';

/**
 * A COMPONENT master subtree as emitted by `build_tree_with_components` in
 * fig2json. Keyed by `componentKey` ("sessionID:localID"). Instances look
 * themselves up here when they have no real `children` in the document tree.
 */
interface ComponentMaster extends FigmaNode {
  componentKey?: string;
}

/**
 * A single entry in a component instance's `derivedSymbolData` array. Figma
 * bakes the expanded child shape (commands, transform, style) here instead
 * of populating a real `children` array. See hydrateDerivedSymbolData below.
 */
interface DerivedSymbolEntry {
  size?: { x: number; y: number };
  transform?: FigmaNode['transform'];
  fillGeometry?: Array<{ commands?: PathCommand[] }>;
  strokeGeometry?: Array<{ commands?: PathCommand[] }>;
  effects?: Effect[];
  fontSize?: number;
  strokeWeight?: number;
  fillPaints?: Paint[];
  strokePaints?: Paint[];
  guidPath?: { guids?: Array<{ localID?: number; sessionID?: number }> };
}

function guidKey(g: { localID?: number; sessionID?: number } | undefined): string {
  if (!g) return '';
  return `${g.localID ?? 0}:${g.sessionID ?? 0}`;
}

function guidPathKey(guids: Array<{ localID?: number; sessionID?: number }> | undefined): string {
  return (guids ?? []).map(guidKey).join('/');
}

/**
 * fig2json does not emit `type` fields on nodes or paints.
 * Infer them from structural cues so downstream code works unchanged.
 */
function inferPaintType(paint: Paint): void {
  if (paint.type) return;
  if (paint.image) paint.type = 'IMAGE';
  else if (paint.stops) paint.type = 'GRADIENT_LINEAR';
  else if (paint.color) paint.type = 'SOLID';
  else paint.type = 'SOLID';
}

/**
 * fig2json now preserves the effect `type` enum (alongside paint types) — so
 * almost always this just normalises the value and returns. The fallback
 * inference is here for older fixtures regenerated before that fig2json
 * change. Note that the binary schema is shared across all effect kinds, so
 * a `FOREGROUND_BLUR` (Figma's "Layer blur") still carries default `offset`
 * and `color` values that would mis-classify as DROP_SHADOW under purely
 * structural inference — the preserved type is the only reliable signal.
 */
function inferEffectType(effect: Effect): void {
  // Figma's binary uses `FOREGROUND_BLUR`; the plugin API and our internal
  // code use `LAYER_BLUR`. Treat them as the same thing.
  if (effect.type === 'FOREGROUND_BLUR') effect.type = 'LAYER_BLUR';
  if (effect.type) return;
  const hasOffset = effect.offset != null;
  const hasColor = typeof effect.color === 'string';
  if (hasOffset && hasColor) effect.type = 'DROP_SHADOW';
  else if (hasColor) effect.type = 'INNER_SHADOW';
  else effect.type = 'LAYER_BLUR';
}

function inferNodeType(node: FigmaNode, depth: number): void {
  if (node.type) {
    // Already has type — just recurse into children/paints.
  } else if (depth === 0 && node.name === 'Document') {
    node.type = 'DOCUMENT';
  } else if (depth === 1 && node.backgroundColor != null) {
    node.type = 'CANVAS';
  } else if (node.textData || node.fontSize != null) {
    node.type = 'TEXT';
  } else if (node.arcData != null) {
    node.type = 'ELLIPSE';
  } else if (node.vectorData != null || (Array.isArray(node.commands) && node.commands.length > 0)) {
    // vectorData wins even when booleanOperation is also set: Figma precomputes
    // the union/intersect/etc. path into vectorData, which is cheaper and more
    // accurate than re-doing the boolean op from children.
    node.type = 'VECTOR';
  } else if (typeof node.booleanOperation === 'string') {
    // Boolean-op node with no precomputed vectorData — we have to render it
    // from descendants. See rasterize.ts for the UNION fallback.
    node.type = 'BOOLEAN_OPERATION';
  } else if (node.children && node.children.length > 0) {
    node.type = 'FRAME';
  } else if (typeof node.name === 'string' && /^Ellipse(\s|\b|$)/i.test(node.name)) {
    // Last-resort name fallback: fig2json strips `type` from every node, and
    // Figma sometimes omits `arcData` on ellipses nested inside boolean ops
    // (the .fig binary carries the shape as geometry instead). Without this,
    // those nodes render as squares. Figma's default naming is "Ellipse N",
    // so users who renamed their ellipse will still fall through to RECTANGLE.
    node.type = 'ELLIPSE';
  } else {
    node.type = 'RECTANGLE';
  }

  for (const p of node.fillPaints ?? []) inferPaintType(p);
  for (const p of node.strokePaints ?? []) inferPaintType(p);
  for (const e of node.effects ?? []) inferEffectType(e);
  for (const child of node.children ?? []) inferNodeType(child, depth + 1);
}

function commandsAABB(cmds: PathCommand[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let any = false;
  let i = 0;
  while (i < cmds.length) {
    const c = cmds[i];
    let pairs = 0;
    if (c === 'M' || c === 'L') pairs = 1;
    else if (c === 'Q') pairs = 2;
    else if (c === 'C') pairs = 3;
    else if (c === 'Z') {
      i += 1;
      continue;
    } else {
      i += 1;
      continue;
    }
    for (let k = 0; k < pairs; k++) {
      const x = cmds[i + 1 + k * 2];
      const y = cmds[i + 2 + k * 2];
      if (typeof x === 'number' && typeof y === 'number') {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        any = true;
      }
    }
    i += 1 + pairs * 2;
  }
  if (!any) return null;
  return { minX, minY, maxX, maxY };
}

function shiftCommands(cmds: PathCommand[], dx: number, dy: number): PathCommand[] {
  const out: PathCommand[] = [];
  let i = 0;
  while (i < cmds.length) {
    const c = cmds[i];
    if (c === undefined) {
      i += 1;
      continue;
    }
    let pairs = 0;
    if (c === 'M' || c === 'L') pairs = 1;
    else if (c === 'Q') pairs = 2;
    else if (c === 'C') pairs = 3;
    else if (c === 'Z') {
      out.push(c);
      i += 1;
      continue;
    } else {
      out.push(c);
      i += 1;
      continue;
    }
    out.push(c);
    for (let k = 0; k < pairs; k++) {
      const x = cmds[i + 1 + k * 2];
      const y = cmds[i + 2 + k * 2];
      out.push(typeof x === 'number' ? x + dx : (x ?? 0));
      out.push(typeof y === 'number' ? y + dy : (y ?? 0));
    }
    i += 1 + pairs * 2;
  }
  return out;
}

function entryToFigmaNode(e: DerivedSymbolEntry, parent: FigmaNode, index: number): FigmaNode {
  const fillGeom = e.fillGeometry?.[0]?.commands;
  const strokeGeom = e.strokeGeometry?.[0]?.commands;
  const commands =
    Array.isArray(fillGeom) && fillGeom.length > 0
      ? fillGeom
      : Array.isArray(strokeGeom) && strokeGeom.length > 0
      ? strokeGeom
      : undefined;

  // derivedSymbolData entries often omit `size` and `transform` — the path
  // commands carry absolute coordinates in the instance's local space (e.g.
  // an icon at (512, 64) inside a 1024×1024 sprite sheet). Derive both from
  // the path's AABB so each synthesized child gets its own bbox and pixel
  // offset, otherwise they all render at (0,0) stacked on each other.
  let size = e.size;
  let transform = e.transform;
  let localCommands = commands;
  if (commands && !size && !transform) {
    const bb = commandsAABB(commands);
    if (bb && isFinite(bb.minX) && isFinite(bb.minY)) {
      transform = { x: bb.minX, y: bb.minY };
      size = { x: Math.max(1, bb.maxX - bb.minX), y: Math.max(1, bb.maxY - bb.minY) };
      localCommands = shiftCommands(commands, -bb.minX, -bb.minY);
    }
  }

  const node: FigmaNode = {
    type: localCommands ? 'VECTOR' : 'FRAME',
    name: `${parent.name ?? 'Instance'} · part ${index}`,
    size,
    transform,
    effects: e.effects,
  };
  if (localCommands) {
    node.commands = localCommands;
    // Only geometry-bearing entries inherit the instance's paint — structural
    // FRAME containers would otherwise emit a phantom background rectangle
    // at the group's bounds (cursor group inheriting the label's red fill).
    node.fillPaints = e.fillPaints ?? parent.fillPaints;
    node.strokePaints = e.strokePaints ?? parent.strokePaints;
    node.strokeWeight = e.strokeWeight ?? parent.strokeWeight;
  } else {
    if (e.fillPaints) node.fillPaints = e.fillPaints;
    if (e.strokePaints) node.strokePaints = e.strokePaints;
    if (e.strokeWeight != null) node.strokeWeight = e.strokeWeight;
  }
  return node;
}

/**
 * Component instances in Figma don't serialize their expanded children —
 * the baked geometry lives in `derivedSymbolData[i].fillGeometry`. Index 0
 * describes the instance itself; 1..N describe nodes from the component tree
 * as a FLAT list whose hierarchy is recoverable from `guidPath.guids` (each
 * entry's guid chain prefixes its ancestors' chains).
 *
 * Example — cursor icon inside a label:
 *   entry[0] guids=[1337]            → instance itself (skip)
 *   entry[1] guids=[1338]            → text, top-level child
 *   entry[2] guids=[1339]            → cursor group (no geometry, FRAME)
 *   entry[3] guids=[1339, 13872]     → cursor arrow, child of entry[2]
 *
 * Without rebuilding the tree, entry[3] would render at its raw transform
 * (3, 3.75) inside the instance, missing the group's (-33.75, -46.25) shift
 * that moves the cursor up and to the left of the label. Paints fall back
 * to the instance's fill/stroke unless the entry overrides them.
 */
/**
 * Cap on how many `derivedSymbolData` entries we'll materialize into real
 * FigmaNodes per instance. Dense icon-pack instances (e.g. coolicons) can
 * carry 6000+ entries whose geometry lives in per-node local coordinate
 * spaces with no surviving parent-cell transform, so hydrating them just
 * produces thousands of degenerate layers stacked at the origin and pushes
 * the PSD past Photoshop's validity tolerances. Above the cap we skip
 * hydration entirely and let the instance render as an empty frame.
 */
const DERIVED_SYMBOL_DATA_MAX = 500;

interface SymbolOverride {
  fillPaints?: Paint[];
  strokePaints?: Paint[];
  strokeWeight?: number;
  size?: { x: number; y: number };
  /** When the override changes the fill via a Figma shared style instead
   *  of an inlined paint, fig2json rewrites the reference to a string
   *  key like `"39:28"` that resolves against the top-level `styles` map. */
  styleIdForFill?: string;
  styleIdForStrokeFill?: string;
  /** Path through the master tree to the descendant this override applies
   *  to. Each entry is a `{localID, sessionID}` pair; the last is the
   *  target node. fig2json preserves this inside `symbolOverrides`. */
  guidPath?: { guids?: Array<{ localID?: number; sessionID?: number }> };
}

/** Pick the first override entry that has a paint property set. `symbolData.
 *  symbolOverrides` is ordered by the component's internal node list, but
 *  bare-instance render only needs the outermost filled shape's override —
 *  the first entry with paint usually is it. */
function firstPaintOverride(node: FigmaNode): SymbolOverride | undefined {
  const overrides = (node as { symbolData?: { symbolOverrides?: SymbolOverride[] } })
    .symbolData?.symbolOverrides;
  if (!Array.isArray(overrides)) return undefined;
  for (const o of overrides) {
    if (o && (o.fillPaints || o.strokePaints)) return o;
  }
  return undefined;
}

function hydrateDerivedSymbolData(node: FigmaNode): void {
  const entries = (node as { derivedSymbolData?: DerivedSymbolEntry[] }).derivedSymbolData;
  if (!Array.isArray(entries) || entries.length === 0) return;
  if (Array.isArray(node.children) && node.children.length > 0) return;

  // Bare instance: Figma stores the full baked component on entry[0]. Both
  // fillGeometry and strokeGeometry can be arrays of multiple sub-paths (one
  // per styleID — e.g. a "PRO" badge splits into the pill body plus each
  // letter as separate entries). Concatenate every entry's commands so we
  // render the whole baked silhouette, not just the first sub-path.
  //
  // Cursor-style instances put entry[0] as a size-only self-marker and rely
  // on entries[1..] for the real children — those fall through to the
  // guid-path hydration below.
  const entry0 = entries[0];
  const concatCommands = (list: Array<{ commands?: PathCommand[] }> | undefined): PathCommand[] => {
    if (!Array.isArray(list)) return [];
    const out: PathCommand[] = [];
    for (const g of list) {
      if (Array.isArray(g?.commands) && g.commands.length > 0) out.push(...g.commands);
    }
    return out;
  };
  const entry0Fill = concatCommands(entry0?.fillGeometry);
  const entry0Stroke = concatCommands(entry0?.strokeGeometry);
  const entry0Geom = entry0Fill.length > 0 ? entry0Fill : entry0Stroke.length > 0 ? entry0Stroke : undefined;
  if (entry0Geom) {
    node.commands = entry0Geom;
    const override = firstPaintOverride(node);
    if (override?.fillPaints && !node.fillPaints) node.fillPaints = override.fillPaints;
    if (override?.strokePaints && !node.strokePaints) node.strokePaints = override.strokePaints;
    if (override?.strokeWeight != null && node.strokeWeight == null) {
      node.strokeWeight = override.strokeWeight;
    }
    return;
  }

  if (entries.length <= 1) return;
  if (entries.length > DERIVED_SYMBOL_DATA_MAX) {
    if (process.env.FIG_TRACE) {
      console.error(`[hydrate] skipping ${node.name}: ${entries.length} derivedSymbolData entries exceeds cap ${DERIVED_SYMBOL_DATA_MAX}`);
    }
    return;
  }

  // Map entry index → synthesized node so parents can adopt their children.
  const synthesized = new Map<number, FigmaNode>();
  // Lookup: full guid-path key → index of the entry that owns that path.
  const pathToIndex = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    pathToIndex.set(guidPathKey(e.guidPath?.guids), i);
  }

  const selfKey = guidPathKey(entries[0]?.guidPath?.guids);

  for (let i = 1; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    synthesized.set(i, entryToFigmaNode(e, node, i));
  }

  // Attach each synthesized node to its parent (by guid prefix) or to the
  // instance itself when the prefix is empty or matches entry[0].
  const topLevel: FigmaNode[] = [];
  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i];
    const child = synthesized.get(i);
    if (!entry || !child) continue;
    const guids = entry.guidPath?.guids ?? [];
    const prefix = guids.slice(0, -1);
    const prefixKey = guidPathKey(prefix);
    const parentIdx = prefix.length === 0 || prefixKey === selfKey ? -1 : pathToIndex.get(prefixKey);
    if (parentIdx != null && parentIdx >= 0 && synthesized.has(parentIdx)) {
      const parentNode = synthesized.get(parentIdx)!;
      parentNode.children = [...(parentNode.children ?? []), child];
    } else {
      topLevel.push(child);
    }
  }

  // Drop geometry-less FRAME leaves: they were purely structural (e.g. a
  // component group whose sole purpose was positioning its children).
  // Structural nodes with children survive as positioning wrappers.
  const prune = (n: FigmaNode): FigmaNode | null => {
    const kids = (n.children ?? []).map(prune).filter((c): c is FigmaNode => c != null);
    if (kids.length > 0) {
      n.children = kids;
      return n;
    }
    // Leaf node — keep only if it has concrete geometry.
    return Array.isArray(n.commands) && n.commands.length > 0 ? n : null;
  };
  const kept = topLevel.map(prune).filter((c): c is FigmaNode => c != null);
  if (kept.length > 0) {
    node.children = kept;
  }
}

function hydrateInstancesRecursive(node: FigmaNode): void {
  hydrateDerivedSymbolData(node);
  for (const child of node.children ?? []) hydrateInstancesRecursive(child);
}

/**
 * fig2json's `components` field carries every COMPONENT master subtree.
 * Index them by the `componentKey` string ("sessionID:localID") that
 * fig2json stamps on each master root — matches the key format used by
 * `symbolIDKey` below.
 */
function buildComponentLookup(raw: unknown): Map<string, FigmaNode> {
  const lookup = new Map<string, FigmaNode>();
  if (typeof raw !== 'object' || raw === null) return lookup;
  const comps = (raw as { components?: ComponentMaster[] }).components;
  if (!Array.isArray(comps)) return lookup;
  for (const c of comps) {
    if (typeof c?.componentKey === 'string') lookup.set(c.componentKey, c);
  }
  return lookup;
}

function symbolIDKey(id: { localID?: number; sessionID?: number } | undefined): string | null {
  if (!id) return null;
  return `${id.sessionID ?? 0}:${id.localID ?? 0}`;
}

/**
 * Deep-clone a node subtree so each INSTANCE that hydrates from the same
 * master gets its own mutable copy (paint overrides and type inference later
 * modify nodes in place).
 */
function cloneNode<T>(n: T): T {
  return JSON.parse(JSON.stringify(n)) as T;
}

/**
 * If `node` is an INSTANCE with no real children but a resolvable
 * `symbolData.symbolID`, clone the master's children subtree onto it so
 * downstream inference/rasterisation sees the real component content
 * instead of falling back to the sparse `derivedSymbolData` approximation.
 * Runs top-down; nested instances inside the cloned subtree are handled
 * on the recursive descent.
 */
/**
 * Bake the instance/master size ratio into each top-level cloned child's
 * transform. Master children carry positions and sizes in master-space
 * coordinates (e.g. a 300×300 icon master), but the instance frame may be
 * any size (e.g. 66×66 in an "Illustrations" slot). Without this scale,
 * the cloned 300×300 rectangle overflows the 66×66 instance and lands in
 * the wrong place. Math: `S(s) * T(x,y) * R * S(scale) = T(s*x, s*y) *
 * S(s) * R * S(scale)` — uniform scale commutes with rotation, so we can
 * fold the outer scale into each child's transform.x/y and scaleX/scaleY
 * without adding a wrapper node.
 */
function applyInstanceScaleToClones(
  cloned: FigmaNode[],
  instanceSize: { x: number; y: number } | undefined,
  masterSize: { x: number; y: number } | undefined,
): void {
  const masterW = masterSize?.x ?? 0;
  const masterH = masterSize?.y ?? 0;
  const instW = instanceSize?.x ?? 0;
  const instH = instanceSize?.y ?? 0;
  if (masterW <= 0 || masterH <= 0 || instW <= 0 || instH <= 0) return;
  const sx = instW / masterW;
  const sy = instH / masterH;
  if (sx === 1 && sy === 1) return;
  for (const c of cloned) {
    const t: Partial<Transform> = c.transform ?? {};
    const tx = t.x ?? 0;
    const ty = t.y ?? 0;
    const csx = t.scaleX ?? 1;
    const csy = t.scaleY ?? 1;
    c.transform = {
      ...t,
      x: tx * sx,
      y: ty * sy,
      scaleX: csx * sx,
      scaleY: csy * sy,
    };
  }
}

/**
 * Resolve which fillPaints a `symbolOverrides[*]` entry actually wants
 * applied. Figma can override paint two ways: by inlining the new paint
 * array on the override (rare here because most overrides use shared
 * styles), or by referencing a published style via `styleIdForFill`. The
 * style reference is a string key (e.g. `"39:28"`) that fig2json normalised
 * out of `{guid: {localID, sessionID}}`; resolving it through the
 * document's `styles` table gives us the real fillPaints to apply.
 */
function resolveOverrideFillPaints(
  override: SymbolOverride,
  styles: Map<string, StyleEntry>,
): Paint[] | undefined {
  if (Array.isArray(override.fillPaints) && override.fillPaints.length > 0) {
    return override.fillPaints;
  }
  if (typeof override.styleIdForFill === 'string') {
    const entry = styles.get(override.styleIdForFill);
    if (entry?.fillPaints && entry.fillPaints.length > 0) return entry.fillPaints;
  }
  return undefined;
}

function resolveOverrideStrokePaints(
  override: SymbolOverride,
  styles: Map<string, StyleEntry>,
): Paint[] | undefined {
  if (Array.isArray(override.strokePaints) && override.strokePaints.length > 0) {
    return override.strokePaints;
  }
  if (typeof override.styleIdForStrokeFill === 'string') {
    const entry = styles.get(override.styleIdForStrokeFill);
    if (entry?.strokePaints && entry.strokePaints.length > 0) return entry.strokePaints;
  }
  return undefined;
}

/**
 * Apply each entry in `symbolOverrides` to the matching descendant of a
 * cloned master subtree. Each override targets a single descendant via
 * `guidPath.guids[last]` — fig2json preserves both the override's guidPath
 * and the master subtree's per-node guids so this lookup works.
 *
 * Without this step, an icon component instance whose Figma design swaps
 * the fill out for the brand-accent style ("Profile/Profile Settings/
 * Settings/Icons" in the wallet — green gradient instead of the master's
 * default white) renders as the master's literal fallback paint, so all
 * those Settings icons came out white in the PSD.
 */
function applySymbolOverridesToClone(
  cloned: FigmaNode[],
  overrides: SymbolOverride[],
  styles: Map<string, StyleEntry>,
): void {
  const byGuid = new Map<string, FigmaNode>();
  const index = (nodes: FigmaNode[]): void => {
    for (const n of nodes) {
      const g = (n as { guid?: { localID?: number; sessionID?: number } }).guid;
      const key = symbolIDKey(g);
      if (key) byGuid.set(key, n);
      if (Array.isArray(n.children)) index(n.children);
    }
  };
  index(cloned);

  for (const override of overrides) {
    const guids = override.guidPath?.guids;
    if (!Array.isArray(guids) || guids.length === 0) continue;
    const targetGuid = guids[guids.length - 1];
    const targetKey = symbolIDKey(targetGuid);
    if (!targetKey) continue;
    const target = byGuid.get(targetKey);
    if (!target) continue;

    const fillPaints = resolveOverrideFillPaints(override, styles);
    if (fillPaints) target.fillPaints = fillPaints;
    const strokePaints = resolveOverrideStrokePaints(override, styles);
    if (strokePaints) target.strokePaints = strokePaints;
    if (typeof override.strokeWeight === 'number') target.strokeWeight = override.strokeWeight;
  }
}

function hydrateFromComponentMaster(
  node: FigmaNode,
  components: Map<string, FigmaNode>,
  styles: Map<string, StyleEntry>,
): void {
  if (Array.isArray(node.children) && node.children.length > 0) return;
  const symbolData = (node as {
    symbolData?: {
      symbolID?: { localID?: number; sessionID?: number };
      symbolOverrides?: SymbolOverride[];
    };
  }).symbolData;
  const key = symbolIDKey(symbolData?.symbolID);
  if (!key) return;
  const master = components.get(key);
  if (!master || !Array.isArray(master.children) || master.children.length === 0) return;
  const cloned = master.children.map((c) => cloneNode(c));
  applyInstanceScaleToClones(cloned, node.size, master.size);
  if (Array.isArray(symbolData?.symbolOverrides) && symbolData.symbolOverrides.length > 0) {
    applySymbolOverridesToClone(cloned, symbolData.symbolOverrides, styles);
  }
  node.children = cloned;
  // Mark this node so the PSD writer can collapse its whole subtree into
  // a single flattened canvas when the document's total layer count would
  // otherwise exceed Photoshop's load tolerance (~8k). Each hydrated icon
  // carries several leaf shapes; keeping them all as separate layers blows
  // the cap on icon-library instances like coolicons.
  (node as { hydratedFromComponent?: boolean }).hydratedFromComponent = true;
}

function hydrateInstancesFromMasters(
  node: FigmaNode,
  components: Map<string, FigmaNode>,
  styles: Map<string, StyleEntry>,
): void {
  hydrateFromComponentMaster(node, components, styles);
  for (const child of node.children ?? []) hydrateInstancesFromMasters(child, components, styles);
}

function buildStylesLookup(raw: unknown): Map<string, StyleEntry> {
  const lookup = new Map<string, StyleEntry>();
  if (typeof raw !== 'object' || raw === null) return lookup;
  const styles = (raw as { styles?: Record<string, StyleEntry> }).styles;
  if (!styles || typeof styles !== 'object') return lookup;
  for (const [key, entry] of Object.entries(styles)) {
    if (entry && typeof entry === 'object') lookup.set(key, entry);
  }
  return lookup;
}

/**
 * Resolve `styleIdForFill` / `styleIdForStrokeFill` references on every node
 * in the tree against the document's `styles` map. fig2json keeps the
 * string key (e.g. `"39:44"`) instead of an inline paint when the node uses
 * a Figma shared style for its fill — without this pass, those nodes
 * render as if they had no paint at all. The wallet's "Send Assets 3/4"
 * Double-check card (`styleIdForFill: "39:44"` → `#454b58 @ 20%`), the NEW
 * badge (`"39:27"` → `#f1ad39 @ 20%`), and the toggle pill
 * (`"38:18"` → `#04c88f`) all rely on this.
 *
 * Inlined paints win over shared-style ones when both are present (Figma's
 * own behaviour: a paint override at the node level supersedes the style
 * the node was originally instantiated from).
 */
/**
 * Typographic fields a TEXT-style entry can override on a referencing
 * text node. Deliberately excludes layout/sizing properties — alignment,
 * autoResize, truncation, maxLines — those belong to the node, not the
 * style. Without that split, applying the wallet's "Captions/Caption 1 -
 * Italic" style (whose source caption is a single-line preview, hence
 * `textAutoResize: "WIDTH_AND_HEIGHT"`) onto the multi-line description
 * under the Double-check toggle stretches the description into a single
 * line and clips it at the screen edge.
 */
const TEXT_STYLE_FIELDS = [
  'fontName',
  'fontSize',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paragraphIndent',
  'paragraphSpacing',
  'textCase',
  'textDecoration',
  'leadingTrim',
] as const;

function resolveSharedStyles(node: FigmaNode, styles: Map<string, StyleEntry>): void {
  // Style wins over the node's own `fillPaints` / `strokePaints` when a
  // `styleIdFor*` reference is present. Same reasoning as text styles:
  // the node-level paint snapshot can drift out of sync with the
  // published style, and Figma re-applies the style at render time. The
  // wallet's "Send Assets 3/4" Step 2 has inline fillPaints
  // `#454b58 @ 60%` (a stale dark grey) but `styleIdForFill: "38:18"`
  // (Primary green) — Figma renders it green; we used to render it grey.
  const fillId = (node as { styleIdForFill?: unknown }).styleIdForFill;
  if (typeof fillId === 'string') {
    const entry = styles.get(fillId);
    if (entry?.fillPaints && entry.fillPaints.length > 0) {
      node.fillPaints = entry.fillPaints;
    }
  }
  const strokeId = (node as { styleIdForStrokeFill?: unknown }).styleIdForStrokeFill;
  if (typeof strokeId === 'string') {
    const entry = styles.get(strokeId);
    if (entry?.strokePaints && entry.strokePaints.length > 0) {
      node.strokePaints = entry.strokePaints;
    } else if (entry?.fillPaints && entry.fillPaints.length > 0) {
      // Stroke styles are stored with their colour under `fillPaints` in
      // fig2json's StyleEntry shape (Figma represents both fills and
      // strokes as paint arrays); fall back to that when the entry has
      // no `strokePaints` of its own.
      node.strokePaints = entry.fillPaints;
    }
  }
  // Text styles: copy `fontName`/`fontSize`/etc onto the node when the
  // node has a `styleIdForText` reference. Unlike paint resolution above
  // (which only fills in missing values), the style's text fields *win*
  // over the node's own — the node-level snapshot can drift out of sync
  // with the published style, and Figma re-applies the style at render
  // time. The wallet's Double-check description has the node carrying
  // `fontName.style: "Regular"` while its `styleIdForText: "41:260"`
  // points at "Captions/Caption 1 - Italic"; Figma renders it italic.
  const textId = (node as { styleIdForText?: unknown }).styleIdForText;
  if (typeof textId === 'string') {
    const entry = styles.get(textId);
    if (entry) {
      const target = node as Record<string, unknown>;
      for (const field of TEXT_STYLE_FIELDS) {
        const styleValue = (entry as Record<string, unknown>)[field];
        if (styleValue == null) continue;
        target[field] = styleValue;
      }
    }
  }
  // Rich-text run overrides: each entry in `textData.styleOverrideTable`
  // can carry its own `styleIdForFill` / `styleIdForText`, which need
  // resolving the same way as the node-level references. fig2json keeps
  // the override entries; we walk them here so the rasterizer just sees
  // resolved paints / typography per run.
  const overrides = node.textData?.styleOverrideTable;
  if (Array.isArray(overrides)) {
    for (const ov of overrides) {
      if (!ov) continue;
      const ovFillId = (ov as { styleIdForFill?: unknown }).styleIdForFill;
      if (typeof ovFillId === 'string'
          && (!Array.isArray(ov.fillPaints) || ov.fillPaints.length === 0)) {
        const entry = styles.get(ovFillId);
        if (entry?.fillPaints && entry.fillPaints.length > 0) {
          ov.fillPaints = entry.fillPaints;
        }
      }
      const ovTextId = (ov as { styleIdForText?: unknown }).styleIdForText;
      if (typeof ovTextId === 'string') {
        const entry = styles.get(ovTextId);
        if (entry) {
          const target = ov as unknown as Record<string, unknown>;
          for (const field of TEXT_STYLE_FIELDS) {
            const styleValue = (entry as Record<string, unknown>)[field];
            if (styleValue == null) continue;
            // Inline override values on the entry itself win — the
            // designer might have overridden one property of the
            // referenced style for this specific run.
            if (target[field] == null) target[field] = styleValue;
          }
        }
      }
    }
  }
  for (const child of node.children ?? []) resolveSharedStyles(child, styles);
}

export interface LoadedInput {
  inputDir: string;
  canvasJsonPath: string;
  imagesDir: string;
  hasImagesDir: boolean;
  document: FigmaNode;
  raw: CanvasJson;
}

export class Fig2PsdInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Fig2PsdInputError';
  }
}

export function loadInput(inputDir: string): LoadedInput {
  const absDir = resolve(inputDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Fig2PsdInputError(`Input path is not a directory: ${absDir}`);
  }

  const canvasJsonPath = join(absDir, 'canvas.json');
  if (!existsSync(canvasJsonPath)) {
    throw new Fig2PsdInputError(
      `canvas.json not found in ${absDir}. Run fig2json first to produce it.`,
    );
  }

  const text = readFileSync(canvasJsonPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Fig2PsdInputError(`Failed to parse ${canvasJsonPath}: ${(err as Error).message}`);
  }

  if (typeof parsed !== 'object' || parsed === null || !('document' in parsed)) {
    throw new Fig2PsdInputError(`canvas.json is missing top-level "document" field`);
  }

  const raw = parsed as CanvasJson;
  const document = raw.document;
  if (typeof document !== 'object' || document === null) {
    throw new Fig2PsdInputError(`canvas.json document is not an object`);
  }

  // Prefer real COMPONENT master subtrees (emitted by fig2json as the
  // top-level `components` array) over the sparse `derivedSymbolData`
  // approximation: an INSTANCE with no children and a known symbolID gets
  // the master's children cloned onto it before any other processing.
  // The styles lookup feeds `applySymbolOverridesToClone` so paint
  // overrides that reference shared styles (e.g. the wallet's Settings
  // icons whose green gradient lives in the published `Gradients/
  // Gradient 1` style) resolve to real fillPaints instead of being
  // dropped on the floor.
  const componentLookup = buildComponentLookup(parsed);
  const stylesLookup = buildStylesLookup(parsed);
  if (componentLookup.size > 0) {
    hydrateInstancesFromMasters(document, componentLookup, stylesLookup);
  }

  // Fall-back hydration: instances that didn't resolve to a component master
  // still get their baked `derivedSymbolData` expanded into synthetic
  // children so at least SOMETHING renders.
  hydrateInstancesRecursive(document);
  // Resolve shared-style references (`styleIdForFill` / `styleIdForStrokeFill`)
  // for every node in the tree. Has to run AFTER hydration so freshly cloned
  // master subtrees pick up their styles too. Runs BEFORE `inferNodeType`
  // because the type inference looks at `fillPaints` to decide e.g.
  // RECTANGLE vs FRAME for some nodes.
  resolveSharedStyles(document, stylesLookup);
  // fig2json output may lack type fields — infer them from structure.
  inferNodeType(document, 0);

  const imagesDir = join(absDir, 'images');
  const hasImagesDir = existsSync(imagesDir) && statSync(imagesDir).isDirectory();

  return {
    inputDir: absDir,
    canvasJsonPath,
    imagesDir,
    hasImagesDir,
    document,
    raw,
  };
}

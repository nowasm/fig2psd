import { writeFileSync } from 'node:fs';
import { writePsd, type Psd, type Layer } from 'ag-psd';
import type { IRTree } from '../ir/walk.js';
import { nodeToLayer } from './layer.js';
import { rasterizeNode } from '../render/rasterize.js';

export interface BuildPsdOptions {
  tree: IRTree;
  imagesDir: string;
  /** Uniform export scale baked into the IR. Forwarded to per-layer effect /
   *  text writers so their non-rasterised fields scale alongside the canvas. */
  scale?: number;
}

function rootHasPaintable(source: IRTree['root']['source']): boolean {
  const fills = (source.fillPaints ?? []).some((p) => p.visible !== false && (p.opacity ?? 1) > 0);
  const strokes = (source.strokePaints ?? []).some((p) => p.visible !== false && (p.opacity ?? 1) > 0);
  return fills || strokes;
}

export async function buildPsd({ tree, imagesDir, scale = 1 }: BuildPsdOptions): Promise<Psd> {
  const root = tree.root;
  const width = Math.max(1, Math.round(root.absoluteBounds.width));
  const height = Math.max(1, Math.round(root.absoluteBounds.height));
  const offsetX = root.absoluteBounds.x;
  const offsetY = root.absoluteBounds.y;

  const children: Layer[] = [];
  // The root frame becomes the PSD canvas, so its own fill/stroke (e.g. the
  // page background with rounded corners) would otherwise be dropped. Mirror
  // the "· bg" pattern that layer.ts uses for nested group-like nodes.
  if (rootHasPaintable(root.source)) {
    const raster = await rasterizeNode(root, imagesDir);
    if (raster) {
      const left = Math.round(raster.offsetX - offsetX);
      const top = Math.round(raster.offsetY - offsetY);
      children.push({
        name: `${root.name} · bg`,
        left,
        top,
        right: left + raster.width,
        bottom: top + raster.height,
        canvas: raster.canvas as unknown as Layer['canvas'],
      });
    }
  }
  for (const child of root.children) {
    const layer = await nodeToLayer(child, imagesDir, offsetX, offsetY, scale);
    if (layer) children.push(layer);
  }

  return { width, height, children };
}

/** Photoshop's practical PSD limit is 8000 layers, and in practice many
 *  versions start reporting "layer data read error" long before that. Switch
 *  to PSB (Large Document format) at 2000+ layers — Photoshop reads PSB
 *  files regardless of file extension, and PSB loosens several size fields
 *  throughout the binary. Dimensions over 30000 also require PSB per spec. */
const PSB_LAYER_THRESHOLD = 2000;

function totalLayerCount(layers: Layer[] | undefined): number {
  let n = 0;
  for (const l of layers ?? []) {
    n += 1;
    if (l.children) n += totalLayerCount(l.children);
  }
  return n;
}

export function writePsdFile(psd: Psd, outputPath: string): number {
  const layers = totalLayerCount(psd.children);
  const needsPsb = layers > PSB_LAYER_THRESHOLD || psd.width > 30000 || psd.height > 30000;
  const bytes = writePsd(psd, {
    psb: needsPsb,
    // Clip each layer's pixels to its non-transparent bounding box — most
    // hydrated icon layers are tiny shapes inside large transparent canvases,
    // so trimming keeps channel data compact.
    trimImageData: true,
    // Text layer engine data is fragile across Photoshop versions when a
    // renderer produces it from scratch. Forcing Photoshop to redraw the
    // text on load from the stored characters/run data sidesteps the
    // "layer data read error" that mismatched EngineData triggers.
    invalidateTextLayers: true,
  });
  const view = new Uint8Array(bytes);
  writeFileSync(outputPath, view);
  return view.byteLength;
}

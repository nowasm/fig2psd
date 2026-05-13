import type { Layer } from 'ag-psd';
import type { FigmaNode } from '../input/types.js';
import { parseColor } from '../render/paint.js';

/**
 * Pull the final character string out of a fig2json text node. fig2json exposes
 * the content as either `content` (old builds) or `textData.characters`.
 */
export function textContent(node: FigmaNode): string | null {
  if (typeof node.content === 'string' && node.content.length > 0) return node.content;
  const td = node.textData;
  if (td?.content && td.content.length > 0) return td.content;
  if (td?.characters && td.characters.length > 0) return td.characters;
  return null;
}

/**
 * Build an ag-psd LayerTextData that Photoshop can use to re-render the string
 * with the embedded font when it's available locally. The raster canvas stays
 * on the layer as a fallback preview (what ag-psd's readers see).
 */
export function buildTextLayerData(
  node: FigmaNode,
  left: number,
  top: number,
  scale: number = 1,
): Layer['text'] | undefined {
  const text = textContent(node);
  if (text == null) return undefined;
  const firstRun = node.textData?.runs?.[0];
  const family = node.fontName?.family ?? firstRun?.fontName?.family;
  const size = (node.fontSize ?? firstRun?.fontSize ?? 16) * scale;
  const weight = node.fontWeight ?? firstRun?.fontWeight ?? 400;
  const colorHex =
    firstRun?.color ??
    (node.fillPaints ?? []).find((p) => p.type === 'SOLID')?.color;
  const rgba = parseColor(colorHex);
  const justification = mapAlign(node.textAlignHorizontal);

  return {
    text,
    transform: [1, 0, 0, 1, left, top],
    antiAlias: 'smooth',
    style: {
      font: family ? { name: family } : undefined,
      fontSize: size,
      fauxBold: weight >= 600,
      fauxItalic: node.fontName?.style?.toLowerCase().includes('italic') ?? false,
      fillColor: { r: rgba.r, g: rgba.g, b: rgba.b },
      autoLeading: true,
    },
    paragraphStyle: justification ? { justification } : undefined,
  };
}

function mapAlign(a: string | undefined): 'left' | 'center' | 'right' | 'justify-all' | undefined {
  switch (a) {
    case 'CENTER': return 'center';
    case 'RIGHT': return 'right';
    case 'JUSTIFIED': return 'justify-all';
    case 'LEFT': return 'left';
    default: return undefined;
  }
}

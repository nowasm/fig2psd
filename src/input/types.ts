/**
 * TypeScript shapes for the transformed canvas.json produced by fig2json.
 * Kept intentionally loose — fields are added as we encounter them in
 * real fixtures. Anything absent in a concrete file means "use default".
 */

export interface CanvasJson {
  document: FigmaNode;
  blobs?: unknown[];
  components?: FigmaNode[];
  /** Published shared styles, keyed by `"<sessionID>:<localID>"`. References
   *  in node fields like `styleIdForFill` resolve against this map. */
  styles?: Record<string, StyleEntry>;
}

export interface StyleEntry {
  name?: string;
  styleType?: string;
  fillPaints?: Paint[];
  strokePaints?: Paint[];
  effects?: Effect[];
  // Text-style fields (FILL/EFFECT styles ignore these). fig2json's
  // `extract_styles` copies the full text-shape so a node referencing a
  // shared text style picks up font, size, line-height, etc.
  fontName?: { family: string; postscript?: string; style?: string };
  fontSize?: number;
  fontWeight?: number;
  letterSpacing?: string | number;
  lineHeight?: string | number;
  paragraphIndent?: number;
  paragraphSpacing?: number;
  textAlignHorizontal?: string;
  textAlignVertical?: string;
  textAutoResize?: string;
  textCase?: string;
  textDecoration?: string;
  textTruncation?: string;
  leadingTrim?: string;
  maxLines?: number;
}

export type NodeType =
  | 'DOCUMENT'
  | 'CANVAS'
  | 'FRAME'
  | 'GROUP'
  | 'SECTION'
  | 'RECTANGLE'
  | 'ELLIPSE'
  | 'LINE'
  | 'VECTOR'
  | 'STAR'
  | 'REGULAR_POLYGON'
  | 'TEXT'
  | 'COMPONENT'
  | 'COMPONENT_SET'
  | 'INSTANCE'
  | 'BOOLEAN_OPERATION'
  | 'SLICE'
  // fallthrough
  | string;

export interface Transform {
  x: number;
  y: number;
  rotation?: number;
  scaleX?: number;
  scaleY?: number;
  skewX?: number;
}

export interface Size {
  x: number;
  y: number;
}

export type BlendMode =
  | 'NORMAL'
  | 'MULTIPLY'
  | 'SCREEN'
  | 'OVERLAY'
  | 'DARKEN'
  | 'LIGHTEN'
  | 'COLOR_DODGE'
  | 'COLOR_BURN'
  | 'HARD_LIGHT'
  | 'SOFT_LIGHT'
  | 'DIFFERENCE'
  | 'EXCLUSION'
  | 'HUE'
  | 'SATURATION'
  | 'COLOR'
  | 'LUMINOSITY'
  | 'PASS_THROUGH'
  | string;

export type PaintType =
  | 'SOLID'
  | 'GRADIENT_LINEAR'
  | 'GRADIENT_RADIAL'
  | 'GRADIENT_ANGULAR'
  | 'GRADIENT_DIAMOND'
  | 'IMAGE'
  | 'EMOJI'
  | string;

export interface ColorStop {
  position: number;
  color: string;
}

export interface ImageRef {
  filename?: string;
  name?: string;
}

export interface Paint {
  type: PaintType;
  visible?: boolean;
  opacity?: number;
  blendMode?: BlendMode;
  color?: string;
  stops?: ColorStop[];
  gradientHandlePositions?: Array<{ x: number; y: number }>;
  /** fig2json's CSS-decomposition of the gradient's 2D affine. Canonical
   *  gradient geometry lives in unit space (start (0,0), end (1,0) for
   *  linear; center (0,0), radius-tip (1,0) for radial); this transform
   *  maps that unit space onto the node's normalized local-space. The
   *  rasterizer multiplies through by node width/height to land in pixels. */
  transform?: Transform;
  image?: ImageRef;
  scaleMode?: 'FILL' | 'FIT' | 'TILE' | 'CROP' | 'STRETCH' | string;
}

export type EffectType =
  | 'DROP_SHADOW'
  | 'INNER_SHADOW'
  | 'LAYER_BLUR'
  // FOREGROUND_BLUR is the .fig binary's name for what the Figma UI calls
  // "Layer blur" (the plugin API exposes it as LAYER_BLUR). Treat it the same.
  | 'FOREGROUND_BLUR'
  | 'BACKGROUND_BLUR'
  | string;

export interface Effect {
  type: EffectType;
  visible?: boolean;
  color?: string;
  offset?: { x: number; y: number };
  radius?: number;
  spread?: number;
  blendMode?: BlendMode;
}

export interface TextRun {
  start: number;
  end: number;
  fontName?: { family: string; postscript?: string; style?: string };
  fontSize?: number;
  fontWeight?: number;
  color?: string;
  letterSpacing?: string | number;
  lineHeight?: string | number;
}

export interface TextData {
  content?: string;
  characters?: string;
  runs?: TextRun[];
  lines?: unknown[];
  /** Per-character style ID, indexing into `styleOverrideTable`. ID `0`
   *  means "use the node's base style". */
  characterStyleIDs?: number[];
  /** Rich-text run overrides for non-zero `characterStyleIDs`. Each entry
   *  has its own `styleID` (NOT a positional index) and any subset of
   *  styling properties. fig2json keeps the inline overrides (fontName,
   *  fontSize, ...) plus the shared-style references
   *  `styleIdForFill` / `styleIdForText`. */
  styleOverrideTable?: TextStyleOverride[];
}

export type PathCommand = string | number;

/**
 * One entry in `textData.styleOverrideTable`. Carries the styling that
 * a character with `characterStyleIDs[i] == styleID` should use *on top
 * of* the node's base style. Properties are sparse — only the
 * fields that differ from the base.
 */
export interface TextStyleOverride {
  styleID: number;
  fillPaints?: Paint[];
  fontName?: { family: string; postscript?: string; style?: string };
  fontSize?: number;
  fontWeight?: number;
  letterSpacing?: string | number;
  lineHeight?: string | number;
  textCase?: string;
  textDecoration?: string;
  /** Reference to a shared FILL style — resolved in `load.ts` via the
   *  document's `styles` map. Same string key shape as the node-level
   *  `styleIdForFill` field. */
  styleIdForFill?: string;
  /** Reference to a shared TEXT style — same resolution as above. */
  styleIdForText?: string;
}

export interface VectorVertex {
  x?: number;
  y?: number;
  strokeCap?: string;
  strokeJoin?: string;
  cornerRadius?: number;
  mirror?: string;
}

export interface VectorSegmentEndpoint {
  vertex: number;
  dx?: number;
  dy?: number;
}

export interface VectorSegment {
  start: VectorSegmentEndpoint;
  end: VectorSegmentEndpoint;
  tangentStart?: { x: number; y: number };
  tangentEnd?: { x: number; y: number };
}

export interface VectorLoop {
  segments: number[];
  windingRule?: string;
}

export interface VectorRegion {
  loops: VectorLoop[];
  fillStyleId?: number;
}

export interface VectorNetwork {
  vertices?: VectorVertex[];
  segments?: VectorSegment[];
  regions?: VectorRegion[];
}

export interface VectorData {
  normalizedSize?: { x: number; y: number };
  vectorNetwork?: VectorNetwork;
}

export interface ArcData {
  startingAngle?: number;
  endingAngle?: number;
  innerRadius?: number;
}

export interface FigmaNode {
  type: NodeType;
  name?: string;
  transform?: Transform;
  size?: Size;
  visible?: boolean;
  opacity?: number;
  blendMode?: BlendMode;
  cornerRadius?: number;
  topLeftRadius?: number;
  topRightRadius?: number;
  bottomLeftRadius?: number;
  bottomRightRadius?: number;
  rectangleTopLeftCornerRadius?: number;
  rectangleTopRightCornerRadius?: number;
  rectangleBottomLeftCornerRadius?: number;
  rectangleBottomRightCornerRadius?: number;
  fillPaints?: Paint[];
  strokePaints?: Paint[];
  strokeWeight?: number;
  strokeAlign?: 'INSIDE' | 'OUTSIDE' | 'CENTER' | string;
  effects?: Effect[];
  content?: string; // text shortcut
  textData?: TextData;
  fontName?: { family: string; postscript?: string; style?: string };
  fontSize?: number;
  fontWeight?: number;
  textAlignHorizontal?: 'LEFT' | 'CENTER' | 'RIGHT' | 'JUSTIFIED' | string;
  textAlignVertical?: 'TOP' | 'CENTER' | 'BOTTOM' | string;
  textAutoResize?: 'NONE' | 'HEIGHT' | 'WIDTH_AND_HEIGHT' | 'TRUNCATE' | string;
  leadingTrim?: 'NONE' | 'CAP_HEIGHT' | string;
  letterSpacing?: string | number | { value: number; units?: string };
  lineHeight?: string | number | { value: number; units?: string };
  commands?: PathCommand[];
  vectorNetwork?: unknown;
  vectorData?: VectorData;
  arcData?: ArcData;
  isMask?: boolean;
  clipsContent?: boolean;
  /** Figma's native field on FRAME-like nodes: `false` = clipping ON,
   *  `true` = clipping OFF. Default when the field is absent is typically
   *  clipping ON for user-created frames; the PSD writer treats missing
   *  as "don't clip" for safety (wrapper canvas/page nodes shouldn't clip). */
  frameMaskDisabled?: boolean;
  children?: FigmaNode[];
  /** Set by input loader when this node's children were cloned from a
   *  component master. Tells the PSD writer it can safely flatten the
   *  subtree into a single rasterized layer under layer-count pressure. */
  hydratedFromComponent?: boolean;
  [key: string]: unknown;
}

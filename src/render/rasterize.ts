import { Canvas, createCanvas, Path2D } from '@napi-rs/canvas';
import type { FigmaNode, Paint } from '../input/types.js';
import type { IRNode } from '../ir/walk.js';
import { clampToVisibleRegion } from '../ir/clip.js';
import { buildShapePath } from './paths.js';
import { loadFillImage, parseColor, paintIsVisible, resolvePaintColor, rgbaToCss } from './paint.js';
import { drawText, measureNodeText } from './text.js';
import { computeBooleanPath, multiPolygonBBox, multiPolygonToPath2D } from './booleanPath.js';

/** Past this many pixels Skia's bitmap allocator starts failing on Windows.
 *  Drop the raster (and the layer it would have produced) rather than crash
 *  the whole conversion when an ancestor-clipped node would still need a
 *  surface this big. */
const MAX_RASTER_AREA = 16384 * 16384;

export interface RasterResult {
  canvas: Canvas;
  width: number;
  height: number;
  /** Axis-aligned top-left in absolute (document) coordinates. */
  offsetX: number;
  offsetY: number;
}

/**
 * Render a node's pixels onto a freshly created canvas sized to the axis-
 * aligned bounding box of the node's rotated/scaled local rect. The canvas
 * carries a 2D transform that maps node-local (0..w, 0..h) into the canvas
 * so that downstream path code can stay in local coords.
 */
export async function rasterizeNode(
  node: IRNode,
  imagesDir: string,
): Promise<RasterResult | null> {
  let bb = node.absoluteBounds;
  // Text nodes with leadingTrim=CAP_HEIGHT use a bbox that excludes descenders.
  // Expand the raster so 'g', 'p', 'y', etc. aren't clipped at the bottom.
  if (node.type === 'TEXT' && node.source.leadingTrim === 'CAP_HEIGHT') {
    const size = node.source.fontSize ?? node.source.textData?.runs?.[0]?.fontSize ?? 16;
    const extra = Math.ceil(size * 0.35);
    bb = { x: bb.x, y: bb.y, width: bb.width, height: bb.height + extra };
  }
  // Figma's `textAutoResize` says which axes the bounding box can grow on:
  //   NONE                → fixed bounds, text wraps within them and any
  //                         overflow gets clipped by the parent frame.
  //   HEIGHT              → width fixed, height grows to fit wrapped text.
  //   WIDTH_AND_HEIGHT    → both grow; text never wraps (one line).
  //   TRUNCATE            → fixed bounds, ellipsis on overflow.
  //
  // Our fallback font is often wider than the original, so for the modes
  // that allow growth we expand the raster to fit the measured text. For
  // NONE / TRUNCATE we keep the original bounds — expanding there breaks
  // designs that deliberately overflow inside a clipped parent (e.g. the
  // wallet's truncated `0xc4c1...b21a` ID, which paints the long hex into
  // a 107×30 frame and lets the parent clip the rest; our previous code
  // grew the layer to 270 px wide, blowing past the b21a suffix and copy
  // icon next to it).
  if (node.type === 'TEXT') {
    const autoResize = node.source.textAutoResize ?? 'NONE';
    const canGrowWidth = autoResize === 'WIDTH_AND_HEIGHT';
    const canGrowHeight = autoResize === 'HEIGHT' || autoResize === 'WIDTH_AND_HEIGHT';
    if (canGrowWidth || canGrowHeight) {
      const m = measureNodeText(node.source, node.localSize.width);
      if (m) {
        if (canGrowWidth) {
          const extraX = Math.max(0, Math.ceil(m.maxLineWidth - node.localSize.width));
          if (extraX > 0) {
            const align = node.source.textAlignHorizontal ?? 'LEFT';
            const padLeft = align === 'RIGHT' ? extraX : align === 'CENTER' ? Math.ceil(extraX / 2) : 0;
            const padRight = extraX - padLeft;
            bb = {
              x: bb.x - padLeft,
              y: bb.y,
              width: bb.width + padLeft + padRight,
              height: bb.height,
            };
          }
        }
        if (canGrowHeight) {
          const totalTextHeight = Math.ceil((m.lineCount - 1) * m.lineHeight + (node.source.fontSize ?? 16));
          if (totalTextHeight > bb.height) {
            bb = { x: bb.x, y: bb.y, width: bb.width, height: totalTextHeight };
          }
        }
      }
    }
  }
  // Strokes extend strokeWeight/2 beyond the path; vector nodes with an open
  // shape (like the Illo wavy line) position their path near the bbox edges,
  // so a stroke wider than a few pixels gets clipped unless we pad the raster.
  const strokeOverflow = computeStrokeOverflow(node);
  if (strokeOverflow > 0) {
    bb = {
      x: bb.x - strokeOverflow,
      y: bb.y - strokeOverflow,
      width: bb.width + strokeOverflow * 2,
      height: bb.height + strokeOverflow * 2,
    };
  }
  // Layer blur extends visible pixels well past the node's local rect — a
  // 200 px blur on the wallet's "BG Glow" ellipse spreads its soft halo
  // across most of the screen. Pad the raster so the halo is captured.
  // Gaussian falloff is essentially zero past ~3σ; we use 3× the blur
  // radius (slightly conservative since `applyLayerBlur` halves to σ).
  const layerBlurPx = computeLayerBlurPx(node);
  if (layerBlurPx > 0) {
    const pad = Math.ceil(layerBlurPx * 3);
    bb = {
      x: bb.x - pad,
      y: bb.y - pad,
      width: bb.width + pad * 2,
      height: bb.height + pad * 2,
    };
  }
  // Clamp to ancestor clipping bboxes: a node with a 42k×44k local rect
  // inside a 1080×1920 clipping artboard can't actually paint outside the
  // artboard, so allocating a Skia surface the full size of the local rect
  // just OOMs. Skip the clamp when the node has its own layer blur — the
  // blur kernel needs to see the node's full unclipped pixels (otherwise
  // a hard "edge" appears at every clip boundary inside the canvas, even
  // where the node's own content extends past it). The PSD's group mask
  // will clip the blurred result at compose time.
  if (layerBlurPx <= 0) {
    const clamped = clampToVisibleRegion(node, bb);
    if (!clamped) return null;
    bb = clamped;
  }
  const width = Math.max(1, Math.ceil(bb.width));
  const height = Math.max(1, Math.ceil(bb.height));
  if (bb.width <= 0 || bb.height <= 0) return null;
  if (!node.defaults.visible) return null;
  if (width * height > MAX_RASTER_AREA) {
    if (process.env.FIG_TRACE) {
      console.error(`[raster] skipping ${node.name}: ${width}x${height} exceeds cap`);
    }
    return null;
  }

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // Map absolute-space → canvas-space (shift by -bbox origin), then apply
  // the node's absolute transform so (0,0)..(localW,localH) lands correctly.
  const [a, b, c, d, e, f] = node.absoluteTransform;
  ctx.setTransform(a, b, c, d, e - bb.x, f - bb.y);

  const localW = node.localSize.width;
  const localH = node.localSize.height;

  if (node.type === 'TEXT') {
    drawText(ctx, node.source, Math.max(1, localW), Math.max(1, localH));
    applyLayerBlur(canvas, ctx, node, width, height);
    return { canvas, width, height, offsetX: bb.x, offsetY: bb.y };
  }

  // BOOLEAN_OPERATION nodes without precomputed vectorData: compute the real
  // UNION / SUBTRACT / INTERSECT / EXCLUDE from descendants' paint regions
  // (fill interior + stroke-offset outline), then render the combined path
  // with this node's own paints.
  if (node.type === 'BOOLEAN_OPERATION') {
    const mp = computeBooleanPath(node);
    if (mp.length === 0) {
      return { canvas, width, height, offsetX: bb.x, offsetY: bb.y };
    }
    const boolPath = new Path2D();
    multiPolygonToPath2D(mp, boolPath as unknown as Parameters<typeof multiPolygonToPath2D>[1]);
    const mpBbox = multiPolygonBBox(mp);
    const fillW = Math.max(localW, mpBbox.x + mpBbox.w);
    const fillH = Math.max(localH, mpBbox.y + mpBbox.h);
    for (const paint of node.source.fillPaints ?? []) {
      if (!paintIsVisible(paint)) continue;
      if (paint.type === 'SOLID') {
        // ctx.fill(path) honors the current fillStyle without clipping — no
        // need to bound a fillRect to the node's localSize.
        ctx.save();
        ctx.fillStyle = rgbaToCss(resolvePaintColor(paint));
        ctx.fill(boolPath);
        ctx.restore();
      } else {
        ctx.save();
        ctx.clip(boolPath);
        await applyFill(ctx, paint, fillW, fillH, imagesDir);
        ctx.restore();
      }
    }
    const boolStrokes = node.source.strokePaints ?? [];
    if (boolStrokes.length > 0) {
      const weight = resolveStrokeWeight(node.source);
      const cap = normalizeLineCap(node.source.strokeCap);
      for (const paint of boolStrokes) {
        if (!paintIsVisible(paint)) continue;
        ctx.save();
        ctx.strokeStyle = paintToStrokeStyle(paint);
        ctx.lineWidth = weight;
        if (cap) ctx.lineCap = cap;
        ctx.stroke(boolPath);
        ctx.restore();
      }
    }
    applyLayerBlur(canvas, ctx, node, width, height);
    return { canvas, width, height, offsetX: bb.x, offsetY: bb.y };
  }

  const path = new Path2D();
  buildShapePath(
    path as unknown as Parameters<typeof buildShapePath>[0],
    node.source,
    { x: 0, y: 0, width: localW, height: localH },
  );

  // Figma's `strokeAlign` decides whether the stroke sits INSIDE the
  // path (eats into the fill region), straddles it (CENTER, the canvas
  // default), or extends OUTSIDE it. For OUTSIDE we have to draw the
  // stroke BEFORE the fill — the fill then covers the inside half of
  // a doubled-weight stroke, leaving only the outside half visible.
  // The wallet's "Ethereum" coin card was the reproducer: its 8-px
  // OUTSIDE stroke was rendering as a centred (4 in / 4 out) band,
  // eating 4 px of the rounded card's visible interior and looking
  // visibly thinner against the parent than Figma's render.
  const strokePaints = node.source.strokePaints ?? [];
  const strokeAlign = (node.source.strokeAlign as string | undefined) ?? 'INSIDE';
  const drawStrokes = (multiplier: number, clipMode: 'inside' | 'none'): void => {
    if (strokePaints.length === 0) return;
    const strokeWeight = resolveStrokeWeight(node.source);
    for (const paint of strokePaints) {
      if (!paintIsVisible(paint)) continue;
      ctx.save();
      if (clipMode === 'inside') ctx.clip(path);
      ctx.strokeStyle = paintToStrokeStyle(paint);
      ctx.lineWidth = strokeWeight * multiplier;
      const cap = normalizeLineCap(node.source.strokeCap);
      if (cap) ctx.lineCap = cap;
      ctx.stroke(path);
      ctx.restore();
    }
  };

  if (strokeAlign === 'OUTSIDE') {
    // 2× stroke first; fills below cover the inside half.
    drawStrokes(2, 'none');
  }

  for (const paint of node.source.fillPaints ?? []) {
    if (!paintIsVisible(paint)) continue;
    ctx.save();
    ctx.clip(path);
    await applyFill(ctx, paint, localW, localH, imagesDir);
    ctx.restore();
  }

  if (strokeAlign === 'INSIDE') {
    // Clip to path interior, stroke at 2× weight; the outside half
    // is masked away.
    drawStrokes(2, 'inside');
  } else if (strokeAlign !== 'OUTSIDE') {
    // CENTER — straddles the path. Native canvas behaviour.
    drawStrokes(1, 'none');
  }

  applyLayerBlur(canvas, ctx, node, width, height);
  return { canvas, width, height, offsetX: bb.x, offsetY: bb.y };
}

function resolveStrokeWeight(node: FigmaNode): number {
  if (typeof node.strokeWeight === 'number' && node.strokeWeight > 0) return node.strokeWeight;
  return 1;
}

/**
 * How many absolute-space pixels outside the node's local rect the stroke
 * may reach, so we can pad the raster and avoid clipping the overflow.
 * Strokes extend half their weight on each side; round caps extend another
 * half-weight past the path endpoints.
 */
function computeStrokeOverflow(node: IRNode): number {
  const paints = node.source.strokePaints ?? [];
  if (!paints.some((p) => p.visible !== false && (p.opacity ?? 1) > 0)) return 0;
  const weight = resolveStrokeWeight(node.source);
  // The node's absolute transform scales the stroke in local space back to
  // absolute pixels — take the max axis scale so heavy strokes stay intact
  // under non-uniform scaling.
  const [a, b, c, d] = node.absoluteTransform;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  const absWeight = weight * Math.max(sx, sy);
  // How far past the path the stroke can reach depends on `strokeAlign`:
  //   INSIDE   → 0 outside (stroke fully inside)
  //   CENTER   → strokeWeight/2 outside (default)
  //   OUTSIDE  → strokeWeight outside (full weight past the path)
  const align = (node.source.strokeAlign as string | undefined) ?? 'INSIDE';
  const factor = align === 'OUTSIDE' ? 1 : align === 'INSIDE' ? 0 : 0.5;
  return Math.ceil(absWeight * factor + 1);
}

/**
 * Blur radius in absolute pixels for the node's first visible LAYER_BLUR
 * effect (Figma's "Layer blur"; the .fig binary calls it FOREGROUND_BLUR).
 * Returns 0 if there is none. Multiple layer blurs aren't a thing in Figma,
 * so we just take the first.
 */
function computeLayerBlurPx(node: IRNode): number {
  const effects = node.source.effects ?? [];
  for (const e of effects) {
    if (e.visible === false) continue;
    if (e.type !== 'LAYER_BLUR') continue;
    const r = e.radius ?? 0;
    if (r <= 0) return 0;
    const [a, b, c, d] = node.absoluteTransform;
    const sx = Math.hypot(a, b);
    const sy = Math.hypot(c, d);
    return r * Math.max(sx, sy);
  }
  return 0;
}

/**
 * Apply the node's layer-blur effect to its rasterised canvas in place.
 * Figma's layer blur acts on the node's own painted pixels (and any
 * descendants — though for non-frame leaves there are none). PSD has no
 * native equivalent, so we bake the blur into the layer's pixels here and
 * `mapEffects` skips LAYER_BLUR.
 *
 * Implementation: copy the canvas to a temp surface, then drawImage it
 * back through `ctx.filter = blur(...)`. napi-rs/canvas wires this through
 * Skia's blur image filter.
 */
function applyLayerBlur(
  canvas: Canvas,
  ctx: ReturnType<Canvas['getContext']>,
  node: IRNode,
  width: number,
  height: number,
): void {
  const blurPx = computeLayerBlurPx(node);
  if (blurPx <= 0) return;
  // Empirically Figma's "Layer blur radius" maps to roughly half the CSS
  // blur(σ) in our renderer — comparing the wallet's BG Glow against
  // Figma's actual screenshot at radius=200, ours at full σ=200 came out
  // ~30% dimmer in the upper hot-spot. Halving brings the tint into line.
  // (Figma's UI labels this value "radius" but their renderer treats it
  // as a strength factor; CSS blur uses the standard deviation directly.)
  const sigma = blurPx * 0.5;
  const snapshot = createCanvas(width, height);
  const sctx = snapshot.getContext('2d');
  sctx.drawImage(canvas as unknown as Parameters<typeof sctx.drawImage>[0], 0, 0);

  ctx.save();
  // Reset to canvas-pixel coords (the renderer above leaves an
  // absolute-space transform on `ctx`).
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.filter = `blur(${sigma}px)`;
  ctx.drawImage(snapshot as unknown as Parameters<typeof ctx.drawImage>[0], 0, 0);
  ctx.restore();
}

function normalizeLineCap(cap: unknown): 'round' | 'square' | 'butt' | null {
  if (typeof cap !== 'string') return null;
  const lower = cap.toLowerCase();
  if (lower.includes('round')) return 'round';
  if (lower.includes('square')) return 'square';
  if (lower.includes('butt') || lower === 'none') return 'butt';
  return null;
}

function paintToStrokeStyle(paint: Paint): string {
  if (paint.type === 'SOLID') return rgbaToCss(resolvePaintColor(paint));
  return 'rgba(0,0,0,1)';
}

async function applyFill(
  ctx: ReturnType<Canvas['getContext']>,
  paint: Paint,
  width: number,
  height: number,
  imagesDir: string,
): Promise<void> {
  if (paint.type === 'SOLID') {
    ctx.fillStyle = rgbaToCss(resolvePaintColor(paint));
    ctx.fillRect(0, 0, width, height);
    return;
  }

  // Figma's per-paint `opacity` applies uniformly to the whole paint regardless
  // of type. For images and gradients we use the canvas globalAlpha so the
  // opacity stacks with any per-stop alpha the stops may already carry.
  const paintAlpha = typeof paint.opacity === 'number' ? paint.opacity : 1;
  const applyAlpha = paintAlpha < 1;
  if (applyAlpha) ctx.save();
  if (applyAlpha) ctx.globalAlpha = ctx.globalAlpha * paintAlpha;

  if (paint.type === 'IMAGE' && paint.image?.filename) {
    const img = await loadFillImage(paint.image.filename, imagesDir);
    if (process.env.FIG_TRACE) console.error('[image]', paint.image.filename, '->', img ? `${img.width}x${img.height}` : 'null', 'target', width, height);
    if (img) {
      // Figma's default `scaleMode` is FILL: scale the source image uniformly
      // so it covers the frame, preserving its aspect ratio (excess is
      // cropped by the caller's shape clip). Anisotropic stretching used to
      // be the only path here, which visibly squashed images whose aspect
      // didn't match their frame (e.g. a 850×1250 portrait inside a 343×250
      // landscape "Image" frame).
      //
      // fig2json currently strips `imageScaleMode` (see image_metadata_removal
      // in fig2json), so most paints arrive without it — defaulting to FILL
      // matches Figma's own default.
      const mode = (typeof paint.scaleMode === 'string' ? paint.scaleMode : 'FILL').toUpperCase();
      const iw = img.width;
      const ih = img.height;
      let dw = width;
      let dh = height;
      let dx = 0;
      let dy = 0;
      if (mode === 'STRETCH') {
        // anisotropic — keep current behaviour for explicitly-stretched paints.
      } else if (mode === 'FIT') {
        const s = Math.min(width / iw, height / ih);
        dw = iw * s;
        dh = ih * s;
        dx = (width - dw) / 2;
        dy = (height - dh) / 2;
      } else {
        // FILL (default) and TILE/CROP fall back to cover-and-clip.
        const s = Math.max(width / iw, height / ih);
        dw = iw * s;
        dh = ih * s;
        dx = (width - dw) / 2;
        dy = (height - dh) / 2;
      }
      ctx.drawImage(img, dx, dy, dw, dh);
      if (applyAlpha) ctx.restore();
      return;
    }
  }

  if (paint.type === 'GRADIENT_LINEAR' && paint.stops && paint.stops.length > 0) {
    // Figma gradient transform maps the canonical unit square's midline
    // (0, 0.5) → (1, 0.5) onto the frame's normalized 0..1 space. Apply
    // translation/rotation/scale then scale into node-local pixels so
    // the gradient line matches the full extent Figma draws.
    const t = linearEndpoints(paint.transform, width, height);
    const grad = ctx.createLinearGradient(t.start.x, t.start.y, t.end.x, t.end.y);
    addStopsWithImplicitTail(grad, paint.stops);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
    if (applyAlpha) ctx.restore();
    return;
  }

  if (paint.type === 'GRADIENT_RADIAL' && paint.stops && paint.stops.length > 0) {
    // Figma's radial-gradient `transform` is the *inverse* matrix M that
    // maps a frame-normalised pixel (0..1 in each axis) into the
    // gradient's local space, where the canonical radial gradient sits at
    // centre (0.5, 0.5) with 100% radius 0.5. Equivalently, M⁻¹ takes a
    // gradient-local point back into frame-normalised space — which is
    // what we apply to the canvas, so a unit-square gradient drawn in
    // gradient-local coords lands in the right pixels.
    //
    // Verified against Figma's actual render of the wallet's
    // Profile/Header overlay (rotation 90°, scaleX 0.61, scaleY 0.32,
    // translation (0.82, 0.20)) by sampling Figma's PNG: the transparent
    // hotspot sits at frame (0.50, 1.00) — bottom centre, extending below
    // the Header — with a 100% boundary ellipse 309×219 px, well past the
    // Header's 375×140 bounds. Earlier interpretations (treating M as the
    // forward gradient-to-frame matrix) put the hotspot at the upper-right
    // with a small ellipse, which doesn't match what Figma actually draws.
    const t = paint.transform;
    const tx = t?.x ?? 0;
    const ty = t?.y ?? 0;
    const rad = ((t?.rotation ?? 0) * Math.PI) / 180;
    const sx = t?.scaleX ?? 1;
    const sy = t?.scaleY ?? 1;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const m00 = cos * sx;
    const m01 = -sin * sy;
    const m10 = sin * sx;
    const m11 = cos * sy;
    const det = m00 * m11 - m01 * m10;
    if (Math.abs(det) < 1e-9) {
      if (applyAlpha) ctx.restore();
      return;
    }
    // Linear part of M⁻¹ (gradient-local → frame-normalised).
    const inv00 = m11 / det;
    const inv01 = -m01 / det;
    const inv10 = -m10 / det;
    const inv11 = m00 / det;
    // Translation of M⁻¹: -M_linear⁻¹ · (tx, ty).
    const inv02 = -(inv00 * tx + inv01 * ty);
    const inv12 = -(inv10 * tx + inv11 * ty);
    // ctx.transform(a, b, c, d, e, f) maps gradient_local → pixel:
    //   pixel.x = a·gx + c·gy + e
    //   pixel.y = b·gx + d·gy + f
    // M⁻¹ gives frame_normalised; multiplying by (width, height) gives
    // pixel coords.
    ctx.save();
    ctx.transform(
      inv00 * width,
      inv10 * height,
      inv01 * width,
      inv11 * height,
      inv02 * width,
      inv12 * height,
    );
    // Canonical: centre (0.5, 0.5), 100% radius 0.5. Stops use the
    // gradient's own [0, 1] parameter, which maps to [0, 0.5] of the
    // gradient-local distance — so a stop at position p draws at
    // distance 0.5 · p from the centre.
    const grad = ctx.createRadialGradient(0.5, 0.5, 0, 0.5, 0.5, 0.5);
    addStopsWithImplicitTail(grad, paint.stops);
    ctx.fillStyle = grad;
    // Fill the bounding box of the frame's image in gradient-local space.
    // Frame corners (0,0)..(1,1) (normalised) map to M(corner) in
    // gradient-local. Pixels outside the unit-disc in gradient-local
    // coords pick up the last stop's colour (canvas default, matching
    // Figma's "extend with last colour past 100%" behaviour).
    const corners: Array<[number, number]> = [
      [tx, ty],
      [m00 + tx, m10 + ty],
      [m01 + tx, m11 + ty],
      [m00 + m01 + tx, m10 + m11 + ty],
    ];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of corners) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    ctx.fillRect(minX, minY, maxX - minX, maxY - minY);
    ctx.restore();
    if (applyAlpha) ctx.restore();
    return;
  }

  if (applyAlpha) ctx.restore();

  // Fallback: treat unknown paint as transparent.
}

/**
 * Linear-gradient endpoints in pixel space. Same matrix-inverse story as
 * the radial gradient: Figma's `transform` is the matrix that maps a
 * frame-normalised pixel back into the gradient's local coordinates
 * (where the canonical line runs from `(0, 0.5)` to `(1, 0.5)`), not the
 * forward gradient-to-frame matrix. To find where the canonical
 * endpoints land in the frame, apply M⁻¹.
 *
 * Verified against the wallet's "Item Option 1" full-screen Overlay
 * (rotation −90°, translation (0, 1), stops [transparent → opaque]):
 *   - Forward interpretation places the start at the BOTTOM and end at
 *     the TOP — render shows TOP dark, BOTTOM clear.
 *   - Figma renders TOP clear, BOTTOM with a darken-at-bottom fade.
 *   - Inverse interpretation produces the same direction Figma does.
 *
 * Falls back to the canvas-default identity behaviour (left→right
 * across the frame) when the matrix is degenerate.
 */
function linearEndpoints(
  transform: Paint['transform'] | undefined,
  width: number,
  height: number,
): { start: { x: number; y: number }; end: { x: number; y: number } } {
  const t = transform;
  const tx = t?.x ?? 0;
  const ty = t?.y ?? 0;
  const rad = ((t?.rotation ?? 0) * Math.PI) / 180;
  const sx = t?.scaleX ?? 1;
  const sy = t?.scaleY ?? 1;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const m00 = cos * sx;
  const m01 = -sin * sy;
  const m10 = sin * sx;
  const m11 = cos * sy;
  const det = m00 * m11 - m01 * m10;
  if (Math.abs(det) < 1e-9) {
    return {
      start: { x: 0, y: height * 0.5 },
      end: { x: width, y: height * 0.5 },
    };
  }
  // M⁻¹ linear part.
  const inv00 = m11 / det;
  const inv01 = -m01 / det;
  const inv10 = -m10 / det;
  const inv11 = m00 / det;
  // M⁻¹ translation = -M_linear⁻¹ · (tx, ty).
  const inv02 = -(inv00 * tx + inv01 * ty);
  const inv12 = -(inv10 * tx + inv11 * ty);
  // Apply M⁻¹ to canonical endpoints (0, 0.5) and (1, 0.5).
  const sxN = inv00 * 0 + inv01 * 0.5 + inv02;
  const syN = inv10 * 0 + inv11 * 0.5 + inv12;
  const exN = inv00 * 1 + inv01 * 0.5 + inv02;
  const eyN = inv10 * 1 + inv11 * 0.5 + inv12;
  return {
    start: { x: sxN * width, y: syN * height },
    end: { x: exN * width, y: eyN * height },
  };
}

/**
 * Push paint stops onto a CanvasGradient. When the gradient is a
 * "transparent → colour → no-100%-stop" overlay (the wallet "Create an
 * Avatar" Overlay is the canonical example, with stops at
 * 0%/28.9%/59%: transparent → 0xcc → fully opaque), HTML canvas would
 * extend past 59% with the last colour, painting the upper portion of
 * the frame as a solid black band. Figma renders the same paint as a
 * smooth fade-in fade-out, which means it treats the unspecified tail
 * as a fade back to the start colour. We mirror the first stop at 1.0
 * to match — but only when the first stop is fully transparent, since
 * a "white → black" gradient with no 100% stop is a perfectly normal
 * design intent that wants the canvas-default last-colour extension.
 */
function addStopsWithImplicitTail(
  grad: { addColorStop: (offset: number, color: string) => void },
  stops: NonNullable<Paint['stops']>,
): void {
  let last = -Infinity;
  for (const s of stops) {
    const pos = clamp01(s.position);
    grad.addColorStop(pos, rgbaToCss(parseColor(s.color)));
    if (pos > last) last = pos;
  }
  if (stops.length === 0) return;
  if (last >= 1 - 1e-6) return;
  const first = stops[0]!;
  const firstColor = parseColor(first.color);
  if (firstColor.a > 1e-6) return;
  grad.addColorStop(1, rgbaToCss(firstColor));
}

function buildPaintApply(
  transform: Paint['transform'] | undefined,
): (x: number, y: number) => { x: number; y: number } {
  const t = transform;
  if (!t) return (x, y) => ({ x, y });
  const tx = t.x ?? 0;
  const ty = t.y ?? 0;
  const rad = ((t.rotation ?? 0) * Math.PI) / 180;
  const sx = t.scaleX ?? 1;
  const sy = t.scaleY ?? 1;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return (x, y) => ({
    x: cos * sx * x + -sin * sy * y + tx,
    y: sin * sx * x + cos * sy * y + ty,
  });
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

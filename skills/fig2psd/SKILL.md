---
name: fig2psd
description: Convert Figma `.fig` files into Photoshop `.psd` files using the two-step `fig2json` → `fig2psd` pipeline. Use this skill whenever the user wants to export a Figma design to Photoshop, convert `.fig` to `.psd`, batch-export Figma pages as layered PSDs, mentions fig2json / fig2psd by name, asks "how do I open a .fig file in Photoshop", or shares a `.fig` file and expects a Photoshop-compatible output. Also applies when the user already has a `canvas.json` directory from fig2json and wants to turn it into PSDs.
---

# fig2psd — Figma → Photoshop workflow

`fig2psd` is a CLI that converts a Figma `.fig` file into per-layer Photoshop `.psd` files. The toolchain has **two stages**, run in order:

```
.fig ──(fig2json)──► <dir>/canvas.json + images/ ──(fig2psd)──► <out>/<page>/<layer>.psd
```

You must run **both** tools — `fig2psd` does not read `.fig` directly. If the user only has a `.fig` file, step 1 is mandatory.

## When to apply this skill

Trigger on intents like:
- "convert this Figma file to PSD" / "把 .fig 转成 .psd"
- "I want to open my Figma design in Photoshop"
- "batch export every page as a layered PSD"
- "use fig2psd to ..." / "use fig2json to ..."
- The user shares a `.fig` path or a fig2json `canvas.json` directory

Do **not** trigger for:
- Rendering Figma to flat images (PNG / JPG) — that's a different toolchain.
- Live Figma API access — `fig2json` works on locally exported `.fig` files only.
- Implementing a Figma design as code — use the `figma-implement-design` skill instead.

## Prerequisites — verify before running

Before running anything, confirm:

1. **Node.js ≥ 20** — `node --version`
2. **`fig2json`** is on PATH or otherwise invokable. If not installed, point the user to https://github.com/nowasm/fig2json.
3. **`fig2psd`** is installed. The fastest path is global install from npm:
   ```bash
   npm install -g fig2psd
   ```
   Or build from source (https://github.com/nowasm/fig2psd):
   ```bash
   git clone https://github.com/nowasm/fig2psd
   cd fig2psd && npm install && npm run build && npm link
   ```
   For ad-hoc runs without building, `npx tsx src/cli.ts <args>` from the repo root.
4. **A real `.fig` file** (or an existing fig2json output directory). If the input is a Figma URL, tell the user they need to **File → Save local copy** in the Figma desktop app first — `fig2json` cannot fetch from the Figma cloud.

## The two-step workflow

### Step 1 — `.fig` → `canvas.json + images/`

```bash
fig2json design.fig samples/design
```

After this, `samples/design/` contains:
- `canvas.json` — the full node tree (required by step 2)
- `images/` — referenced raster fills, named by content hash
- `meta.json`, `thumbnail.png` — sidecar metadata

If the user already has this directory, skip to step 2.

### Step 2 — `canvas.json + images/` → per-layer `.psd`

```bash
fig2psd samples/design -o samples/out
```

Defaults / flags:

| Flag | Meaning | Default |
| ---- | ------- | ------- |
| `<input-dir>` | The fig2json output directory (must contain `canvas.json`). | required |
| `-o, --output <dir>` | PSD output root. | `<input-dir>/out` |
| `-s, --scale <n>` | Uniform export scale, e.g. `2` for `@2x`. | `1` |
| `-v, --verbose` | Log per-layer node / layer / byte counts to stderr. | off |
| `--fonts <dir>` | Register a `.ttf` / `.otf` / `.woff` directory before rasterising previews. Repeatable. | none |

Output layout — one PSD per **top-level layer** per page:
```
<output>/<page-name>/<layer-name>.psd
```
Filesystem-illegal characters (`\ / : * ? " < > |`) in page or layer names are replaced with `_`, and duplicates get ` (2)`, ` (3)` suffixes automatically.

### One-shot pattern

When the user hands you a `.fig` path and wants the PSDs in one go, chain both steps. Pick output directory names that don't collide with their existing files:

```bash
fig2json "/path/to/design.fig" "/path/to/design.work"
fig2psd "/path/to/design.work" -o "/path/to/design.psd"
```

## Choosing `--scale` and `--fonts`

- **Scale**: Photoshop opens PSDs at their native pixel size. If the user expects retina-ready assets or plans to print, default to `-s 2`. If they're just inspecting layout, `1` is fine and exports much faster.
- **Fonts**: missing fonts produce `[fig2psd] font "X" not registered — ...` warnings. The **PSD itself still contains a real text layer** — opening it in Photoshop with the font installed renders correctly. The preview pixels embedded in the PSD will fall back to a system font. If the user complains about preview quality, ask them where their fonts live and pass `--fonts <dir>` once per directory.

## Known limitations — surface these proactively

Mention any that apply to the user's design before running, so they don't expect 1:1 fidelity:

- **Vector shapes are rasterized** — Rectangle / Ellipse / Vector all become pixel layers; editable paths are not preserved.
- **Multi-run text styles** collapse to the first run's font / size / color.
- **Line wrapping** is space-level only, not Figma's full algorithm.
- **Auto-layout / constraints** are not preserved — only final geometry.
- **Component instances / variants / variables** are flattened to fig2json's rendered values.
- **Image-fill `scaleMode`**: FILL and FIT are supported; TILE / CROP fall back to FILL.
- **Layer blur / background blur** have no native PSD equivalent — baked or dropped.
- **Masks** — PSD clipping masks are not yet generated (frame `clipsContent` works).
- **Gradients** — `GRADIENT_LINEAR` and `GRADIENT_RADIAL` only; angular / diamond fall back to the first stop.

If the user's design relies heavily on any of these (e.g. a heavily-componentised design system), set expectations: "you'll get the layer tree and final pixels, but you'll lose the structural smarts."

## Troubleshooting

| Symptom | Cause | Fix |
| ------- | ----- | --- |
| `canvas.json not found` | Pointed at the `.fig` itself, not the fig2json output directory. | Run step 1 first; pass the resulting directory. |
| Empty output / 0 PSDs written | The `.fig` has no top-level frames / groups — only loose nodes on the canvas. | Wrap content in a Frame in Figma and re-export. |
| `font "..." not registered` warnings | System font isn't visible to `@napi-rs/canvas`. | Pass `--fonts <dir>` pointing at the `.ttf`/`.otf` files. PSD text is still correct. |
| First `npm install` fails on `@napi-rs/canvas` | Prebuilt binary unavailable for the platform/arch. | Check Node version (≥ 20) and that the platform is supported by `@napi-rs/canvas`. |
| Garbled glyphs in PSD preview, correct in Photoshop | Fallback font used during rasterisation; real PSD text layer is intact. | Install the font system-wide or use `--fonts`. |

## Verbose / debugging

For unfamiliar designs, run with `-v` first — it prints per-layer node and byte counts to stderr, which makes it easy to spot a runaway layer (e.g. a 50 MB pixel layer that shouldn't exist).

```bash
fig2psd samples/design -v -o samples/out
```

## Quick decision tree

1. **Does the user have a `.fig` file?** → Run step 1, then step 2.
2. **Do they already have `canvas.json` + `images/`?** → Skip to step 2.
3. **Did they share a Figma URL but no local file?** → Stop and ask them to export `.fig` from the Figma desktop app first.
4. **Do they want vector / editable layers?** → Set expectations: shapes are rasterised in the MVP; the layer tree is preserved, individual paths are not.

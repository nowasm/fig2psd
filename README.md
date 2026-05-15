# fig2psd

A command-line tool that converts the `canvas.json` directory produced by [`fig2json`](https://github.com/nowasm/fig2json) into Photoshop `.psd` files.

```
.fig ──(fig2json)──► canvas.json + images/ ──(fig2psd)──► .psd
```

[中文文档](readme_cn.md)

## Requirements

- Node.js ≥ 20
- [`fig2json`](https://github.com/nowasm/fig2json) installed and already run against your target `.fig` to produce `canvas.json` + `images/`
- The first `npm install` will pull the platform-specific prebuilt binary for `@napi-rs/canvas`

## Installation

Local development:

```bash
cd fig2psd
npm install
```

Global install (after building):

```bash
npm run build
npm link
```

## Usage

```bash
# Typical two-step flow
fig2json design.fig samples/design
fig2psd samples/design -o samples/out

# Default output goes to <input-dir>/out/
fig2psd samples/design

# Run the TypeScript entry directly without a build
npx tsx src/cli.ts samples/design -v
```

Every top-level layer (frame / group / section / component / instance) on every page is exported to its own PSD:

```
<output>/<page-name>/<layer-name>.psd
```

Characters in page or layer names that are not allowed on the filesystem (`\ / : * ? " < > |`) are replaced with `_`. Duplicate names within the same page are suffixed with ` (2)` / ` (3)` automatically.

CLI flags:

| Flag | Description |
| ---- | ----------- |
| `<input-dir>` | fig2json output directory, must contain `canvas.json` |
| `-o, --output <dir>` | PSD output directory, defaults to `<input-dir>/out`. One `.psd` per top-level layer |
| `-s, --scale <n>` | Export scale, e.g. `2` for 2× resolution. Defaults to `1` |
| `-v, --verbose` | Log per-layer node / layer / byte counts to stderr |
| `--fonts <dir>` | Register a font directory (`.ttf` / `.otf` / `.woff`) before rasterizing previews. Repeatable |

> Missing fonts will produce a `[fig2psd] font "X" not registered — ...` warning. The PSD still contains a real text layer, so opening it in Photoshop with the font installed renders correctly; the preview PNG falls back to a system font.

## Architecture

A three-stage pipeline, each stage independently testable:

```
loadInput ─► buildIR ─► rasterizeNode ─► nodeToLayer ─► writePsd
  input/       ir/          render/           writer/
```

- **`src/input/`** — reads `canvas.json`; TypeScript types mirror the fig2json output.
- **`src/ir/`** — computes absolute-coordinate bboxes and restores defaults stripped by fig2json (`opacity=1` / `blendMode=NORMAL` / `visible=true`).
- **`src/render/`** — rasterizes shape and text nodes into PNGs using `@napi-rs/canvas`.
- **`src/writer/`** — assembles IR + rasters into PSD bytes via `ag-psd`; maps blend modes and drop / inner shadow effects.

Frame and Group nodes become PSD groups (`folder`); everything else becomes a pixel layer.

## Known MVP Limitations

The first release targets "the file opens and the layer tree lines up". Many fidelity issues are deferred to v2:

- **Vector shapes are rasterized** — Rectangle / Ellipse / Vector all become pixel layers; editable paths are not preserved.
- **Text is rasterized** — no PSD text layer is written. Fonts are matched by the Figma `fontName.family`; missing system fonts fall back to a default.
- **Multi-run text styles** collapse to the first run's font / size / color.
- **Line wrapping** is space-level only; it does not replicate Figma's full line-breaking algorithm.
- **Auto-layout / constraints** are not preserved, only the final geometry.
- **Component instances / variants / variables** are flattened to the final rendered values supplied by fig2json.
- **Image-fill `scaleMode`** is always treated as FILL (stretch to fit).
- **Layer blur / background blur** have no native PSD equivalent and are either baked into pixels or dropped.
- **Mask / clipping** — PSD clipping masks are not yet generated.
- **Gradients** — only `GRADIENT_LINEAR` / `GRADIENT_RADIAL` are supported; angular and diamond gradients fall back to the first stop.

## Development

```bash
npm run typecheck       # tsc --noEmit
npm test                # vitest run
npm run test:watch      # during development
npm run build           # emit dist/
```

The test fixture in `test/fixtures/hello-frame/` is a hand-written minimal `canvas.json` (one Frame plus two Rectangles) used to regression-test the loader / IR / rasterizer / writer stages.

## Roadmap

- [ ] Promote vector shape layers to PSD shape layers (keep editable paths)
- [x] Promote text to PSD text layers (needs a font mapping table)
- [ ] Support FIT / TILE / CROP for image fills *(FIT done; TILE / CROP still fall back to FILL)*
- [ ] Mask nodes → PSD clipping masks
- [x] Generate post-rotation rasters for rotated nodes
- [x] Frame `clipsContent` → clipping

## Claude Code plugin

This repo also ships as a [Claude Code](https://code.claude.com/) plugin so Claude can drive the `.fig → .psd` workflow on your behalf. Install directly from this GitHub repo:

```
/plugin marketplace add nowasm/fig2psd
/plugin install fig2psd@fig2psd
```

After install, just ask Claude things like "convert `design.fig` to PSD" — the bundled skill walks Claude through both `fig2json` and `fig2psd` automatically. The plugin assumes `fig2json` and `fig2psd` are already on your `PATH`.

## License

fig2psd is **dual-licensed**: choose whichever fits your use case.

- **[AGPL-3.0-or-later](LICENSE-AGPL)** — free for open-source / internal use, subject to AGPL's copyleft + network-use obligations: if you modify fig2psd or expose it over a network, you must release your full source under AGPL too.
- **Commercial license** — required if you want to embed fig2psd in a closed-source product, ship it inside a proprietary toolchain, or offer it as a hosted/SaaS service without open-sourcing your own code. Contact `john2017891@gmail.com` to obtain one.

See [LICENSE](LICENSE) for the full dual-license notice.

# fig2psd

把 [`fig2json`](https://github.com/nowasm/fig2json) 产出的 `canvas.json` 目录转成 Photoshop `.psd` 文件的命令行工具。

```
.fig ──(fig2json)──► canvas.json + images/ ──(fig2psd)──► .psd
```

## 依赖 & 前置

- Node.js ≥ 20
- 先装好 [`fig2json`](https://github.com/nowasm/fig2json)，并在目标 `.fig` 上跑过一次生成 `canvas.json` + `images/`
- 首次 `npm install` 会拉 `@napi-rs/canvas` 的平台预构建包

## 安装

本地开发：

```bash
cd fig2psd
npm install
```

全局安装（构建后）：

```bash
npm run build
npm link
```

## 使用

```bash
# 典型两步走
fig2json design.fig samples/design
fig2psd samples/design -o samples/out

# 默认输出到 <input-dir>/out/
fig2psd samples/design

# 本地免编译直接跑 TypeScript 入口
npx tsx src/cli.ts samples/design -v
```

每个 page 下的每个顶层 layer（frame / group / section / component / instance）会被单独导出成一个 PSD，目录结构：

```
<output>/<page-name>/<layer-name>.psd
```

页面名 / 图层名里包含 `\ / : * ? " < > |` 等文件系统不允许的字符会被替换成 `_`；同一页面里重名的图层会自动加 ` (2)` / ` (3)` 后缀。

CLI 参数：

| 参数 | 说明 |
| ---- | ---- |
| `<input-dir>` | fig2json 输出目录，必须含 `canvas.json` |
| `-o, --output <dir>` | PSD 输出目录，默认 `<input-dir>/out`。每个顶层 layer 一份 `.psd` |
| `-s, --scale <n>` | 导出倍率，例如 `2` 表示 2× 分辨率。默认 `1` |
| `-v, --verbose` | 往 stderr 打印每层的节点数 / 图层数 / 字节数 |
| `--fonts <dir>` | 预览栅格化前注册字体目录（`.ttf` / `.otf` / `.woff`），可重复 |

> 没装的字体会输出一行 `[fig2psd] font "X" not registered — ...` 警告。PSD 里会写入真实 text 图层，用装了该字体的 Photoshop 打开即可正常显示；预览 PNG 则会自动回退到系统字体。

## 架构

三层流水线，每层单独可测：

```
loadInput ─► buildIR ─► rasterizeNode ─► nodeToLayer ─► writePsd
  input/       ir/          render/           writer/
```

- **`src/input/`** — 读 `canvas.json`，TypeScript 类型对齐 fig2json 输出
- **`src/ir/`** — 合成绝对坐标 bbox、还原 fig2json 剥掉的默认值（`opacity=1`/`blendMode=NORMAL`/`visible=true`）
- **`src/render/`** — 用 `@napi-rs/canvas` 把 shape / text 节点栅格化成 PNG
- **`src/writer/`** — 用 `ag-psd` 把 IR + rasters 写成 PSD 字节流；映射 blend mode 和 drop/inner shadow effect

Frame / Group 映射成 PSD 组（`folder`）；其他节点统一变像素图层。

## MVP 已知限制

第一版目标是"能打开、图层树能对上"，很多保真度问题留到 v2：

- **矢量形状被栅格化**：Rectangle / Ellipse / Vector 全部变像素层，不保留可编辑路径。
- **文字被栅格化**：不写 PSD text layer。字体按 Figma 原始 `fontName.family` 匹配，系统缺这个字体时会 fallback 到默认字体。
- **多 run 样式**合并为第一 run 的字号 / 字体 / 颜色。
- **换行**只做空格级 wrap，不完全复刻 Figma 的断行算法。
- **auto-layout / constraints** 不保留，只看最终几何。
- **Component instance / variant / variable** 按 fig2json 给出的最终渲染值处理。
- **图片 fill 的 `scaleMode`** 一律按 FILL 画（拉伸铺满）。
- **Layer blur / background blur** 没有 PSD 原生对应，会被压到栅格像素里或被忽略。
- **Mask / clipping** 暂不生成 PSD clipping mask。
- **渐变**只支持 `GRADIENT_LINEAR` / `GRADIENT_RADIAL`，angular / diamond 会回退到第一个色标。

## 开发

```bash
npm run typecheck       # tsc --noEmit
npm test                # vitest run
npm run test:watch      # 开发时
npm run build           # 输出 dist/
```

测试 fixture 在 `test/fixtures/hello-frame/`，是一个手写的最小 canvas.json（一个 Frame + 两个 Rectangle），用来回归 loader / IR / rasterizer / writer 四层。

## Roadmap

- [ ] 矢量 shape 层升级成 PSD shape layer（保留可编辑路径）
- [x] 文字升级成 PSD text layer（需要字体映射表）
- [ ] 图片 fill 支持 FIT / TILE / CROP *（FIT 已完成；TILE / CROP 仍 fall back 到 FILL）*
- [ ] Mask 节点 → PSD clipping mask
- [x] 旋转节点生成旋转后的栅格
- [x] Frame `clipsContent` → clipping

## 许可证

fig2psd 采用 **双轨授权**，按你的使用场景二选一：

- **[AGPL-3.0-or-later](LICENSE-AGPL)**：开源 / 内部使用免费。注意 AGPL 的传染性 + 网络使用条款：你修改了 fig2psd，或把它放到服务器上通过网络对外提供服务，都必须把你的全部源码以 AGPL 同样的方式公开。
- **商业授权**：如果你想把 fig2psd 嵌入闭源产品、打包进专有工具链、或者作为 SaaS 服务对外提供但不想开源自己的代码，需要单独购买商业授权。联系方式：`john2017891@gmail.com`。

完整双轨授权说明见 [LICENSE](LICENSE)。

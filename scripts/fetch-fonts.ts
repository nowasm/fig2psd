#!/usr/bin/env node
/**
 * Download the font families used by the wallet test fixture from the
 * google/fonts repo into `test/figma/fonts/`. After running, re-render
 * with:
 *
 *     npx tsx src/cli.ts test/figma/wallet --fonts test/figma/fonts
 *
 * Picks individual static TTFs (not variable fonts) so napi-rs canvas
 * registers each weight/style under its own face — same matching
 * behaviour as Figma's runtime.
 *
 * To add a font, append `{ name, url }` to FONTS. Names should match
 * `<output>.ttf`; the renderer reads each file's embedded family
 * metadata, so the filename is just bookkeeping.
 */
import { mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const RAW = 'https://raw.githubusercontent.com/google/fonts/main';

interface FontFile {
  name: string;
  url: string;
}

const FONTS: FontFile[] = [
  // Titillium Web (Open Font License) — main wallet family
  { name: 'TitilliumWeb-Regular.ttf',    url: `${RAW}/ofl/titilliumweb/TitilliumWeb-Regular.ttf` },
  { name: 'TitilliumWeb-Italic.ttf',     url: `${RAW}/ofl/titilliumweb/TitilliumWeb-Italic.ttf` },
  { name: 'TitilliumWeb-SemiBold.ttf',   url: `${RAW}/ofl/titilliumweb/TitilliumWeb-SemiBold.ttf` },
  { name: 'TitilliumWeb-SemiBoldItalic.ttf', url: `${RAW}/ofl/titilliumweb/TitilliumWeb-SemiBoldItalic.ttf` },
  { name: 'TitilliumWeb-Bold.ttf',       url: `${RAW}/ofl/titilliumweb/TitilliumWeb-Bold.ttf` },
  { name: 'TitilliumWeb-BoldItalic.ttf', url: `${RAW}/ofl/titilliumweb/TitilliumWeb-BoldItalic.ttf` },
  // Poppins (Open Font License) — status bar text, button labels
  { name: 'Poppins-Regular.ttf',  url: `${RAW}/ofl/poppins/Poppins-Regular.ttf` },
  { name: 'Poppins-Medium.ttf',   url: `${RAW}/ofl/poppins/Poppins-Medium.ttf` },
  { name: 'Poppins-SemiBold.ttf', url: `${RAW}/ofl/poppins/Poppins-SemiBold.ttf` },
  { name: 'Poppins-Bold.ttf',     url: `${RAW}/ofl/poppins/Poppins-Bold.ttf` },
  // Roboto (Open Font License) — used in a few status / accent labels.
  // google/fonts ships Roboto only as variable fonts (axes: wdth, wght).
  // napi-rs canvas reads the weight axis from the `ctx.font` CSS string,
  // so a single variable file covers Regular / Medium / Bold.
  { name: 'Roboto.ttf',        url: `${RAW}/ofl/roboto/Roboto%5Bwdth%2Cwght%5D.ttf` },
  { name: 'Roboto-Italic.ttf', url: `${RAW}/ofl/roboto/Roboto-Italic%5Bwdth%2Cwght%5D.ttf` },
];

const OUT_DIR = resolve(process.argv[2] ?? 'test/figma/fonts');

mkdirSync(OUT_DIR, { recursive: true });

let downloaded = 0;
let skipped = 0;
const failed: Array<{ name: string; reason: string }> = [];

for (const f of FONTS) {
  const out = join(OUT_DIR, f.name);
  if (existsSync(out) && statSync(out).size > 0) {
    skipped++;
    continue;
  }
  process.stdout.write(`  fetching ${f.name} ... `);
  try {
    const res = await fetch(f.url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) throw new Error(`payload too small (${buf.length} bytes) — likely a redirect/404`);
    writeFileSync(out, buf);
    downloaded++;
    console.log(`${(buf.length / 1024).toFixed(0)} KB`);
  } catch (err) {
    failed.push({ name: f.name, reason: (err as Error).message });
    console.log(`FAILED — ${(err as Error).message}`);
  }
}

console.log();
console.log(`Done. ${downloaded} downloaded, ${skipped} already present, ${failed.length} failed.`);
console.log(`Output: ${OUT_DIR}`);
if (failed.length > 0) {
  console.log('Failures:');
  for (const f of failed) console.log(`  ${f.name}: ${f.reason}`);
  process.exit(1);
}
console.log();
console.log('Re-render with the fonts:');
console.log(`  npx tsx src/cli.ts test/figma/wallet --fonts ${OUT_DIR}`);

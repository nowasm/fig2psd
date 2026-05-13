#!/usr/bin/env node
import { Command } from 'commander';
import { run } from './pipeline.js';

interface CliOptions {
  output?: string;
  verbose?: boolean;
  fonts?: string[];
  scale?: number;
}

const program = new Command();

program
  .name('fig2psd')
  .description(
    'Convert a fig2json output directory (canvas.json + images/) into per-layer Photoshop .psd files. ' +
      'One PSD is written per top-level layer per page, under <output>/<page>/<layer>.psd.',
  )
  .version('0.0.1')
  .argument('<input-dir>', 'Directory produced by fig2json, containing canvas.json and images/')
  .option('-o, --output <dir>', 'Output directory (default: <input-dir>/out). One PSD per top-level layer per page.')
  .option('-v, --verbose', 'Print per-layer node and layer counts to stderr')
  .option(
    '-s, --scale <n>',
    'Export at this uniform scale (e.g. 2 for 2× resolution). Default: 1.',
    (value) => {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--scale must be a positive number, got "${value}"`);
      }
      return n;
    },
  )
  .option(
    '--fonts <dir>',
    'Directory of .ttf/.otf/.woff to register before rasterising text. May be repeated.',
    (value, prev: string[] | undefined) => [...(prev ?? []), value],
  )
  .action(async (inputDir: string, options: CliOptions) => {
    const result = await run({
      inputDir,
      outputDir: options.output,
      verbose: options.verbose,
      fontDirs: options.fonts,
      scale: options.scale,
    });
    for (const f of result.files) console.log(f.path);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

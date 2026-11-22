/**
 * esbuild 打包：src/main.ts -> dist/ahub.js
 */
import { readFile, stat } from 'node:fs/promises';
import { build } from 'esbuild';

const outfile = 'dist/ahub.js';
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'));

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile,
  sourcemap: false,
  minify: true,
  keepNames: true,
  define: {
    __AHUB_VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __ahubCreateRequire } from 'node:module';",
      'const require = __ahubCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  legalComments: 'none',
  logLevel: 'info',
});

const { size } = await stat(outfile);
console.log(`esbuild: wrote ${outfile} (${(size / 1024).toFixed(1)} kB)`);

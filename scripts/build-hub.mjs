import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'src/hub/dist/main.mjs');
mkdirSync(dirname(outfile), { recursive: true });

// Browser-engine packages are loaded lazily (only for local backends) and are never bundled.
const external = ['playwright', 'playwright-core', 'chromium-bidi', 'electron', 'fsevents'];

await build({
  entryPoints: [resolve(root, 'src/hub/src/main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external,
  // CommonJS dependencies expect require/__dirname inside an ESM bundle.
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module';",
      "import { fileURLToPath as __fu } from 'node:url';",
      "import { dirname as __dn } from 'node:path';",
      'const require = __cr(import.meta.url);',
      'const __filename = __fu(import.meta.url);',
      'const __dirname = __dn(__filename);',
    ].join('\n'),
  },
  logLevel: 'info',
});

console.log(`Hub bundle written to ${outfile}`);

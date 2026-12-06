// Bundles the computer-server into dist/computer-server/{main.mjs,package.json}.
//   main.mjs      the whole server (esbuild); Playwright stays external and is installed next to it
//   package.json  the runtime dependencies only (what `npm install --omit=dev` must put next to main.mjs)
// Used by `npm run build:computer`, by src/computer-server/Dockerfile and by scripts/wsl-setup.ps1 (deploy).
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'dist/computer-server');
const outfile = resolve(outDir, 'main.mjs');
mkdirSync(outDir, { recursive: true });

const read = (relative) => JSON.parse(readFileSync(resolve(root, relative), 'utf8'));

// The Playwright version is pinned once for the workspaces; the desktop installer must install the same one.
const coreDependencies = read('src/computer-core/package.json').dependencies;
const playwrightVersion = coreDependencies.playwright;
const installScript = readFileSync(resolve(root, 'scripts/install-desktop.sh'), 'utf8');
const pinned = /PLAYWRIGHT_VERSION="\$\{PLAYWRIGHT_VERSION:-([^}]+)\}"/.exec(installScript)?.[1];
if (pinned !== playwrightVersion) {
  console.error(
    `scripts/install-desktop.sh installs Playwright ${pinned ?? '(unknown)'} but the workspaces use ${playwrightVersion}. Update PLAYWRIGHT_VERSION in the script.`,
  );
  process.exit(1);
}

// Browser engines are loaded lazily at runtime and are never bundled; the Azure SDKs are hosting-side only (the Hub).
const external = [
  'playwright',
  'playwright-core',
  'chromium-bidi',
  'electron',
  'fsevents',
  '@azure/containerapps-sandbox',
  '@azure/identity',
  '@modelcontextprotocol/sdk',
];

await build({
  entryPoints: [resolve(root, 'src/computer-server/src/main.ts')],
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

// Loaded at runtime through createRequire (extract.ts), so esbuild cannot bundle them: they are runtime dependencies.
const runtimeLibraries = ['jsdom', '@mozilla/readability', 'turndown'];

const runtime = {
  name: 'botdesk-computer-runtime',
  version: read('src/computer-server/package.json').version,
  private: true,
  type: 'module',
  description: 'Runtime dependencies of the bundled computer-server (main.mjs).',
  dependencies: {
    playwright: playwrightVersion,
    'playwright-core': playwrightVersion,
    ...Object.fromEntries(
      runtimeLibraries.map((name) => {
        const version = coreDependencies[name];
        if (!version) throw new Error(`${name} is not a dependency of @botdesk/computer-core.`);
        return [name, version];
      }),
    ),
  },
};
writeFileSync(resolve(outDir, 'package.json'), `${JSON.stringify(runtime, null, 2)}\n`);

console.log(`Computer-server bundle written to ${outfile}`);

// Bundles the computer-server into dist/computer-server/{main.mjs,package.json}.
//   main.mjs      the whole server (esbuild); Playwright stays external and is installed next to it
//   package.json  the runtime dependencies only (what `npm install --omit=dev` must put next to main.mjs)
// Used by `npm run build:computer`, by src/computer-server/Dockerfile and by scripts/wsl-setup.ps1 (deploy).
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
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

// Browser engines are loaded lazily at runtime and are never bundled; the Azure SDKs and the MCP client are hosting-side
// only (the Hub), so they stay external here and the check below rejects any static import of them.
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

const result = await build({
  entryPoints: [resolve(root, 'src/computer-server/src/main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  metafile: true,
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

// A static import of a package the runtime image does not install makes the server crash at start (ERR_MODULE_NOT_FOUND),
// so fail the build instead. Lazy `import()` calls are fine: they only run when that code path does.
const builtins = new Set(builtinModules);
const packageOf = (specifier) => (specifier.startsWith('@') ? specifier.split('/').slice(0, 2) : specifier.split('/').slice(0, 1)).join('/');
const undeclared = new Map();
for (const output of Object.values(result.metafile.outputs)) {
  for (const entry of output.imports) {
    if (!entry.external || entry.kind === 'dynamic-import') continue;
    const name = packageOf(entry.path);
    if (entry.path.startsWith('node:') || builtins.has(entry.path) || builtins.has(name)) continue;
    if (!(name in runtime.dependencies)) undeclared.set(name, entry.path);
  }
}
if (undeclared.size > 0) {
  console.error(
    [
      'The computer-server bundle statically imports packages the runtime image does not install:',
      ...[...undeclared].map(([name, path]) => `  - ${name} (${path})`),
      'Import the in-process engine from "@botdesk/computer-core/local" instead of the package root (the root re-exports the',
      'hosting-side backends), or add the package to the runtime dependencies in scripts/build-computer-server.mjs.',
    ].join('\n'),
  );
  process.exit(1);
}

writeFileSync(resolve(outDir, 'package.json'), `${JSON.stringify(runtime, null, 2)}\n`);

console.log(`Computer-server bundle written to ${outfile}`);

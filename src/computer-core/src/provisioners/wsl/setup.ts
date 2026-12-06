/**
 * Creating and preparing the dedicated BotDesk WSL2 distro: install (or import) Ubuntu 24.04 under a new name,
 * harden it, run `scripts/install-desktop.sh` (the same script the Docker image uses), deploy the server bundle.
 * Every step is idempotent and reports progress through `onProgress`.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { BotdeskError } from '@botdesk/shared';
import { assertManagedDistroName, helpMentionsInstallName } from './distro';
import type { WslDistro } from './distro';

export const OFFICIAL_UBUNTU_2404_ROOTFS =
  'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz';

export const INSTALL_ROOT = '/opt/botdesk';
export const COMPUTER_DIR = `${INSTALL_ROOT}/computer`;
export const BOT_USER = 'bot';
export const WORKSPACE_DIR = '/workspace';
export const DATA_DIR = '/var/lib/botdesk';

/**
 * /etc/wsl.conf for the dedicated distro. The computer must not reach the Windows host: no drive mounts, no
 * Windows interop, no Windows PATH. systemd stays off (no cloud-init, snapd or timers in a throwaway computer).
 * The boot command puts a writable tmpfs over /tmp/.X11-unix, which WSLg mounts read-only (Xvfb needs to create its socket there).
 */
export function wslConf(options: { defaultUser?: string; hostname?: string } = {}): string {
  const lines = [
    '[boot]',
    'systemd=false',
    'command=mkdir -p /tmp/.X11-unix && mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /tmp/.X11-unix',
    '',
    '[automount]',
    'enabled=false',
    'mountFsTab=false',
    '',
    '[interop]',
    'enabled=false',
    'appendWindowsPath=false',
    '',
    '[network]',
    `hostname=${options.hostname ?? 'botdesk-computer'}`,
    'generateHosts=true',
  ];
  if (options.defaultUser) lines.push('', '[user]', `default=${options.defaultUser}`);
  return `${lines.join('\n')}\n`;
}

export interface SetupOptions {
  distro: WslDistro;
  baseDistro: string;
  /** Windows folder that holds the distro's virtual disk. */
  installDir: string;
  rootfsUrl: string;
  forceImport?: boolean;
  /** Folder for the cached rootfs download. */
  downloadDir: string;
  /** Path of `scripts/install-desktop.sh` on Windows. */
  installScriptPath: string;
  /** Folder with `main.mjs` and `package.json` (the output of `npm run build:computer`). Optional. */
  bundleDir?: string;
  installLibreOffice?: boolean;
  installTestTools?: boolean;
  /** Re-run install-desktop.sh even when it already ran. */
  reinstall?: boolean;
  fetch?: typeof fetch;
  onProgress?: (message: string) => void;
}

export interface SetupResult {
  created: 'existing' | 'install' | 'import';
  installedDesktop: boolean;
  deployedBundle: boolean;
}

const note = (options: { onProgress?: (message: string) => void }, message: string): void => options.onProgress?.(message);

async function sha256File(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/** Downloads `url` to `dest` (kept between runs) and verifies it against the SHA256SUMS file next to it. */
export async function downloadRootfs(
  url: string,
  dest: string,
  options: { fetch?: typeof fetch; onProgress?: (message: string) => void } = {},
): Promise<void> {
  const doFetch = options.fetch ?? fetch;
  const fileName = path.basename(new URL(url).pathname);
  let expected: string | undefined;
  try {
    const sums = await doFetch(new URL('SHA256SUMS', url));
    if (sums.ok) {
      const line = (await sums.text()).split(/\r?\n/).find((l) => l.trim().endsWith(`*${fileName}`) || l.trim().endsWith(` ${fileName}`));
      expected = line?.trim().split(/\s+/)[0]?.toLowerCase();
    }
  } catch {
    expected = undefined;
  }
  try {
    const existing = await stat(dest);
    if (existing.size > 0 && (!expected || (await sha256File(dest)) === expected)) {
      note(options, `using the cached download ${dest}`);
      return;
    }
  } catch {
    /* not downloaded yet */
  }
  await mkdir(path.dirname(dest), { recursive: true });
  note(options, `downloading ${url}`);
  const response = await doFetch(url);
  if (!response.ok || !response.body) {
    throw new BotdeskError('computer_unavailable', `Downloading ${url} failed (HTTP ${response.status}).`, 503);
  }
  const total = Number(response.headers.get('content-length') ?? 0);
  const partial = `${dest}.partial`;
  let received = 0;
  let lastReport = 0;
  const source = Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>);
  source.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received - lastReport > 25 * 1024 * 1024) {
      lastReport = received;
      note(options, `downloaded ${Math.round(received / 1024 / 1024)} MB${total ? ` of ${Math.round(total / 1024 / 1024)} MB` : ''}`);
    }
  });
  await pipeline(source, createWriteStream(partial));
  if (expected) {
    const actual = await sha256File(partial);
    if (actual !== expected) {
      await rm(partial, { force: true });
      throw new BotdeskError('internal', `The downloaded rootfs does not match its published SHA-256 (${actual} != ${expected}).`, 500);
    }
    note(options, 'SHA-256 verified');
  }
  await rename(partial, dest);
}

/** Creates the distro when it does not exist. Never touches other distros. */
export async function createDistro(options: SetupOptions): Promise<'existing' | 'install' | 'import'> {
  const { distro } = options;
  assertManagedDistroName(distro.name);
  if (await distro.exists()) return 'existing';
  const before = (await distro.list()).map((d) => d.name);
  await mkdir(options.installDir, { recursive: true });

  const verifyUntouched = async (): Promise<void> => {
    const after = (await distro.list()).map((d) => d.name);
    const lost = before.filter((name) => !after.includes(name));
    if (lost.length > 0) {
      throw new BotdeskError('internal', `Unexpected: WSL distros disappeared during setup (${lost.join(', ')}). Stopping.`, 500);
    }
  };

  if (!options.forceImport) {
    const help = await distro.runner.run(['--help'], { timeoutMs: 30_000 });
    if (helpMentionsInstallName(help.stdout)) {
      for (const webDownload of [false, true]) {
        note(options, `wsl --install ${options.baseDistro} as "${distro.name}"${webDownload ? ' (web download)' : ''}`);
        const args = [
          '--install',
          '--no-launch',
          '--distribution',
          options.baseDistro,
          '--name',
          distro.name,
          '--location',
          options.installDir,
          ...(webDownload ? ['--web-download'] : []),
        ];
        const result = await distro.runner.run(args, {
          timeoutMs: 60 * 60 * 1000,
          onLine: (line) => note(options, `wsl: ${line}`),
        });
        await verifyUntouched();
        if (result.code === 0 && (await distro.exists())) return 'install';
        note(options, `wsl --install did not create the distro (exit ${result.code}); ${webDownload ? 'falling back to import' : 'retrying with --web-download'}`);
      }
    } else {
      note(options, 'this WSL does not support "wsl --install --name"; importing the official rootfs instead');
    }
  }

  const rootfs = path.join(options.downloadDir, path.basename(new URL(options.rootfsUrl).pathname));
  await downloadRootfs(options.rootfsUrl, rootfs, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.onProgress ? { onProgress: options.onProgress } : {}) });
  note(options, `wsl --import ${distro.name}`);
  const imported = await distro.runner.run(['--import', distro.name, options.installDir, rootfs, '--version', '2'], {
    timeoutMs: 30 * 60 * 1000,
    onLine: (line) => note(options, `wsl: ${line}`),
  });
  await verifyUntouched();
  if (imported.code !== 0 || !(await distro.exists())) {
    throw new BotdeskError('internal', `wsl --import failed: ${imported.stderr.trim() || imported.stdout.trim()}`, 500);
  }
  return 'import';
}

/** Writes /etc/wsl.conf; restarts the distro when it changed so the new settings apply. */
export async function applyWslConf(distro: WslDistro, content: string, onProgress?: (m: string) => void): Promise<boolean> {
  const current = await distro.exec(['cat', '/etc/wsl.conf'], { user: 'root', timeoutMs: 60_000 });
  if (current.code === 0 && current.stdout.replace(/\r/g, '') === content) return false;
  await distro.writeFile('/etc/wsl.conf', new TextEncoder().encode(content), { user: 'root' });
  onProgress?.('wrote /etc/wsl.conf; restarting the distro to apply it');
  await distro.terminate();
  return true;
}

export async function isDesktopInstalled(distro: WslDistro): Promise<boolean> {
  return distro.fileExists(`${INSTALL_ROOT}/installed.json`);
}

/** Runs scripts/install-desktop.sh inside the distro as root (apt, Node, Playwright + Chromium, the bot user). */
export async function installDesktop(options: SetupOptions): Promise<void> {
  const { distro } = options;
  const script = (await readFile(options.installScriptPath, 'utf8')).replace(/\r\n/g, '\n');
  const settings = [
    ...(options.installLibreOffice ? ['INSTALL_LIBREOFFICE=1'] : []),
    ...(options.installTestTools ? ['INSTALL_TEST_TOOLS=1'] : []),
  ];
  const prefix = settings.length > 0 ? `export ${settings.join(' ')}\n` : '';
  note(options, 'running install-desktop.sh in the distro (apt packages, Node.js, Playwright + Chromium); this takes several minutes');
  const result = await distro.script(`${prefix}${script}`, {
    user: 'root',
    timeoutMs: 90 * 60 * 1000,
    onLine: (line) => note(options, `install: ${line}`),
  });
  if (result.code !== 0 || !(await isDesktopInstalled(distro))) {
    const tail = result.stderr.trim().split(/\r?\n/).slice(-8).join('\n');
    throw new BotdeskError('internal', `install-desktop.sh failed (exit ${result.code}).\n${tail}`, 500);
  }
}

/**
 * Copies the server bundle (main.mjs + package.json) into the distro and installs its runtime dependencies.
 * A missing bundle is an error when `required` (explicit deploy) and a skipped step otherwise (first-time setup).
 */
export async function deployBundle(
  options: Pick<SetupOptions, 'distro' | 'bundleDir' | 'onProgress'> & { required?: boolean },
): Promise<boolean> {
  const { distro, bundleDir } = options;
  if (!bundleDir) return false;
  const main = path.join(bundleDir, 'main.mjs');
  const pkg = path.join(bundleDir, 'package.json');
  let mainBytes: Buffer;
  let pkgBytes: Buffer;
  try {
    mainBytes = await readFile(main);
    pkgBytes = await readFile(pkg);
  } catch {
    if (options.required === false) {
      note(options, `no server bundle in ${bundleDir} yet (run "npm run build:computer", then deploy); skipping`);
      return false;
    }
    throw new BotdeskError('not_found', `The computer-server bundle was not found in ${bundleDir}. Run "npm run build:computer" first.`, 404);
  }
  const mainHash = createHash('sha256').update(mainBytes).digest('hex');
  const pkgHash = createHash('sha256').update(pkgBytes).digest('hex');
  const remoteMain = await distro.sha256(`${COMPUTER_DIR}/main.mjs`);
  const remotePkg = await distro.sha256(`${COMPUTER_DIR}/package.json`);
  if (remoteMain === mainHash && remotePkg === pkgHash) {
    note(options, 'the server bundle in the distro is up to date');
    return false;
  }
  note(options, `deploying the server bundle (${Math.round(mainBytes.length / 1024)} KB) to ${COMPUTER_DIR}`);
  await distro.writeFile(`${COMPUTER_DIR}/package.json`, pkgBytes, { user: 'root' });
  await distro.writeFile(`${COMPUTER_DIR}/main.mjs`, mainBytes, { user: 'root' });
  if ((await distro.sha256(`${COMPUTER_DIR}/main.mjs`)) !== mainHash) {
    throw new BotdeskError('internal', 'The bundle copied into the distro does not match the local file (hash mismatch).', 500);
  }
  if (remotePkg !== pkgHash) {
    note(options, 'npm install of the server runtime dependencies');
    const install = await distro.exec(['sh', '-c', `cd ${COMPUTER_DIR} && npm install --omit=dev --no-audit --no-fund && chmod -R a+rX ${COMPUTER_DIR}`], {
      user: 'root',
      timeoutMs: 20 * 60 * 1000,
      onLine: (line) => note(options, `npm: ${line}`),
    });
    if (install.code !== 0) {
      throw new BotdeskError('internal', `npm install in the distro failed: ${install.stderr.trim().split(/\r?\n/).slice(-6).join('\n')}`, 500);
    }
  }
  return true;
}

/** Full idempotent setup: create, harden, install the desktop, deploy the bundle, make `bot` the default user. */
export async function ensureDistro(options: SetupOptions): Promise<SetupResult> {
  const { distro } = options;
  note(options, `ensuring the dedicated distro "${distro.name}"`);
  const created = await createDistro(options);
  note(options, created === 'existing' ? 'the distro already exists' : `created the distro (${created})`);

  const installedBefore = await isDesktopInstalled(distro);
  await applyWslConf(
    distro,
    wslConf({ hostname: distro.name, ...(installedBefore ? { defaultUser: BOT_USER } : {}) }),
    options.onProgress,
  );

  let installedDesktop = false;
  if (options.reinstall || !installedBefore) {
    await installDesktop(options);
    installedDesktop = true;
  } else {
    note(options, 'the Linux desktop is already installed');
  }

  const deployedBundle = await deployBundle({
    distro,
    ...(options.bundleDir ? { bundleDir: options.bundleDir } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    required: false,
  });
  await applyWslConf(distro, wslConf({ hostname: distro.name, defaultUser: BOT_USER }), options.onProgress);
  return { created, installedDesktop, deployedBundle };
}

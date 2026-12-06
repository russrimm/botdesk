/**
 * `WslProvisioner`: runs the computer-server in a DEDICATED WSL2 distro (`botdesk-computer`) and reaches it on
 * `http://127.0.0.1:<port>` through WSL2 localhost forwarding. It never touches any other distro.
 *
 * Lifecycle
 *   ensure()  create/harden the distro, run scripts/install-desktop.sh, deploy the server bundle (idempotent, slow once)
 *   start()   start the supervisor (Xvfb, openbox, server) as a long-lived `wsl.exe` child, wait for /health
 *   stop()    SIGTERM the supervisor through its pid file, optionally terminate the distro
 *   reset()   unregister and recreate the distro (destructive: needs `confirm: true`)
 * The bearer token is generated once, kept in `<stateDir>/<distro>.token` and handed to the supervisor through the
 * environment (WSLENV), never on a command line.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotdeskError } from '@botdesk/shared';
import { createFetchTransport } from '../../remote/transport';
import type { Transport } from '../../remote/transport';
import type { ComputerProvisioner, ProvisionResult, ProvisionerStatus, ResetOptions } from '../types';
import { DEFAULT_DISTRO_NAME, WslDistro, assertManagedDistroName } from './distro';
import { NodeWslRunner } from './runner';
import type { WslChild, WslRunner } from './runner';
import {
  BOT_USER,
  COMPUTER_DIR,
  DATA_DIR,
  OFFICIAL_UBUNTU_2404_ROOTFS,
  WORKSPACE_DIR,
  deployBundle,
  ensureDistro,
  isDesktopInstalled,
} from './setup';
import type { SetupResult } from './setup';

export interface WslProvisionerOptions {
  /** Default `botdesk-computer`. Must start with `botdesk-`. */
  distroName?: string;
  /** Distro to install under the new name. Default `Ubuntu-24.04`. */
  baseDistro?: string;
  /** Windows folder for the distro's disk. Default `<stateDir>/<distroName>`. */
  installDir?: string;
  /** Official Ubuntu 24.04 WSL rootfs, used when `wsl --install --name` is unavailable. */
  rootfsUrl?: string;
  /** Skip `wsl --install` and import the rootfs. */
  forceImport?: boolean;
  /** Where the token and the rootfs download live. Default `%LOCALAPPDATA%\botdesk\wsl` (or `$BOTDESK_HOME/wsl`). */
  stateDir?: string;
  /** Repository root (for scripts/ and dist/). Default: found by walking up from this file. */
  repoRoot?: string;
  installScriptPath?: string;
  /** Folder with the built server bundle. Default `<repoRoot>/dist/computer-server`. */
  bundleDir?: string;
  /** Port on Windows `127.0.0.1` (the server listens on the same port inside the distro). Default 18080. */
  port?: number;
  /** Fixed bearer token; default: generated once and stored in `stateDir`. */
  token?: string;
  /** Start x11vnc + noVNC for human debugging (VNC on 5900, noVNC on 6080, loopback only). */
  enableVnc?: boolean;
  /** Run the browser headless instead of headed on the Xvfb display. */
  headlessBrowser?: boolean;
  /** Extra non-secret environment for the server (`NAME=value`). */
  extraEnv?: Record<string, string>;
  installLibreOffice?: boolean;
  installTestTools?: boolean;
  /** `start()` runs `ensure()` first when the distro is missing. Default false: setup is explicit and slow. */
  autoSetup?: boolean;
  /** Also `wsl --terminate` the distro on `stop()` (frees its memory). Default false. */
  terminateOnStop?: boolean;
  /** How long `start()` waits for /health. Default 120000. */
  readyTimeoutMs?: number;
  runner?: WslRunner;
  fetch?: typeof fetch;
  /** Supervisor output and progress lines. */
  onLog?: (line: string) => void;
}

const DEFAULT_PORT = 18080;
const SERVER_ENTRY = `${COMPUTER_DIR}/main.mjs`;
const PID_FILE = `${DATA_DIR}/computer-server.pid`;

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 12; depth++) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string };
      if (manifest.name === 'botdesk') return dir;
    } catch {
      /* keep climbing */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export function defaultStateDir(): string {
  const home = process.env.BOTDESK_HOME;
  if (home) return path.join(home, 'wsl');
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'botdesk', 'wsl');
}

async function readOrCreateToken(file: string): Promise<string> {
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    if (existing.length >= 24) return existing;
  } catch {
    /* first run */
  }
  const token = randomBytes(32).toString('base64url');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  return token;
}

export class WslProvisioner implements ComputerProvisioner {
  readonly kind = 'local-linux-desktop' as const;
  readonly distro: WslDistro;
  readonly port: number;

  private readonly options: WslProvisionerOptions;
  private readonly runner: WslRunner;
  private readonly stateDir: string;
  private readonly repoRoot: string;
  private readonly doFetch: typeof fetch;
  private token: string | undefined;
  private child: WslChild | undefined;
  private starting: Promise<ProvisionResult> | undefined;
  private readonly recent: string[] = [];

  constructor(options: WslProvisionerOptions = {}) {
    this.options = options;
    const name = options.distroName ?? DEFAULT_DISTRO_NAME;
    assertManagedDistroName(name);
    this.runner = options.runner ?? new NodeWslRunner();
    this.distro = new WslDistro(this.runner, name);
    this.port = options.port ?? DEFAULT_PORT;
    this.stateDir = options.stateDir ?? defaultStateDir();
    this.repoRoot = options.repoRoot ?? findRepoRoot();
    this.doFetch = options.fetch ?? fetch;
    this.token = options.token;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** The last supervisor output lines (for diagnostics). Never contains the token. */
  recentLog(): string[] {
    return [...this.recent];
  }

  private log(line: string): void {
    this.recent.push(line);
    if (this.recent.length > 200) this.recent.shift();
    this.options.onLog?.(line);
  }

  private async getToken(): Promise<string> {
    if (!this.token) this.token = await readOrCreateToken(path.join(this.stateDir, `${this.distro.name}.token`));
    return this.token;
  }

  private async transport(): Promise<Transport> {
    const token = await this.getToken();
    return createFetchTransport({
      baseUrl: this.baseUrl,
      headers: { authorization: `Bearer ${token}` },
      fetch: this.doFetch,
      retries: 2,
      timeoutMs: 60_000,
    });
  }

  private resource(): Record<string, string> {
    return { distro: this.distro.name, url: this.baseUrl, port: String(this.port) };
  }

  /** Idempotent: creates and prepares the distro. Slow the first time (downloads, apt, Chromium). */
  async ensure(): Promise<SetupResult> {
    const installDir = this.options.installDir ?? path.join(this.stateDir, this.distro.name);
    const bundleDir = this.options.bundleDir ?? path.join(this.repoRoot, 'dist', 'computer-server');
    const installScriptPath = this.options.installScriptPath ?? path.join(this.repoRoot, 'scripts', 'install-desktop.sh');
    return ensureDistro({
      distro: this.distro,
      baseDistro: this.options.baseDistro ?? 'Ubuntu-24.04',
      installDir,
      rootfsUrl: this.options.rootfsUrl ?? OFFICIAL_UBUNTU_2404_ROOTFS,
      ...(this.options.forceImport ? { forceImport: true } : {}),
      downloadDir: path.join(this.stateDir, 'downloads'),
      installScriptPath,
      bundleDir,
      ...(this.options.installLibreOffice ? { installLibreOffice: true } : {}),
      ...(this.options.installTestTools ? { installTestTools: true } : {}),
      fetch: this.doFetch,
      onProgress: (message) => this.log(message),
    });
  }

  /** Copies a newly built server bundle into the distro (no apt, no Chromium). */
  async deploy(): Promise<boolean> {
    const bundleDir = this.options.bundleDir ?? path.join(this.repoRoot, 'dist', 'computer-server');
    return deployBundle({ distro: this.distro, bundleDir, required: true, onProgress: (message) => this.log(message) });
  }

  start(): Promise<ProvisionResult> {
    this.starting ??= this.doStart().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async healthy(): Promise<boolean> {
    try {
      const response = await this.doFetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** 200 when the server on the port accepts our token; 401/403 when it belongs to another token. */
  private async authStatus(): Promise<number> {
    try {
      const token = await this.getToken();
      const response = await this.doFetch(`${this.baseUrl}/v1/status`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
      return response.status;
    } catch {
      return 0;
    }
  }

  private async doStart(): Promise<ProvisionResult> {
    if (!(await this.distro.exists())) {
      if (!this.options.autoSetup) {
        throw new BotdeskError(
          'computer_unavailable',
          `The dedicated WSL distro "${this.distro.name}" is not installed. Run scripts\\wsl-setup.ps1 once (it downloads Ubuntu and installs the desktop).`,
          503,
        );
      }
      await this.ensure();
    } else if (!(await isDesktopInstalled(this.distro))) {
      if (!this.options.autoSetup) {
        throw new BotdeskError(
          'computer_unavailable',
          `The WSL distro "${this.distro.name}" exists but the Linux desktop is not installed. Run scripts\\wsl-setup.ps1.`,
          503,
        );
      }
      await this.ensure();
    }

    // Reuse a supervisor that already runs with our token (for example after a Hub restart).
    if (await this.healthy()) {
      const status = await this.authStatus();
      if (status === 200) {
        this.log(`reusing the running computer-server on port ${this.port}`);
        return { transport: await this.transport(), resource: { ...this.resource(), reused: 'true' } };
      }
      if (status === 401 || status === 403) {
        this.log('a computer-server with a different token is running; restarting it');
        await this.killSupervisor();
      } else {
        throw new BotdeskError(
          'computer_unavailable',
          `Port ${this.port} on this machine answers /health but is not our computer-server. Choose another port.`,
          503,
        );
      }
    }

    await this.spawnSupervisor();
    await this.waitReady();
    return { transport: await this.transport(), resource: this.resource() };
  }

  private serverEnv(): string[] {
    const env: Record<string, string> = {
      COMPUTER_PORT: String(this.port),
      COMPUTER_HOST: '127.0.0.1',
      DISPLAY: ':99',
      DATA_DIR,
      WORKSPACE_DIR,
      PLAYWRIGHT_BROWSERS_PATH: '/opt/botdesk/browsers',
      ENABLE_VNC: this.options.enableVnc ? '1' : '0',
      BROWSER_HEADLESS: this.options.headlessBrowser ? '1' : '0',
      PID_FILE,
      LOG_LEVEL: process.env.COMPUTER_LOG_LEVEL ?? 'info',
      ...(this.options.extraEnv ?? {}),
    };
    return Object.entries(env).map(([key, value]) => `${key}=${value}`);
  }

  private async spawnSupervisor(): Promise<void> {
    const token = await this.getToken();
    const args = this.distro.execArgs(['/usr/bin/env', ...this.serverEnv(), '/usr/local/bin/node', SERVER_ENTRY], {
      user: BOT_USER,
      cwd: WORKSPACE_DIR,
    });
    this.log(`starting the supervisor in ${this.distro.name} on port ${this.port}`);
    this.child = this.runner.spawn(args, {
      // WSLENV forwards COMPUTER_TOKEN into Linux without putting it on a command line.
      env: { COMPUTER_TOKEN: token, WSLENV: 'COMPUTER_TOKEN/u' },
      onLine: (line, stream) => this.log(`[${stream}] ${line}`),
    });
    void this.child.exited.then(({ code }) => {
      this.log(`the supervisor process ended (exit ${String(code)})`);
      this.child = undefined;
    });
  }

  private async waitReady(): Promise<void> {
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? 120_000);
    for (;;) {
      if (await this.healthy()) {
        if ((await this.authStatus()) === 200) return;
      }
      if (!this.child) {
        throw new BotdeskError(
          'computer_unavailable',
          `The computer-server stopped while starting. Last output:\n${this.recent.slice(-10).join('\n')}`,
          503,
        );
      }
      if (Date.now() > deadline) {
        await this.killSupervisor();
        throw new BotdeskError(
          'computer_unavailable',
          `The computer-server did not become healthy on port ${this.port} in time. Last output:\n${this.recent.slice(-10).join('\n')}`,
          503,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** SIGTERM through the pid file, then SIGKILL after 10 s. */
  private async killSupervisor(): Promise<void> {
    const script = [
      `pid=$(cat ${PID_FILE} 2>/dev/null) || exit 0`,
      '[ -n "$pid" ] || exit 0',
      'kill -TERM "$pid" 2>/dev/null || exit 0',
      'i=0',
      'while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i+1)); done',
      'kill -KILL "$pid" 2>/dev/null || true',
      'exit 0',
    ].join('\n');
    await this.distro.exec(['sh', '-s'], { user: BOT_USER, input: script, timeoutMs: 30_000 });
    const child = this.child;
    if (child) {
      await Promise.race([child.exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (this.child) this.child.kill();
    }
  }

  async stop(_opts?: { suspend?: boolean }): Promise<void> {
    if (!(await this.distro.exists())) return;
    await this.killSupervisor();
    this.child = undefined;
    if (this.options.terminateOnStop) await this.distro.terminate();
  }

  async status(): Promise<ProvisionerStatus> {
    const info = await this.distro.info();
    if (!info) return { state: 'stopped', detail: `The WSL distro "${this.distro.name}" is not installed.`, resource: this.resource() };
    if (this.starting) return { state: 'starting', resource: this.resource() };
    if (await this.healthy()) return { state: 'running', resource: this.resource() };
    return { state: 'stopped', detail: `The distro is ${info.state}; the computer-server is not running.`, resource: this.resource() };
  }

  /** Unregisters the distro. Its disk is deleted. Requires `confirm: true`. */
  async remove(opts: ResetOptions): Promise<void> {
    if (!opts?.confirm) {
      throw new BotdeskError('bad_request', 'Removing the distro deletes its disk. Pass { confirm: true }.', 400);
    }
    await this.stop();
    if (await this.distro.exists()) {
      await this.distro.terminate();
      await this.distro.unregister();
    }
  }

  /** Recreates the distro from scratch (installed packages and files are dropped). Requires `confirm: true`. */
  async reset(opts: ResetOptions): Promise<ProvisionResult> {
    if (!opts?.confirm) {
      throw new BotdeskError('bad_request', 'Resetting the computer deletes its disk. Pass { confirm: true }.', 400);
    }
    await this.remove(opts);
    await this.ensure();
    return this.start();
  }
}

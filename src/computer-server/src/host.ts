/** Builds the `LinuxDesktopComputer` from a `ServerConfig`: directories, the embedded Chromium, the desktop driver, the shell. */
import { lstatSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { LocalChromiumComputer, WorkspaceFs } from '@botdesk/computer-core/local';
import type { Computer } from '@botdesk/shared';
import type { ServerConfig } from './config';
import { XdotoolDriver } from './desktop/xdotool-driver';
import type { DesktopDriver } from './desktop/driver';
import { ExecRunner } from './exec';
import { LinuxDesktopComputer } from './linux-desktop-computer';
import { trustLocalCertificatesInChromium } from './trust-store';

export const SERVER_VERSION = '0.1.0';

/** One JSON line on stdout, like the supervisor's log; a closed pipe must never take the computer down. */
function logLine(level: 'info' | 'warn', message: string): void {
  try {
    process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), component: 'trust-store', msg: message })}\n`);
  } catch {
    /* dropped */
  }
}

/** Before each browser start: let Chromium trust the CAs the platform installed (see trust-store.ts). */
async function trustPlatformCertificates(): Promise<void> {
  const { imported, warning } = await trustLocalCertificatesInChromium();
  if (warning) logLine('warn', warning);
  else if (imported > 0) logLine('info', `the browser now trusts ${imported} locally installed CA certificate(s)`);
}

/** Chromium switches the containers need; user-provided `BROWSER_ARGS` come after and win. */
export function defaultBrowserArgs(): string[] {
  return process.platform === 'linux' ? ['--disable-dev-shm-usage', '--disable-gpu', '--password-store=basic'] : [];
}

/**
 * Creates the data and workspace directories. When the workspace lives elsewhere than `<dataDir>/workspace` (the
 * Linux layout: `/workspace`), `<dataDir>/workspace` becomes a link to it so the browser's downloads land there too.
 * Returns the directory the browser engine will treat as its data dir.
 */
export function prepareDirectories(config: Pick<ServerConfig, 'dataDir' | 'workspaceDir'>): { dataDir: string; workspaceDir: string } {
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.workspaceDir, { recursive: true });
  const link = path.join(config.dataDir, 'workspace');
  if (path.resolve(link) === path.resolve(config.workspaceDir)) return { dataDir: config.dataDir, workspaceDir: config.workspaceDir };
  try {
    lstatSync(link);
    // Something is already there (a link from an earlier run, or a real folder): keep it.
  } catch {
    symlinkSync(config.workspaceDir, link, 'dir');
  }
  return { dataDir: config.dataDir, workspaceDir: config.workspaceDir };
}

export interface HostOverrides {
  /** Replaces the embedded Chromium (tests). */
  browser?: Computer;
  /** Replaces the desktop driver (tests); `null` disables the desktop screen. */
  desktopDriver?: DesktopDriver | null;
  /** Pause after desktop actions. */
  desktopSettleMs?: number;
}

export function createHost(config: ServerConfig, overrides: HostOverrides = {}): LinuxDesktopComputer {
  const { dataDir } = prepareDirectories(config);
  const files = new WorkspaceFs(path.join(dataDir, 'workspace'));
  const hasDisplay = config.desktopEnabled;
  const headless = config.headless || (!hasDisplay && process.platform === 'linux');
  const browser: Computer =
    overrides.browser ??
    new LocalChromiumComputer({
      id: config.computerId,
      dataDir,
      headless,
      viewport: { width: config.displaySize.width, height: config.displaySize.height },
      launchArgs: [...defaultBrowserArgs(), ...config.browserArgs],
      allowPrivateHosts: config.allowPrivateHosts,
      maxScreens: config.maxScreens,
      beforeLaunch: trustPlatformCertificates,
      // The computer is an isolation boundary of its own; policy is enforced by the browser engine and the host's egress rules.
    });
  const driver: DesktopDriver | undefined =
    overrides.desktopDriver === null
      ? undefined
      : (overrides.desktopDriver ?? (hasDisplay ? new XdotoolDriver({ display: config.display, captureTool: config.desktopCapture }) : undefined));
  return new LinuxDesktopComputer({
    id: config.computerId,
    backend: config.backend,
    browser,
    browserHeadless: headless,
    ...(driver ? { desktop: { driver, ...(overrides.desktopSettleMs !== undefined ? { settleMs: overrides.desktopSettleMs } : {}) } } : {}),
    files,
    exec: new ExecRunner({ fs: files }),
    tmpDir: path.join(config.dataDir, 'tmp'),
    version: SERVER_VERSION,
    stateMode: config.stateMode,
  });
}

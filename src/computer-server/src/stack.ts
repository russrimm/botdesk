/** The Linux desktop the computer-server needs: Xvfb, openbox, and (for human debugging) x11vnc + noVNC. */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { chmodSync } from 'node:fs';
import path from 'node:path';
import type { ServerConfig } from './config';
import { spawnRunner } from './desktop/xdotool-driver';
import { killLeftovers } from './leftovers';
import type { Supervisor } from './supervisor';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function displayNumber(display: string): number | undefined {
  const match = /^[^:]*:(\d+)/.exec(display);
  return match ? Number(match[1]) : undefined;
}

/** A crashed Xvfb leaves its lock file and socket behind and the next one refuses to start; remove them when stale. */
export function cleanStaleXLock(display: string, log: (message: string) => void): void {
  const number = displayNumber(display);
  if (number === undefined) return;
  const lock = `/tmp/.X${number}-lock`;
  if (!existsSync(lock)) return;
  let alive = false;
  try {
    const pid = Number(readFileSync(lock, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 0);
      alive = true;
    }
  } catch (error) {
    alive = (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (alive) return;
  log(`removing the stale X lock for display ${display}`);
  rmSync(lock, { force: true });
  rmSync(`/tmp/.X11-unix/X${number}`, { force: true });
}

export async function displayReady(display: string): Promise<boolean> {
  const result = await spawnRunner('xdotool', ['getdisplaygeometry'], { env: { ...process.env, DISPLAY: display }, timeoutMs: 3000 });
  return result.code === 0;
}

export async function startDesktopStack(config: ServerConfig, supervisor: Supervisor, log: (message: string) => void): Promise<void> {
  const env = { ...process.env, DISPLAY: config.display };
  killLeftovers(log);
  cleanStaleXLock(config.display, log);
  const { width, height, depth } = config.displaySize;
  supervisor.add({
    name: 'xvfb',
    command: 'Xvfb',
    args: [config.display, '-screen', '0', `${width}x${height}x${depth}`, '-nolisten', 'tcp', '-noreset'],
    essential: true,
    // The keymap compiler complains about keysyms this xkeyboard-config does not know; Xvfb works fine regardless.
    quiet: /^(The XKEYBOARD keymap compiler|> Warning:|Errors from xkbcomp)/,
  });
  const deadline = Date.now() + 20_000;
  while (!(await displayReady(config.display))) {
    if (Date.now() > deadline) throw new Error(`The X display ${config.display} did not come up. Is Xvfb installed (scripts/install-desktop.sh)?`);
    await sleep(150);
  }
  // A plain background makes screenshots readable and shows that the display is alive.
  await spawnRunner('xsetroot', ['-solid', '#2b2f36'], { env, timeoutMs: 5000 });
  supervisor.add({
    name: 'openbox',
    command: 'openbox',
    args: ['--sm-disable'],
    env,
    // The Debian root menu is not installed (nothing right-clicks the desktop); openbox mentions it once at every start.
    quiet: /Unable to find a valid menu file/,
  });

  if (config.enableVnc) {
    const password = process.env.VNC_PASSWORD;
    const auth: string[] = [];
    if (password) {
      const file = path.join(config.dataDir, 'vnc.pass');
      await spawnRunner('x11vnc', ['-storepasswd', password, file], { timeoutMs: 5000 });
      chmodSync(file, 0o600);
      auth.push('-rfbauth', file);
    } else {
      auth.push('-nopw');
      log('VNC has no password (loopback only); set VNC_PASSWORD to require one');
    }
    supervisor.add({
      name: 'x11vnc',
      command: 'x11vnc',
      args: ['-display', config.display, '-forever', '-shared', '-localhost', '-noxdamage', '-quiet', '-rfbport', String(config.vncPort), ...auth],
      env,
    });
    supervisor.add({
      name: 'novnc',
      command: 'websockify',
      args: ['--web', '/usr/share/novnc', `127.0.0.1:${config.novncPort}`, `127.0.0.1:${config.vncPort}`],
      env,
    });
    log(`noVNC for humans: http://127.0.0.1:${config.novncPort}/vnc.html (loopback only)`);
  }
}

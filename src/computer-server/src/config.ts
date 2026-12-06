/**
 * Server configuration from the environment.
 *
 *   COMPUTER_PORT (then PORT, then 8080)  listen port           COMPUTER_HOST (0.0.0.0)  listen address
 *   COMPUTER_TOKEN                        bearer token; unset = open (the platform authenticates)
 *   DISPLAY (:99)                         X display             DISPLAY_SIZE (1280x800x24)  Xvfb screen
 *   DATA_DIR                              browser profile + server state  (/var/lib/botdesk on Linux)
 *   WORKSPACE_DIR                         files the bot may use (/workspace on Linux)
 *   BROWSER_HEADLESS (0)                  1 = headless Chromium instead of headed on the display
 *   DESKTOP_ENABLED (1 on Linux)          offer the `desktop` screen (xdotool)       DESKTOP_CAPTURE (auto|scrot|import|xwd)
 *   ENABLE_VNC (0), VNC_PORT (5900), NOVNC_PORT (6080)   x11vnc + noVNC for human debugging (loopback only)
 *   LOG_LEVEL (info)  PID_FILE  RUN_AS_USER (bot)  COMPUTER_BACKEND (local-linux-desktop)
 *   COMPUTER_STATE_MODE (persistent|suspendable|ephemeral)   what `capabilities.state` reports
 *   ALLOW_PRIVATE_HOSTS (comma list), BROWSER_ARGS (extra Chromium switches, space separated), MAX_SCREENS (20)
 */
import os from 'node:os';
import path from 'node:path';
import type { BackendKind, ComputerCapabilities } from '@botdesk/shared';

export interface ServerConfig {
  port: number;
  host: string;
  token: string | undefined;
  display: string;
  displaySize: { width: number; height: number; depth: number };
  dataDir: string;
  workspaceDir: string;
  headless: boolean;
  desktopEnabled: boolean;
  desktopCapture: 'auto' | 'scrot' | 'import' | 'xwd';
  enableVnc: boolean;
  vncPort: number;
  novncPort: number;
  logLevel: string;
  pidFile: string | undefined;
  runAsUser: string;
  backend: BackendKind;
  stateMode: ComputerCapabilities['state'];
  allowPrivateHosts: string[];
  browserArgs: string[];
  maxScreens: number;
  computerId: string;
}

type Env = Record<string, string | undefined>;

const truthy = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
};

function integer(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got "${value}").`);
  }
  return parsed;
}

export function parseDisplaySize(value: string): { width: number; height: number; depth: number } {
  const match = /^(\d{3,5})x(\d{3,5})(?:x(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error(`DISPLAY_SIZE must look like 1280x800x24 (got "${value}").`);
  return { width: Number(match[1]), height: Number(match[2]), depth: Number(match[3] ?? 24) };
}

export function loadConfig(env: Env = process.env): ServerConfig {
  const linux = process.platform === 'linux';
  const dataDir = path.resolve(env.DATA_DIR ?? (linux ? '/var/lib/botdesk' : path.join(os.homedir(), '.botdesk', 'computer')));
  const workspaceDir = path.resolve(env.WORKSPACE_DIR ?? (linux ? '/workspace' : path.join(dataDir, 'workspace')));
  const capture = (env.DESKTOP_CAPTURE ?? 'auto').trim().toLowerCase();
  if (!['auto', 'scrot', 'import', 'xwd'].includes(capture)) throw new Error(`DESKTOP_CAPTURE must be auto, scrot, import or xwd (got "${capture}").`);
  const stateMode = (env.COMPUTER_STATE_MODE ?? 'persistent').trim();
  if (!['persistent', 'suspendable', 'ephemeral'].includes(stateMode)) throw new Error(`COMPUTER_STATE_MODE must be persistent, suspendable or ephemeral (got "${stateMode}").`);
  // A blank COMPUTER_PORT (an empty `ENV` line, an unset template value) falls through to PORT like an unset one.
  const present = (value: string | undefined): boolean => value !== undefined && value.trim() !== '';
  const portName = present(env.COMPUTER_PORT) ? 'COMPUTER_PORT' : 'PORT';
  const portSource = present(env.COMPUTER_PORT) ? env.COMPUTER_PORT : env.PORT;
  return {
    port: integer(portSource, 8080, 0, 65535, portName),
    host: (env.COMPUTER_HOST ?? '0.0.0.0').trim(),
    token: env.COMPUTER_TOKEN && env.COMPUTER_TOKEN.trim() !== '' ? env.COMPUTER_TOKEN.trim() : undefined,
    display: (env.DISPLAY ?? ':99').trim(),
    displaySize: parseDisplaySize(env.DISPLAY_SIZE ?? '1280x800x24'),
    dataDir,
    workspaceDir,
    headless: truthy(env.BROWSER_HEADLESS, false),
    desktopEnabled: truthy(env.DESKTOP_ENABLED, linux),
    desktopCapture: capture as ServerConfig['desktopCapture'],
    enableVnc: truthy(env.ENABLE_VNC, false),
    vncPort: integer(env.VNC_PORT, 5900, 1, 65535, 'VNC_PORT'),
    novncPort: integer(env.NOVNC_PORT, 6080, 1, 65535, 'NOVNC_PORT'),
    logLevel: (env.LOG_LEVEL ?? 'info').trim(),
    pidFile: env.PID_FILE?.trim() || undefined,
    runAsUser: (env.RUN_AS_USER ?? 'bot').trim(),
    backend: (env.COMPUTER_BACKEND ?? 'local-linux-desktop') as BackendKind,
    stateMode: stateMode as ComputerCapabilities['state'],
    allowPrivateHosts: (env.ALLOW_PRIVATE_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    browserArgs: (env.BROWSER_ARGS ?? '').split(/\s+/).filter(Boolean),
    maxScreens: integer(env.MAX_SCREENS, 20, 1, 200, 'MAX_SCREENS'),
    computerId: (env.COMPUTER_ID ?? 'computer').trim(),
  };
}

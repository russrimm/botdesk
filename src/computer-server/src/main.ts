/**
 * computer-server entry point.
 *
 *   node main.mjs [supervise]   start the desktop (Xvfb, openbox, optional VNC), then the HTTP server   (default)
 *   node main.mjs serve         the HTTP server only (an X display is expected, or the desktop is unavailable)
 *   node main.mjs --version | --help
 *
 * Configuration is read from the environment (see config.ts). Started as root (container, sandbox) the process first
 * drops to the unprivileged `bot` user. SIGTERM/SIGINT shut everything down gracefully.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config';
import { SERVER_VERSION } from './host';
import { dropPrivileges } from './privileges';
import { startDesktopStack } from './stack';
import { startServer } from './start';
import { Supervisor } from './supervisor';

const USAGE = `computer-server ${SERVER_VERSION}
Usage: node main.mjs [supervise|serve] | --version | --help
Environment: COMPUTER_PORT (PORT, 8080), COMPUTER_HOST, COMPUTER_TOKEN, DISPLAY (:99), DISPLAY_SIZE, DATA_DIR, WORKSPACE_DIR,
BROWSER_HEADLESS, ENABLE_VNC, LOG_LEVEL, RUN_AS_USER. See src/computer-server/src/config.ts.`;

function log(level: 'info' | 'warn' | 'error', message: string): void {
  const line = JSON.stringify({ level, time: new Date().toISOString(), component: 'supervisor', msg: message });
  try {
    (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
  } catch {
    /* the reader of our output went away (a closed pipe must never take the computer down) */
  }
}

/** A closed stdout/stderr pipe (the process that started us died) raises EPIPE asynchronously; ignore it. */
function survivePipeClose(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', () => undefined);
  }
}

/** Playwright must find the browsers that scripts/install-desktop.sh installed. */
function defaultBrowserPath(): void {
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync('/opt/botdesk/browsers')) process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/botdesk/browsers';
}

export async function main(argv: string[]): Promise<number> {
  const command = argv[0] ?? 'supervise';
  if (command === '--version' || command === 'version') {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return 0;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command !== 'supervise' && command !== 'serve') {
    process.stderr.write(`unknown command "${command}"\n${USAGE}\n`);
    return 2;
  }

  const config = loadConfig();
  survivePipeClose();
  defaultBrowserPath();
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.workspaceDir, { recursive: true });
  dropPrivileges(config.runAsUser, [config.dataDir, config.workspaceDir], (message) => log('info', message));

  const supervisor = new Supervisor({
    log,
    onFatal: (name) => {
      log('error', `essential process ${name} cannot be kept running; shutting down so the host restarts the computer`);
      void shutdown(1);
    },
  });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let shuttingDown = false;
  let exitCode = 0;
  let finished: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });

  async function shutdown(code: number): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    exitCode = code;
    log('info', 'shutting down');
    try {
      await server?.close();
    } catch (error) {
      log('warn', `closing the server failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await supervisor.stop();
    if (config.pidFile) rmSync(config.pidFile, { force: true });
    finished();
  }

  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));
  process.on('uncaughtException', (error) => {
    log('error', `uncaught exception: ${error.message}`);
    void shutdown(1);
  });
  process.on('unhandledRejection', (reason) => {
    log('warn', `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });

  try {
    if (command === 'supervise' && process.platform === 'linux' && config.desktopEnabled) {
      await startDesktopStack(config, supervisor, (message) => log('info', message));
    }
    server = await startServer(config);
    if (config.pidFile) {
      mkdirSync(path.dirname(config.pidFile), { recursive: true });
      writeFileSync(config.pidFile, `${process.pid}\n`);
    }
    log('info', `computer-server ${SERVER_VERSION} listening on ${config.host}:${server.port} (${config.token ? 'token required' : 'open: the platform authenticates'}, display ${config.display}, ${config.headless ? 'headless' : 'headed'} browser)`);
  } catch (error) {
    log('error', `startup failed: ${error instanceof Error ? error.message : String(error)}`);
    await shutdown(1);
  }
  await done;
  return exitCode;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && path.resolve(fileURLToPath(import.meta.url)) === entry) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      log('error', error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}

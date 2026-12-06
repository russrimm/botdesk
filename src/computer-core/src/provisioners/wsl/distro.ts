/**
 * One WSL distribution, addressed by name. Every operation goes through an injectable `WslRunner`.
 *
 * Safety: only distros named `botdesk-*` can be created, terminated or unregistered here. The machine's own
 * distros (`Ubuntu-24.04`, `PCMClawUbuntu`, ...) are never touched by this code.
 */
import { BotdeskError } from '@botdesk/shared';
import type { WslRunOptions, WslRunResult, WslRunner } from './runner';

export const DEFAULT_DISTRO_NAME = 'botdesk-computer';
const MANAGED_NAME = /^botdesk-[a-z0-9][a-z0-9-]{0,40}$/;

export function assertManagedDistroName(name: string): void {
  if (!MANAGED_NAME.test(name)) {
    throw new BotdeskError(
      'bad_request',
      `"${name}" is not a BotDesk-managed distro name. Managed distros are named botdesk-<name> (for example ${DEFAULT_DISTRO_NAME}); other distros are never touched.`,
      400,
    );
  }
}

export interface DistroInfo {
  name: string;
  state: string;
  version: number;
  isDefault: boolean;
}

/** Parses the table printed by `wsl --list --verbose`. */
export function parseDistroList(output: string): DistroInfo[] {
  const result: DistroInfo[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const match = /^(\*?)\s*([^\s]+)\s+(Running|Stopped|Installing|Uninstalling|Converting|[A-Za-z]+)\s+(\d)\s*$/.exec(raw.trimEnd());
    if (!match || match[2] === 'NAME') continue;
    result.push({ name: match[2] as string, state: match[3] as string, version: Number(match[4]), isDefault: match[1] === '*' });
  }
  return result;
}

export interface WslVersionInfo {
  wsl?: string;
  kernel?: string;
}

export function parseWslVersion(output: string): WslVersionInfo {
  const wsl = /WSL version:\s*([\d.]+)/i.exec(output)?.[1];
  const kernel = /Kernel version:\s*([\d.\-A-Za-z]+)/i.exec(output)?.[1];
  return { ...(wsl ? { wsl } : {}), ...(kernel ? { kernel } : {}) };
}

/** True when `wsl --help` documents `--install ... --name <Name>` (WSL 2.4 and later). */
export function helpMentionsInstallName(helpText: string): boolean {
  return /--name\s+<Name>/i.test(helpText) && /--install/i.test(helpText);
}

export interface DistroExecOptions extends Omit<WslRunOptions, 'env'> {
  user?: string;
  cwd?: string;
  env?: Record<string, string>;
}

const SAFE_PATH = /^\/[A-Za-z0-9._\-/]+$/;

export class WslDistro {
  constructor(
    readonly runner: WslRunner,
    readonly name: string,
  ) {}

  async list(): Promise<DistroInfo[]> {
    const result = await this.runner.run(['--list', '--verbose'], { timeoutMs: 30_000 });
    return parseDistroList(result.stdout);
  }

  async info(): Promise<DistroInfo | undefined> {
    return (await this.list()).find((d) => d.name.toLowerCase() === this.name.toLowerCase());
  }

  async exists(): Promise<boolean> {
    return (await this.info()) !== undefined;
  }

  /** Arguments for `wsl.exe` that run `argv` inside the distro without a shell. */
  execArgs(argv: string[], options: Pick<DistroExecOptions, 'user' | 'cwd'> = {}): string[] {
    return [
      '--distribution',
      this.name,
      ...(options.user ? ['--user', options.user] : []),
      ...(options.cwd ? ['--cd', options.cwd] : []),
      '--exec',
      ...argv,
    ];
  }

  exec(argv: string[], options: DistroExecOptions = {}): Promise<WslRunResult> {
    const { user, cwd, ...rest } = options;
    return this.runner.run(this.execArgs(argv, { ...(user ? { user } : {}), ...(cwd ? { cwd } : {}) }), rest);
  }

  /** Runs a bash script given on stdin (no quoting problems, any length). */
  script(script: string, options: DistroExecOptions = {}): Promise<WslRunResult> {
    return this.exec(['bash', '-s'], { ...options, input: script });
  }

  /** Writes bytes to an absolute Linux path through stdin (works while Windows drives are not mounted). */
  async writeFile(path: string, data: Uint8Array, options: { user?: string; mode?: string } = {}): Promise<void> {
    if (!SAFE_PATH.test(path) || path.includes('..')) {
      throw new BotdeskError('bad_request', `"${path}" is not a safe absolute Linux path.`, 400);
    }
    const mode = options.mode && /^[0-7]{3,4}$/.test(options.mode) ? options.mode : '0644';
    const result = await this.exec(['sh', '-c', `cat > ${path} && chmod ${mode} ${path}`], {
      ...(options.user ? { user: options.user } : {}),
      input: data,
      timeoutMs: 120_000,
    });
    if (result.code !== 0) {
      throw new BotdeskError('computer_unavailable', `Writing ${path} in ${this.name} failed: ${result.stderr.trim() || result.stdout.trim()}`, 503);
    }
  }

  async sha256(path: string, options: { user?: string } = {}): Promise<string | undefined> {
    if (!SAFE_PATH.test(path) || path.includes('..')) return undefined;
    const result = await this.exec(['sha256sum', path], { ...(options.user ? { user: options.user } : {}), timeoutMs: 30_000 });
    if (result.code !== 0) return undefined;
    return /^([0-9a-f]{64})\s/.exec(result.stdout)?.[1];
  }

  async fileExists(path: string): Promise<boolean> {
    if (!SAFE_PATH.test(path)) return false;
    const result = await this.exec(['test', '-e', path], { timeoutMs: 30_000 });
    return result.code === 0;
  }

  async terminate(): Promise<void> {
    assertManagedDistroName(this.name);
    await this.runner.run(['--terminate', this.name], { timeoutMs: 60_000 });
  }

  async unregister(): Promise<void> {
    assertManagedDistroName(this.name);
    const result = await this.runner.run(['--unregister', this.name], { timeoutMs: 120_000 });
    if (result.code !== 0 && (await this.exists())) {
      throw new BotdeskError('internal', `Unregistering ${this.name} failed: ${result.stderr.trim() || result.stdout.trim()}`, 500);
    }
  }
}

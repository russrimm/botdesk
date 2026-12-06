import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeDir } from '../../test-support';
import { WslDistro, assertManagedDistroName, helpMentionsInstallName, parseDistroList, parseWslVersion } from './distro';
import { decodeWslOutput } from './runner';
import type { WslChild, WslRunOptions, WslRunResult, WslRunner, WslSpawnOptions } from './runner';
import { createDistro, downloadRootfs, ensureDistro, wslConf } from './setup';
import type { SetupOptions } from './setup';
import { WslProvisioner } from './wsl-provisioner';
import { createWslComputer } from './create-wsl-computer';

const HELP_WITH_NAME = 'Usage: wsl.exe [Argument]\n\n  --install [Distribution] [Options...]\n      Options:\n        --name <Name>\n        --location <Location>\n        --no-launch, -n\n';
const HELP_WITHOUT_NAME = 'Usage: wsl.exe [Argument]\n\n  --install [Distribution] [Options...]\n      Options:\n        --no-launch, -n\n';
const TOKEN_ENV = 'COMPUTER_TOKEN';

const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const text = (data: Uint8Array | string | undefined): string => (data === undefined ? '' : typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));

interface FakeDistro {
  state: 'Running' | 'Stopped';
  files: Map<string, Buffer>;
}

class FakeChild implements WslChild {
  readonly pid = 4242;
  killed = false;
  private resolveExit!: (value: { code: number | null }) => void;
  readonly exited = new Promise<{ code: number | null }>((resolve) => {
    this.resolveExit = resolve;
  });
  kill(): void {
    this.killed = true;
    this.resolveExit({ code: null });
  }
  end(code: number | null): void {
    this.resolveExit({ code });
  }
}

/** A tiny model of wsl.exe: distros with files, `--install`/`--import`, and the handful of commands the provisioner runs inside. */
class FakeWsl implements WslRunner {
  readonly distros = new Map<string, FakeDistro>();
  readonly calls: { args: string[]; options: WslRunOptions }[] = [];
  readonly spawned: { args: string[]; options: WslSpawnOptions; child: FakeChild }[] = [];
  readonly scripts: string[] = [];
  readonly killScripts: string[] = [];
  supportsName = true;
  installAttempts: ('ok' | 'fail')[] = ['ok'];
  importOk = true;
  installScriptFails = false;
  /** Drops this distro when `--install` runs (a catastrophic bug the guard must notice). */
  dropDuringInstall: string | undefined;
  onSpawn: ((args: string[], options: WslSpawnOptions, child: FakeChild) => void) | undefined;
  onKill: (() => void) | undefined;

  constructor(existing: string[] = ['Ubuntu-24.04', 'PCMClawUbuntu']) {
    for (const name of existing) this.distros.set(name, { state: 'Stopped', files: new Map() });
  }

  distro(name: string): FakeDistro {
    const found = this.distros.get(name);
    if (!found) throw new Error(`no fake distro ${name}`);
    return found;
  }

  callsStarting(...prefix: string[]): string[][] {
    return this.calls.map((call) => call.args).filter((args) => prefix.every((part, index) => args[index] === part));
  }

  private ok(stdout = ''): WslRunResult {
    return { code: 0, stdout, stderr: '', timedOut: false };
  }
  private fail(stderr: string, code = 1): WslRunResult {
    return { code, stdout: '', stderr, timedOut: false };
  }

  async run(args: string[], options: WslRunOptions = {}): Promise<WslRunResult> {
    this.calls.push({ args, options });
    const [first] = args;
    if (first === '--list') {
      const rows = [...this.distros.entries()].map(([name, d], index) => `${index === 0 ? '*' : ' '} ${name.padEnd(22)}${d.state.padEnd(16)}2`);
      return this.ok(`  NAME                   STATE           VERSION\n${rows.join('\n')}\n`);
    }
    if (first === '--help') return this.ok(this.supportsName ? HELP_WITH_NAME : HELP_WITHOUT_NAME);
    if (first === '--install') {
      const name = args[args.indexOf('--name') + 1] ?? '';
      const outcome = this.installAttempts.shift() ?? 'fail';
      if (this.dropDuringInstall) this.distros.delete(this.dropDuringInstall);
      if (outcome === 'fail') return this.fail('Wsl/InstallDistro/E_FAIL');
      this.distros.set(name, { state: 'Stopped', files: new Map() });
      return this.ok('Installing: Ubuntu 24.04 LTS\nDistribution successfully installed.\n');
    }
    if (first === '--import') {
      if (!this.importOk) return this.fail('import failed');
      this.distros.set(args[1] ?? '', { state: 'Stopped', files: new Map() });
      return this.ok('The operation completed successfully.\n');
    }
    if (first === '--terminate') {
      const distro = this.distros.get(args[1] ?? '');
      if (distro) distro.state = 'Stopped';
      return this.ok();
    }
    if (first === '--unregister') {
      this.distros.delete(args[1] ?? '');
      return this.ok('Unregistering.\n');
    }
    if (first === '--distribution') return this.inDistro(args, options);
    return this.fail(`unexpected wsl arguments: ${args.join(' ')}`);
  }

  private inDistro(args: string[], options: WslRunOptions): WslRunResult {
    const name = args[1] ?? '';
    const distro = this.distros.get(name);
    if (!distro) return this.fail(`There is no distribution with the supplied name: ${name}`, 1);
    distro.state = 'Running';
    const argv = args.slice(args.indexOf('--exec') + 1);
    const [command, ...rest] = argv;
    if (command === 'cat' && rest[0]) {
      const file = distro.files.get(rest[0]);
      return file ? this.ok(file.toString('utf8')) : this.fail('No such file', 1);
    }
    if (command === 'sh' && rest[0] === '-c' && rest[1]?.startsWith('cat > ')) {
      const target = /^cat > (\S+) && chmod/.exec(rest[1])?.[1] ?? '';
      distro.files.set(target, Buffer.from(options.input ?? ''));
      return this.ok();
    }
    if (command === 'sha256sum' && rest[0]) {
      const file = distro.files.get(rest[0]);
      return file ? this.ok(`${sha(file)}  ${rest[0]}\n`) : this.fail('No such file', 1);
    }
    if (command === 'test' && rest[0] === '-e') return distro.files.has(rest[1] ?? '') ? this.ok() : this.fail('', 1);
    if (command === 'bash' && rest[0] === '-s') {
      this.scripts.push(text(options.input));
      if (this.installScriptFails) return this.fail('E: Unable to locate package', 100);
      distro.files.set('/opt/botdesk/installed.json', Buffer.from('{}'));
      return this.ok('installed\n');
    }
    if (command === 'sh' && rest[0] === '-c' && rest[1]?.includes('npm install')) return this.ok();
    if (command === 'sh' && rest[0] === '-s') {
      this.killScripts.push(text(options.input));
      this.onKill?.();
      return this.ok();
    }
    return this.fail(`unexpected command in distro: ${argv.join(' ')}`, 127);
  }

  spawn(args: string[], options: WslSpawnOptions = {}): WslChild {
    const child = new FakeChild();
    this.spawned.push({ args, options, child });
    this.onSpawn?.(args, options, child);
    return child;
  }
}

/** The server side of the fake world: `/health` and token-checked `/v1/status`, switched on by a spawn and off by a kill. */
class FakeServerWorld {
  up = false;
  token: string | undefined;
  foreignServer = false;
  readonly requests: string[] = [];

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    this.requests.push(url.pathname);
    if (this.foreignServer) return new Response(url.pathname === '/health' ? 'ok' : 'nope', { status: url.pathname === '/health' ? 200 : 404 });
    if (!this.up) throw new TypeError('fetch failed');
    if (url.pathname === '/health') return Response.json({ status: 'ok', protocol: 1 });
    const header = new Headers(init?.headers).get('authorization');
    if (url.pathname === '/v1/status') return header === `Bearer ${this.token}` ? Response.json({ protocol: 1 }) : new Response('{}', { status: 401 });
    return new Response('{}', { status: 404 });
  };

  attach(wsl: FakeWsl): void {
    wsl.onSpawn = (_args, options, child) => {
      this.up = true;
      this.token = options.env?.[TOKEN_ENV];
      child.exited.then(() => {
        this.up = false;
      });
    };
    wsl.onKill = () => {
      this.up = false;
      wsl.spawned.at(-1)?.child.end(0);
    };
  }
}

describe('wsl.exe output parsing', () => {
  it('parses the verbose distro list (default marker, states, versions)', () => {
    const table = '  NAME                   STATE           VERSION\n* Ubuntu-24.04           Running         2\n  PCMClawUbuntu          Stopped         2\n  botdesk-computer       Installing      2\n';
    expect(parseDistroList(table)).toEqual([
      { name: 'Ubuntu-24.04', state: 'Running', version: 2, isDefault: true },
      { name: 'PCMClawUbuntu', state: 'Stopped', version: 2, isDefault: false },
      { name: 'botdesk-computer', state: 'Installing', version: 2, isDefault: false },
    ]);
    expect(parseDistroList('')).toEqual([]);
    expect(parseDistroList('Windows Subsystem for Linux has no installed distributions.\n')).toEqual([]);
  });

  it('reads the WSL version and detects support for --install --name', () => {
    expect(parseWslVersion('WSL version: 2.6.3.0\nKernel version: 6.6.87.2-1\nWSLg version: 1.0.71\n')).toEqual({ wsl: '2.6.3.0', kernel: '6.6.87.2-1' });
    expect(parseWslVersion('nothing useful')).toEqual({});
    expect(helpMentionsInstallName(HELP_WITH_NAME)).toBe(true);
    expect(helpMentionsInstallName(HELP_WITHOUT_NAME)).toBe(false);
  });

  it('decodes UTF-16 and UTF-8 output', () => {
    expect(decodeWslOutput(Buffer.from('\uFEFFNAME  STATE\n', 'utf16le'))).toBe('NAME  STATE\n');
    expect(decodeWslOutput(Buffer.from('plain utf8 ✓', 'utf8'))).toBe('plain utf8 ✓');
  });
});

describe('managed distro names', () => {
  it('accepts botdesk-* names only, so the machine’s own distros are out of reach', () => {
    for (const ok of ['botdesk-computer', 'botdesk-a1', 'botdesk-user-42']) expect(() => assertManagedDistroName(ok), ok).not.toThrow();
    for (const bad of ['Ubuntu-24.04', 'PCMClawUbuntu', 'botdesk', 'botdesk-', 'BotDesk-computer', 'botdesk-Computer', 'botdesk-a b', 'botdesk-x;rm -rf /', 'botdesk--', '', 'x-botdesk-computer']) {
      expect(() => assertManagedDistroName(bad), bad).toThrow(/not a BotDesk-managed distro name/);
    }
  });

  it('refuses to terminate or unregister anything else, without running wsl.exe', async () => {
    const wsl = new FakeWsl();
    for (const name of ['Ubuntu-24.04', 'PCMClawUbuntu']) {
      const distro = new WslDistro(wsl, name);
      await expect(distro.terminate()).rejects.toMatchObject({ code: 'bad_request' });
      await expect(distro.unregister()).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(wsl.calls).toEqual([]);
    expect([...wsl.distros.keys()]).toEqual(['Ubuntu-24.04', 'PCMClawUbuntu']);
    expect(() => new WslProvisioner({ distroName: 'Ubuntu-24.04', runner: wsl })).toThrow(/not a BotDesk-managed/);
  });

  it('builds exec arguments without a shell and refuses unsafe file paths', async () => {
    const wsl = new FakeWsl(['botdesk-computer']);
    const distro = new WslDistro(wsl, 'botdesk-computer');
    expect(distro.execArgs(['echo', 'hi'], { user: 'bot', cwd: '/workspace' })).toEqual(['--distribution', 'botdesk-computer', '--user', 'bot', '--cd', '/workspace', '--exec', 'echo', 'hi']);
    expect(distro.execArgs(['id'])).toEqual(['--distribution', 'botdesk-computer', '--exec', 'id']);
    for (const bad of ['relative/path', '/etc/../shadow', '/tmp/a b', '/tmp/$(id)', '/tmp/a;b']) {
      await expect(distro.writeFile(bad, new Uint8Array([1])), bad).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(await distro.sha256('/tmp/a b')).toBeUndefined();
    expect(await distro.fileExists('/tmp/a b')).toBe(false);
  });
});

describe('wslConf', () => {
  it('isolates the distro from Windows and fixes the X11 socket directory', () => {
    const conf = wslConf({ hostname: 'botdesk-computer' });
    expect(conf).toContain('[automount]\nenabled=false');
    expect(conf).toContain('[interop]\nenabled=false\nappendWindowsPath=false');
    expect(conf).toContain('systemd=false');
    expect(conf).toContain('mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /tmp/.X11-unix');
    expect(conf).toContain('hostname=botdesk-computer');
    expect(conf).not.toContain('[user]');
    expect(wslConf({ defaultUser: 'bot' })).toContain('[user]\ndefault=bot');
  });
});

describe('creating and preparing the distro', () => {
  let dir: string;
  let wsl: FakeWsl;
  let distro: WslDistro;
  let progress: string[];

  beforeEach(async () => {
    dir = await makeTempDir('wsl-');
    wsl = new FakeWsl();
    distro = new WslDistro(wsl, 'botdesk-computer');
    progress = [];
  });
  afterEach(async () => {
    await removeDir(dir);
  });

  const rootfsBytes = Buffer.from('pretend this is a 300 MB Ubuntu rootfs');
  const rootfsUrl = 'https://images.example.test/wsl/24.04/ubuntu-noble.rootfs.tar.gz';

  function rootfsFetch(options: { wrongHash?: boolean; sums?: boolean } = {}): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const doFetch: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/SHA256SUMS')) {
        if (options.sums === false) return new Response('missing', { status: 404 });
        const hash = options.wrongHash ? '0'.repeat(64) : sha(rootfsBytes);
        return new Response(`${hash} *ubuntu-noble.rootfs.tar.gz\n${'1'.repeat(64)} *other.tar.gz\n`);
      }
      return new Response(rootfsBytes, { headers: { 'content-length': String(rootfsBytes.length) } });
    };
    return { fetch: doFetch, urls };
  }

  async function setupOptions(extra: Partial<SetupOptions> = {}): Promise<SetupOptions> {
    const installScriptPath = path.join(dir, 'install-desktop.sh');
    await writeFile(installScriptPath, '#!/usr/bin/env bash\r\necho installing\r\n');
    const bundleDir = path.join(dir, 'bundle');
    await mkdir(bundleDir, { recursive: true });
    await writeFile(path.join(bundleDir, 'main.mjs'), 'console.log("server");\n');
    await writeFile(path.join(bundleDir, 'package.json'), '{"name":"bundle","dependencies":{}}\n');
    return {
      distro,
      baseDistro: 'Ubuntu-24.04',
      installDir: path.join(dir, 'disk'),
      rootfsUrl,
      downloadDir: path.join(dir, 'downloads'),
      installScriptPath,
      bundleDir,
      fetch: rootfsFetch().fetch,
      onProgress: (message) => progress.push(message),
      ...extra,
    };
  }

  describe('createDistro', () => {
    it('does nothing when the distro exists', async () => {
      wsl.distros.set('botdesk-computer', { state: 'Stopped', files: new Map() });
      expect(await createDistro(await setupOptions())).toBe('existing');
      expect(wsl.callsStarting('--install')).toEqual([]);
    });

    it('installs under the new name with --no-launch and --location when wsl supports --name', async () => {
      expect(await createDistro(await setupOptions())).toBe('install');
      expect(wsl.callsStarting('--install')).toEqual([['--install', '--no-launch', '--distribution', 'Ubuntu-24.04', '--name', 'botdesk-computer', '--location', path.join(dir, 'disk')]]);
      expect([...wsl.distros.keys()]).toEqual(['Ubuntu-24.04', 'PCMClawUbuntu', 'botdesk-computer']);
    });

    it('retries with --web-download, then falls back to importing the verified official rootfs', async () => {
      wsl.installAttempts = ['fail', 'ok'];
      expect(await createDistro(await setupOptions())).toBe('install');
      expect(wsl.callsStarting('--install').map((args) => args.includes('--web-download'))).toEqual([false, true]);

      const fallback = new FakeWsl();
      const target = new WslDistro(fallback, 'botdesk-computer');
      fallback.installAttempts = ['fail', 'fail'];
      const served = rootfsFetch();
      expect(await createDistro(await setupOptions({ distro: target, fetch: served.fetch }))).toBe('import');
      const imports = fallback.callsStarting('--import');
      expect(imports).toEqual([['--import', 'botdesk-computer', path.join(dir, 'disk'), path.join(dir, 'downloads', 'ubuntu-noble.rootfs.tar.gz'), '--version', '2']]);
      expect(await readFile(path.join(dir, 'downloads', 'ubuntu-noble.rootfs.tar.gz'))).toEqual(rootfsBytes);
      expect(served.urls[0]).toBe('https://images.example.test/wsl/24.04/SHA256SUMS');
    });

    it('imports straight away when --name is not supported or when forced', async () => {
      wsl.supportsName = false;
      expect(await createDistro(await setupOptions())).toBe('import');
      expect(wsl.callsStarting('--install')).toEqual([]);

      const forced = new FakeWsl();
      const target = new WslDistro(forced, 'botdesk-computer');
      expect(await createDistro(await setupOptions({ distro: target, forceImport: true }))).toBe('import');
      expect(forced.callsStarting('--help')).toEqual([]);
    });

    it('stops when other distros disappear during setup and when the import fails', async () => {
      wsl.dropDuringInstall = 'PCMClawUbuntu';
      await expect(createDistro(await setupOptions())).rejects.toThrow(/distros disappeared during setup \(PCMClawUbuntu\)/);

      const broken = new FakeWsl();
      broken.supportsName = false;
      broken.importOk = false;
      await expect(createDistro(await setupOptions({ distro: new WslDistro(broken, 'botdesk-computer') }))).rejects.toThrow(/wsl --import failed/);
    });

    it('never creates a distro with an unmanaged name', async () => {
      const other = new FakeWsl([]);
      await expect(createDistro(await setupOptions({ distro: new WslDistro(other, 'Ubuntu-24.04') }))).rejects.toThrow(/not a BotDesk-managed/);
      expect(other.calls).toEqual([]);
    });
  });

  describe('downloadRootfs', () => {
    it('verifies the published hash, caches the file and rejects a corrupt download', async () => {
      const dest = path.join(dir, 'dl', 'ubuntu-noble.rootfs.tar.gz');
      const first = rootfsFetch();
      await downloadRootfs(rootfsUrl, dest, { fetch: first.fetch, onProgress: (m) => progress.push(m) });
      expect(progress.join('\n')).toContain('SHA-256 verified');
      expect(first.urls.filter((u) => !u.endsWith('SHA256SUMS'))).toHaveLength(1);

      const second = rootfsFetch();
      await downloadRootfs(rootfsUrl, dest, { fetch: second.fetch, onProgress: (m) => progress.push(m) });
      expect(second.urls.filter((u) => !u.endsWith('SHA256SUMS'))).toHaveLength(0); // cache hit
      expect(progress.join('\n')).toContain('using the cached download');

      const bad = path.join(dir, 'dl2', 'ubuntu-noble.rootfs.tar.gz');
      await expect(downloadRootfs(rootfsUrl, bad, { fetch: rootfsFetch({ wrongHash: true }).fetch })).rejects.toThrow(/does not match its published SHA-256/);
      await expect(readFile(bad)).rejects.toBeDefined();
      await expect(readFile(`${bad}.partial`)).rejects.toBeDefined();
    });

    it('fails clearly when the server refuses', async () => {
      const refusing: typeof fetch = async (input) => (String(input).endsWith('SHA256SUMS') ? new Response('', { status: 404 }) : new Response('', { status: 503 }));
      await expect(downloadRootfs(rootfsUrl, path.join(dir, 'dl3', 'x.tar.gz'), { fetch: refusing })).rejects.toThrow(/HTTP 503/);
    });
  });

  describe('ensureDistro', () => {
    it('creates, hardens, installs the desktop, deploys the bundle and makes bot the default user — once', async () => {
      const options = await setupOptions({ installTestTools: true });
      const result = await ensureDistro(options);
      expect(result).toEqual({ created: 'install', installedDesktop: true, deployedBundle: true });

      const files = wsl.distro('botdesk-computer').files;
      expect(text(files.get('/etc/wsl.conf'))).toContain('[user]\ndefault=bot');
      expect(wsl.scripts).toHaveLength(1);
      expect(wsl.scripts[0]).toBe('export INSTALL_TEST_TOOLS=1\n#!/usr/bin/env bash\necho installing\n'); // CRLF normalized, options exported
      expect(text(files.get('/opt/botdesk/computer/main.mjs'))).toBe('console.log("server");\n');
      expect(files.has('/opt/botdesk/computer/package.json')).toBe(true);
      const runs = wsl.calls.map((call) => call.args);
      expect(runs.some((args) => args.includes('--user') && args[args.indexOf('--user') + 1] === 'root')).toBe(true);
      expect(runs.filter((args) => args[0] === '--terminate')).toHaveLength(2); // once per wsl.conf change
      expect(wsl.calls.find((call) => call.args.includes('sh') && call.args.some((a) => a.includes('npm install')))).toBeDefined();
      // the machine's own distros were never addressed (the base image is only named by --install)
      expect(runs.filter((args) => args.includes('PCMClawUbuntu') || (args.includes('Ubuntu-24.04') && args[0] !== '--install'))).toEqual([]);
      expect(runs.filter((args) => args[0] === '--terminate').every((args) => args[1] === 'botdesk-computer')).toBe(true);

      const again = await ensureDistro(options);
      expect(again).toEqual({ created: 'existing', installedDesktop: false, deployedBundle: false });
      expect(wsl.scripts).toHaveLength(1);
      expect(wsl.callsStarting('--terminate')).toHaveLength(2); // nothing changed: no restart

      const reinstall = await ensureDistro({ ...options, reinstall: true });
      expect(reinstall.installedDesktop).toBe(true);
      expect(wsl.scripts).toHaveLength(2);
    });

    it('redeploys only when the bundle changed and reports a failing install clearly', async () => {
      const options = await setupOptions();
      await ensureDistro(options);
      await writeFile(path.join(options.bundleDir!, 'main.mjs'), 'console.log("server v2");\n');
      const second = await ensureDistro(options);
      expect(second.deployedBundle).toBe(true);
      expect(text(wsl.distro('botdesk-computer').files.get('/opt/botdesk/computer/main.mjs'))).toContain('v2');
      expect(wsl.calls.filter((call) => call.args.some((a) => a.includes('npm install')))).toHaveLength(1); // package.json unchanged: no second npm install

      const failing = new FakeWsl();
      failing.installScriptFails = true;
      await expect(ensureDistro({ ...options, distro: new WslDistro(failing, 'botdesk-computer') })).rejects.toThrow(/install-desktop\.sh failed \(exit 100\)/);
    });

    it('skips the bundle step when none was built yet', async () => {
      const options = await setupOptions({ bundleDir: path.join(dir, 'no-bundle') });
      expect((await ensureDistro(options)).deployedBundle).toBe(false);
      expect(progress.join('\n')).toContain('npm run build:computer');
    });
  });
});

describe('WslProvisioner', () => {
  let dir: string;
  let wsl: FakeWsl;
  let world: FakeServerWorld;
  let logs: string[];

  beforeEach(async () => {
    dir = await makeTempDir('wslp-');
    wsl = new FakeWsl();
    world = new FakeServerWorld();
    world.attach(wsl);
    logs = [];
  });
  afterEach(async () => {
    await removeDir(dir);
  });

  const installed = (): void => {
    wsl.distros.set('botdesk-computer', { state: 'Stopped', files: new Map([['/opt/botdesk/installed.json', Buffer.from('{}')]]) });
  };
  const make = (extra: Partial<ConstructorParameters<typeof WslProvisioner>[0]> = {}): WslProvisioner =>
    new WslProvisioner({ runner: wsl, fetch: world.fetch, stateDir: dir, repoRoot: dir, port: 18999, readyTimeoutMs: 3000, onLog: (line) => logs.push(line), ...extra });

  it('explains how to set up when the distro or the desktop is missing', async () => {
    await expect(make().start()).rejects.toThrow(/wsl-setup\.ps1/);
    wsl.distros.set('botdesk-computer', { state: 'Stopped', files: new Map() });
    await expect(make().start()).rejects.toThrow(/Linux desktop is not installed/);
    expect(wsl.spawned).toEqual([]);
  });

  it('starts the supervisor as bot in /workspace, hands the token over through the environment and returns an authenticated transport', async () => {
    installed();
    const provisioner = make();
    const { transport, resource } = await provisioner.start();

    expect(wsl.spawned).toHaveLength(1);
    const { args, options } = wsl.spawned[0]!;
    expect(args.slice(0, 8)).toEqual(['--distribution', 'botdesk-computer', '--user', 'bot', '--cd', '/workspace', '--exec', '/usr/bin/env']);
    expect(args).toContain('COMPUTER_PORT=18999');
    expect(args).toContain('COMPUTER_HOST=127.0.0.1');
    expect(args).toContain('DISPLAY=:99');
    expect(args).toContain('PID_FILE=/var/lib/botdesk/computer-server.pid');
    expect(args.slice(-2)).toEqual(['/usr/local/bin/node', '/opt/botdesk/computer/main.mjs']);
    expect(options.env).toMatchObject({ WSLENV: 'COMPUTER_TOKEN/u' });
    const token = options.env?.[TOKEN_ENV] ?? '';
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(JSON.stringify([...wsl.calls.map((c) => c.args), ...wsl.spawned.map((s) => s.args)])).not.toContain(token); // never on a command line
    expect((await readFile(path.join(dir, 'botdesk-computer.token'), 'utf8')).trim()).toBe(token);

    expect(resource).toEqual({ distro: 'botdesk-computer', url: 'http://127.0.0.1:18999', port: '18999' });
    expect(transport.baseUrl).toBe('http://127.0.0.1:18999');
    const response = await transport.fetch('/v1/status');
    expect(response.status).toBe(200); // the transport carries the token
    expect(provisioner.recentLog().join('\n')).not.toContain(token);
    expect(logs.join('\n')).not.toContain(token);
  });

  it('keeps the same token across provisioners and reuses a supervisor that is already running', async () => {
    installed();
    await make().start();
    expect(wsl.spawned).toHaveLength(1);
    const again = await make().start(); // a new Hub process finds the running server
    expect(wsl.spawned).toHaveLength(1);
    expect(again.resource.reused).toBe('true');
    expect((await again.transport.fetch('/v1/status')).status).toBe(200);
  });

  it('replaces a supervisor that belongs to another token and refuses a port held by something else', async () => {
    installed();
    world.up = true;
    world.token = 'someone-elses-token-0123456789abcdef';
    wsl.onKill = () => {
      world.up = false;
    };
    await make().start();
    expect(wsl.killScripts).toHaveLength(1);
    expect(wsl.killScripts[0]).toContain('kill -TERM');
    expect(wsl.spawned).toHaveLength(1);

    const squatter = new FakeServerWorld();
    squatter.foreignServer = true;
    const other = new FakeWsl();
    other.distros.set('botdesk-computer', { state: 'Stopped', files: new Map([['/opt/botdesk/installed.json', Buffer.from('{}')]]) });
    await expect(new WslProvisioner({ runner: other, fetch: squatter.fetch, stateDir: dir, repoRoot: dir, port: 18998 }).start()).rejects.toThrow(/not our computer-server/);
    expect(other.spawned).toEqual([]);
  });

  it('starts only once for concurrent callers', async () => {
    installed();
    const provisioner = make();
    await Promise.all([provisioner.start(), provisioner.start(), provisioner.start()]);
    expect(wsl.spawned).toHaveLength(1);
  });

  it('reports an early exit with the last output, and a timeout after stopping the supervisor', async () => {
    installed();
    wsl.onSpawn = (_args, options, child) => {
      options.onLine?.('Error: Cannot find module /opt/botdesk/computer/main.mjs', 'stderr');
      child.end(1);
    };
    await expect(make().start()).rejects.toThrow(/stopped while starting[\s\S]*Cannot find module/);

    const slow = new FakeWsl();
    slow.distros.set('botdesk-computer', { state: 'Stopped', files: new Map([['/opt/botdesk/installed.json', Buffer.from('{}')]]) });
    await expect(new WslProvisioner({ runner: slow, fetch: new FakeServerWorld().fetch, stateDir: dir, repoRoot: dir, port: 18997, readyTimeoutMs: 700 }).start()).rejects.toThrow(/did not become healthy on port 18997/);
    expect(slow.killScripts).toHaveLength(1);
  });

  it('stops the supervisor through its pid file (and the distro when asked), and does nothing without a distro', async () => {
    installed();
    const provisioner = make();
    await provisioner.stop();
    expect(wsl.killScripts).toHaveLength(1);
    expect(wsl.killScripts[0]).toContain('/var/lib/botdesk/computer-server.pid');
    expect(wsl.callsStarting('--terminate')).toEqual([]);

    await make({ terminateOnStop: true }).stop();
    expect(wsl.callsStarting('--terminate')).toEqual([['--terminate', 'botdesk-computer']]);

    const empty = new FakeWsl();
    await new WslProvisioner({ runner: empty, stateDir: dir, repoRoot: dir }).stop();
    expect(empty.killScripts).toEqual([]);
  });

  it('reports hosting status', async () => {
    expect(await make().status()).toMatchObject({ state: 'stopped', detail: expect.stringContaining('not installed') });
    installed();
    expect(await make().status()).toMatchObject({ state: 'stopped', detail: expect.stringContaining('not running') });
    await make().start();
    expect(await make().status()).toMatchObject({ state: 'running', resource: { distro: 'botdesk-computer' } });
  });

  it('removes and resets only with an explicit confirmation', async () => {
    installed();
    const provisioner = make();
    await expect(provisioner.remove({ confirm: false })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(provisioner.reset({ confirm: false })).rejects.toMatchObject({ code: 'bad_request' });
    expect(wsl.calls).toEqual([]);

    await provisioner.remove({ confirm: true });
    expect(wsl.callsStarting('--terminate')).toEqual([['--terminate', 'botdesk-computer']]);
    expect(wsl.callsStarting('--unregister')).toEqual([['--unregister', 'botdesk-computer']]);
    expect([...wsl.distros.keys()]).toEqual(['Ubuntu-24.04', 'PCMClawUbuntu']); // the machine's own distros are untouched
  });

  it('resets by recreating the distro from the base image', async () => {
    installed();
    const installScript = path.join(dir, 'install-desktop.sh');
    await writeFile(installScript, 'echo install\n');
    const provisioner = make({ installScriptPath: installScript, bundleDir: path.join(dir, 'none') });
    const result = await provisioner.reset({ confirm: true });
    expect(wsl.callsStarting('--unregister')).toHaveLength(1);
    expect(wsl.callsStarting('--install')).toHaveLength(1);
    expect(wsl.scripts).toHaveLength(1);
    expect(result.resource.distro).toBe('botdesk-computer');
    expect(wsl.spawned).toHaveLength(1);
  });

  it('is exposed as a RemoteComputer for the local-linux-desktop backend', async () => {
    installed();
    const computer = createWslComputer({ id: 'cmp_wsl', runner: wsl, fetch: world.fetch, stateDir: dir, repoRoot: dir, port: 18996 });
    expect(computer).toMatchObject({ id: 'cmp_wsl', backend: 'local-linux-desktop' });
    expect(computer.capabilities.state).toBe('persistent');
    expect(await computer.status()).toMatchObject({ state: 'stopped', backend: 'local-linux-desktop' });
  });
});

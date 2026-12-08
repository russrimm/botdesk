import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotdeskError } from '@botdesk/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveFakePath } from './fake-desktop';
import { assertFilePath, fileScriptMarker } from './files';
import { createW365Harness } from './harness';
import type { W365Harness } from './harness';

let harness: W365Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Parameters<typeof createW365Harness>[0] = {}): Promise<W365Harness> {
  harness = await createW365Harness(options);
  return harness;
}

const pythonCalls = (h: W365Harness): string[] => h.fake.calls('execute_python_code').map((call) => fileScriptMarker(String(call.args['code'])) ?? 'unknown');

function bytes(length: number, seed = 7): Uint8Array {
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i++) data[i] = (i * 31 + seed) % 256;
  return data;
}

describe('shell: exec() through the allow-listed shell tool', () => {
  it('runs a command and returns stdout, stderr, the exit code and the timeout flag; it starts the computer when needed', async () => {
    const { computer, fake } = await setup();
    expect(await computer.exec('git --version')).toEqual({ stdout: 'git version 2.50.0.windows.1\r\n', stderr: '', exitCode: 0, timedOut: false });
    expect(fake.calls('execute_shell_command')[0]?.args).toEqual({ command: 'git --version', timeoutMs: 30_000 });
    expect(fake.sessions).toHaveLength(1);
  });

  it('passes the working directory with forward slashes and clamps the timeout to what the tool allows', async () => {
    const { computer, fake } = await setup();
    await computer.exec('git --version', { cwd: 'C:\\work\\dir', timeoutMs: 5000 });
    await computer.exec('git --version', { timeoutMs: 120_000 });
    await computer.exec('git --version', { timeoutMs: 10 });
    expect(fake.calls('execute_shell_command').map((call) => call.args)).toEqual([
      { command: 'git --version', timeoutMs: 5000, cwd: 'C:/work/dir' },
      { command: 'git --version', timeoutMs: 30_000 },
      { command: 'git --version', timeoutMs: 1000 },
    ]);
  });

  it('reports a failing command and a timeout as results, not exceptions', async () => {
    const { computer } = await setup();
    expect(await computer.exec('type missing.txt')).toEqual({ stdout: '', stderr: 'The system cannot find the file specified.', exitCode: 1, timedOut: false });
    expect(await computer.exec('python sleep.py')).toMatchObject({ timedOut: true, exitCode: -1 });
  });

  it('cannot set environment variables and needs a command', async () => {
    const { computer, fake } = await setup();
    await expect(computer.exec('git --version', { env: { A: '1' } })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(computer.exec('   ')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(computer.exec(5 as unknown as string)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await computer.exec('git --version', { env: {} })).toMatchObject({ exitCode: 0 });
    expect(fake.calls('execute_shell_command')).toHaveLength(1);
  });

  it.each(['error', 'result'] as const)('turns a refused command into a policy_denied error (%s refusal)', async (shellRefusal) => {
    const { computer } = await setup({ fake: { shellRefusal } });
    const refused = [
      'powershell Get-Process', // not on the allow list
      'git status | more', // metacharacter
      'type a.txt > out.txt', // redirect
      'dir %USERPROFILE%', // environment variable expansion
      'python -c "print(1)"', // interpreter eval flag
      'C:/Windows/System32/where.exe git', // path-prefixed executable
    ];
    for (const command of refused) {
      const failure = await computer.exec(command).catch((error: unknown) => error);
      expect(failure, command).toBeInstanceOf(BotdeskError);
      expect(failure, command).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/refused the command/) });
    }
  });

  it('is not retried after an ambiguous failure (the command may have run)', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    fake.failMcp(500, { when: (message) => message.tool === 'execute_shell_command' });
    await expect(computer.exec('git --version')).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(fake.calls('execute_shell_command')).toHaveLength(1);
  });
});

describe('files: read, write and list through Python on the Cloud PC', () => {
  it('writes and reads back a file inside ~/botdesk for relative paths', async () => {
    const h = await setup();
    const { computer, fake } = h;
    const data = new TextEncoder().encode('hello from the hub\n');
    await computer.writeFile('notes/a.txt', data);
    expect(fake.pc.files.has('C:/Users/agent/botdesk/notes/a.txt')).toBe(true);
    expect(fake.pc.fileText('notes/a.txt')).toBe('hello from the hub\n');
    expect(await computer.readFile('notes/a.txt')).toEqual(data);
    expect(pythonCalls(h)).toEqual(['botdesk:file-write', 'botdesk:file-read']);
  });

  it('moves large binary files in chunks that stay within the tool limits', async () => {
    const h = await setup();
    const big = bytes(300_000);
    await h.computer.writeFile('data/big.bin', big);
    expect(pythonCalls(h)).toEqual(['botdesk:file-write', 'botdesk:file-write', 'botdesk:file-write']);
    for (const call of h.fake.calls('execute_python_code')) expect(String(call.args['code']).length).toBeLessThan(262_144);
    expect(h.fake.pc.files.get(resolveFakePath('data/big.bin'))).toEqual(big);
    const before = pythonCalls(h).length;
    const back = await h.computer.readFile('data/big.bin');
    expect(back).toEqual(big);
    // 300,000 bytes in chunks of 24,000: the 32 KB stdout limit of the tool is never hit.
    expect(pythonCalls(h).slice(before)).toEqual(Array.from({ length: 13 }, () => 'botdesk:file-read'));
  });

  it('round-trips an empty file and every byte value', async () => {
    const { computer, fake } = await setup();
    await computer.writeFile('empty.bin', new Uint8Array(0));
    expect(fake.pc.files.get(resolveFakePath('empty.bin'))).toEqual(new Uint8Array(0));
    expect(await computer.readFile('empty.bin')).toEqual(new Uint8Array(0));
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    await computer.writeFile('all.bin', all);
    expect(await computer.readFile('all.bin')).toEqual(all);
  });

  it('overwrites an existing file instead of appending to it', async () => {
    const { computer } = await setup();
    await computer.writeFile('x.txt', new TextEncoder().encode('first version'));
    await computer.writeFile('x.txt', new TextEncoder().encode('v2'));
    expect(new TextDecoder().decode(await computer.readFile('x.txt'))).toBe('v2');
  });

  it('uses absolute paths as given (Windows separators accepted) and expands %TEMP%', async () => {
    const { computer, fake } = await setup();
    await computer.writeFile('C:\\data\\x.bin', new Uint8Array([1, 2, 3]));
    expect(fake.pc.files.has('C:/data/x.bin')).toBe(true);
    await computer.writeFile('%TEMP%/drop/y.txt', new Uint8Array([4]));
    expect(fake.pc.files.has('C:/Users/agent/AppData/Local/Temp/drop/y.txt')).toBe(true);
    expect(Array.from(await computer.readFile('C:/data/x.bin'))).toEqual([1, 2, 3]);
  });

  it('refuses paths that climb out of the workspace or are malformed, before anything is sent', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    const before = fake.calls().length;
    for (const path of ['../secret.txt', 'a/../../b', 'a\\..\\..\\b']) {
      await expect(computer.readFile(path), path).rejects.toMatchObject({ code: 'forbidden' });
      await expect(computer.writeFile(path, new Uint8Array(1)), path).rejects.toMatchObject({ code: 'forbidden' });
      await expect(computer.listFiles(path), path).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(computer.readFile('')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(computer.readFile('a\0b')).rejects.toMatchObject({ code: 'bad_request' });
    expect(fake.calls()).toHaveLength(before);
    expect(assertFilePath('C:\\Windows\\..\\x')).toBe('C:\\Windows\\..\\x');
  });

  it('enforces the size limit when writing and when reading', async () => {
    const { computer, fake } = await setup({ computer: { maxFileBytes: 1000 } });
    await expect(computer.writeFile('big.bin', new Uint8Array(1001))).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(fake.calls('execute_python_code')).toHaveLength(0);
    await computer.start();
    fake.pc.files.set(resolveFakePath('huge.bin'), new Uint8Array(2000));
    await expect(computer.readFile('huge.bin')).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(fake.calls('execute_python_code')).toHaveLength(1);
    await computer.writeFile('ok.bin', new Uint8Array(1000));
  });

  it('reports a missing file and directory, and a file where a directory is expected', async () => {
    const { computer } = await setup();
    await expect(computer.readFile('nope.txt')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(computer.listFiles('nope')).rejects.toMatchObject({ code: 'not_found' });
    await computer.writeFile('f.txt', new Uint8Array([1]));
    await expect(computer.listFiles('f.txt')).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/not a directory/) });
  });

  it('lists a directory with folders first, then names in alphabetical order', async () => {
    const { computer } = await setup();
    await computer.writeFile('proj/b.txt', new Uint8Array(3));
    await computer.writeFile('proj/A.txt', new Uint8Array(5));
    await computer.writeFile('proj/sub/deep.txt', new Uint8Array(1));
    const entries = await computer.listFiles('proj');
    expect(entries.map((entry) => [entry.name, entry.isDir, entry.size])).toEqual([
      ['sub', true, 0],
      ['A.txt', false, 5],
      ['b.txt', false, 3],
    ]);
    expect(entries[1]).toMatchObject({ path: 'C:/Users/agent/botdesk/proj/A.txt', mtime: '2026-01-02T03:04:05+00:00' });
  });

  it('sends only the Hub file scripts to the Python tool', async () => {
    const h = await setup();
    await h.computer.writeFile("odd 'name' \"q\" \\ \n.txt", new Uint8Array([1]));
    await h.computer.readFile("odd 'name' \"q\" \\ \n.txt");
    await h.computer.listFiles('.');
    expect(pythonCalls(h)).toEqual(['botdesk:file-write', 'botdesk:file-read', 'botdesk:file-list']);
    for (const call of h.fake.calls('execute_python_code')) {
      const code = String(call.args['code']);
      // Caller-controlled values travel as base64 JSON, never as source text.
      expect(code).not.toContain("odd 'name'");
      expect(code).toMatch(/json\.loads\(base64\.b64decode\('[A-Za-z0-9+/=]+'\)\.decode\('utf-8'\)\)/);
    }
  });

  it('explains clearly when the Cloud PC has no Python tool', async () => {
    const { computer } = await setup({ fake: { disabledTools: ['execute_python_code'] } });
    await expect(computer.readFile('a.txt')).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/execute_python_code/) });
  });

  it('says that Python is not installed when the image has none, for reads, writes and listings', async () => {
    const { computer } = await setup({ fake: { pythonMissing: true } });
    const message = expect.stringMatching(/Python is not installed on the Cloud PC, and the file tools need it/);
    await expect(computer.readFile('a.txt')).rejects.toMatchObject({ message });
    await expect(computer.writeFile('a.txt', new Uint8Array(1))).rejects.toMatchObject({ message });
    await expect(computer.listFiles('notes')).rejects.toMatchObject({ message });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The same file scripts, executed by a real Python interpreter against a real folder (skipped without Python)
// ---------------------------------------------------------------------------------------------------------------------

const python = spawnSync('python', ['-c', 'print(40 + 2)'], { encoding: 'utf8' });
const pythonAvailable = python.status === 0 && python.stdout.trim() === '42';
const here = dirname(fileURLToPath(import.meta.url));
const scratch = resolve(here, '..', '..', '..', '..', '..', '.botdesk', 'test-scratch', `w365-python-${randomBytes(4).toString('hex')}`);

describe.skipIf(!pythonAvailable)('files: the Hub scripts run for real under Python', () => {
  const home = join(scratch, 'home');
  const temp = join(scratch, 'temp');
  const env = { USERPROFILE: home, HOME: home, TEMP: temp, TMP: temp };

  beforeAll(() => {
    mkdirSync(home, { recursive: true });
    mkdirSync(temp, { recursive: true });
  });
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
    // Remove the parent folders too when this test created them and nothing else lives there.
    for (const dir of [dirname(scratch), dirname(dirname(scratch))]) {
      try {
        rmdirSync(dir);
      } catch {
        /* not empty, or not ours */
      }
    }
  });

  const real = (): Promise<W365Harness> => setup({ fake: { python: { command: 'python', env } } });

  it('writes, reads and lists real files, binary and multi-chunk, with awkward names', async () => {
    const { computer } = await real();
    const name = "notes/ünï 'single' & spaces.txt";
    const data = bytes(70_000, 3);
    await computer.writeFile(name, data);
    expect(new Uint8Array(readFileSync(join(home, 'botdesk', 'notes', "ünï 'single' & spaces.txt")))).toEqual(data);
    expect(await computer.readFile(name)).toEqual(data);
    await computer.writeFile('notes/sub/zeta.bin', new Uint8Array([9, 8, 7]));
    const entries = await computer.listFiles('notes');
    expect(entries.map((entry) => [entry.name, entry.isDir])).toEqual([
      ['sub', true],
      ["ünï 'single' & spaces.txt", false],
    ]);
    expect(entries[1]).toMatchObject({ size: 70_000 });
    expect(Date.parse(entries[1]?.mtime ?? '')).not.toBeNaN();
    expect(entries[0]?.path.endsWith('/notes/sub')).toBe(true);
  });

  it('writes large files in several chunks and appends them in order', async () => {
    const { computer } = await real();
    const big = bytes(260_000, 11);
    await computer.writeFile('chunks/big.bin', big);
    expect(new Uint8Array(readFileSync(join(home, 'botdesk', 'chunks', 'big.bin')))).toEqual(big);
    await computer.writeFile('chunks/big.bin', new Uint8Array([1]));
    expect(new Uint8Array(readFileSync(join(home, 'botdesk', 'chunks', 'big.bin')))).toEqual(new Uint8Array([1]));
  });

  it('reports not-found, not-a-directory and absolute paths the way the Hub expects', async () => {
    const { computer } = await real();
    await expect(computer.readFile('missing.txt')).rejects.toMatchObject({ code: 'not_found' });
    await expect(computer.listFiles('missing-dir')).rejects.toMatchObject({ code: 'not_found' });
    await computer.writeFile('plain.txt', new Uint8Array([65]));
    await expect(computer.listFiles('plain.txt')).rejects.toMatchObject({ code: 'bad_request' });
    const absolute = join(scratch, 'abs', 'file.bin');
    await computer.writeFile(absolute, new Uint8Array([5, 6]));
    expect(existsSync(absolute)).toBe(true);
    expect(Array.from(await computer.readFile(absolute))).toEqual([5, 6]);
  });

  it.skipIf(process.platform !== 'win32')('expands %TEMP% on Windows', async () => {
    const { computer } = await real();
    await computer.writeFile('%TEMP%/botdesk-upload/abc/photo.bin', new Uint8Array([1, 2]));
    expect(new Uint8Array(readFileSync(join(temp, 'botdesk-upload', 'abc', 'photo.bin')))).toEqual(new Uint8Array([1, 2]));
  });
});

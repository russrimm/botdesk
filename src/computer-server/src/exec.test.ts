import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceFs } from '@botdesk/computer-core';
import { makeTempDir, removeDir } from './test-support';
import { ExecRunner } from './exec';

const node = 'node';

describe('ExecRunner', () => {
  let dir: string;
  let fs: WorkspaceFs;

  beforeEach(async () => {
    dir = await makeTempDir('exec-');
    fs = new WorkspaceFs(path.join(dir, 'workspace'));
    await fs.init();
  });
  afterEach(async () => {
    await removeDir(dir);
  });

  const runner = (options: Partial<ConstructorParameters<typeof ExecRunner>[0]> = {}): ExecRunner =>
    new ExecRunner({ fs, baseEnv: { ...process.env, COMPUTER_TOKEN: 'server-secret-token', AZURE_CLIENT_SECRET: 'cloud-secret' }, ...options });

  it('captures output and the exit code', async () => {
    const result = await runner().run(`${node} -e "console.log('out'); console.error('err'); process.exit(3)"`);
    expect(result).toMatchObject({ exitCode: 3, timedOut: false });
    expect(result.stdout.trim()).toBe('out');
    expect(result.stderr.trim()).toBe('err');
  });

  it('runs in the workspace by default and in a subdirectory on request', async () => {
    await mkdir(path.join(dir, 'workspace', 'sub'), { recursive: true });
    const here = await runner().run(`${node} -p "process.cwd()"`);
    expect(path.resolve(here.stdout.trim())).toBe(path.resolve(fs.root));
    const sub = await runner().run(`${node} -p "process.cwd()"`, { cwd: 'sub' });
    expect(path.basename(sub.stdout.trim())).toBe('sub');
  });

  it('keeps the working directory inside the workspace', async () => {
    await expect(runner().run('echo x', { cwd: '..' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runner().run('echo x', { cwd: path.resolve(dir, '..') })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runner().run('echo x', { cwd: 'missing' })).rejects.toMatchObject({ code: 'bad_request' });
    await writeFile(path.join(fs.root, 'file.txt'), 'x');
    await expect(runner().run('echo x', { cwd: 'file.txt' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('passes only allow-listed server variables and the caller\'s safe additions', async () => {
    const result = await runner().run(`${node} -p "[process.env.COMPUTER_TOKEN, process.env.AZURE_CLIENT_SECRET, process.env.FOO, typeof process.env.PATH + typeof process.env.Path].map(String).join('|')"`, { env: { FOO: 'bar' } });
    const [token, cloud, foo, pathType] = result.stdout.trim().split('|');
    expect([token, cloud, foo]).toEqual(['undefined', 'undefined', 'bar']);
    expect(pathType).toMatch(/string/);
  });

  it('refuses variables that change how programs load code or that belong to the server', () => {
    const exec = runner();
    for (const name of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'BASH_ENV', 'PATH', 'NODE_OPTIONS', 'COMPUTER_TOKEN', 'PORT']) {
      expect(() => exec.buildEnv({ [name]: 'x' })).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    }
    expect(() => exec.buildEnv({ 'not valid': 'x' })).toThrowError(expect.objectContaining({ code: 'bad_request' }));
    expect(exec.buildEnv({ GOOD_NAME_1: 'ok' }).GOOD_NAME_1).toBe('ok');
  });

  it('kills a command that outlives its timeout', async () => {
    const started = Date.now();
    const result = await runner().run(`${node} -e "setTimeout(() => {}, 60000)"`, { timeoutMs: 400 });
    expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('caps output per stream and says so', async () => {
    const result = await runner({ maxOutputBytes: 1000 }).run(`${node} -e "process.stdout.write('x'.repeat(5000)); process.stderr.write('y'.repeat(10))"`);
    expect(result.stdout).toHaveLength(1000);
    expect(result.stderr).toContain('[output truncated at 1000 bytes per stream]');
  });

  it('limits concurrent commands and rejects empty ones', async () => {
    const exec = runner({ maxConcurrent: 1 });
    const first = exec.run(`${node} -e "setTimeout(() => {}, 700)"`);
    await expect(exec.run('echo second')).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
    await first;
    expect((await exec.run('echo again')).exitCode).toBe(0);
    await expect(exec.run('   ')).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('reports a missing program as exit code 127 or a non-zero code, never as an exception', async () => {
    const result = await runner().run('definitely-not-a-real-program-xyz');
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
  });
});

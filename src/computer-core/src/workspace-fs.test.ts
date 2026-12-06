import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceFs } from './workspace-fs';
import { makeTempDir, removeDir } from './test-support';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const decode = (b: Uint8Array): string => new TextDecoder().decode(b);

describe('WorkspaceFs', () => {
  let base: string;
  let root: string;
  let outsideDir: string;
  let files: WorkspaceFs;

  beforeEach(async () => {
    base = await makeTempDir('ws-');
    root = path.join(base, 'workspace');
    outsideDir = path.join(base, 'outside');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP SECRET');
    await fs.writeFile(path.join(base, 'sibling.txt'), 'sibling');
    files = new WorkspaceFs(root);
    await files.init();
  });
  afterEach(async () => {
    await removeDir(base);
  });

  it('writes, reads and lists workspace-relative paths, creating parent directories', async () => {
    await files.write('notes/todo.txt', text('buy milk'));
    await files.write('a.txt', text('A'));
    expect(decode(await files.read('notes/todo.txt'))).toBe('buy milk');
    expect(decode(await files.read('./notes/../a.txt'))).toBe('A');

    const top = await files.list('');
    expect(top.map((e) => [e.name, e.path, e.isDir])).toEqual([
      ['notes', 'notes', true],
      ['a.txt', 'a.txt', false],
    ]);
    expect((await files.list('.'))).toHaveLength(2);
    const notes = await files.list('notes');
    expect(notes).toEqual([
      expect.objectContaining({ name: 'todo.txt', path: 'notes/todo.txt', size: 8, isDir: false }),
    ]);
    expect(Number.isNaN(Date.parse(notes[0]!.mtime))).toBe(false);
  });

  it('accepts absolute paths that stay inside the workspace', async () => {
    await files.write(path.join(root, 'abs.txt'), text('inside'));
    expect(decode(await files.read('abs.txt'))).toBe('inside');
    expect(decode(await files.read(path.join(root, 'abs.txt')))).toBe('inside');
  });

  it.each([
    '../sibling.txt',
    'a/../../sibling.txt',
    '..',
    '../outside/secret.txt',
    // A backslash separates path segments only on Windows; on POSIX it is an ordinary file name character.
    ...(process.platform === 'win32' ? ['..\\sibling.txt'] : []),
  ])(
    'rejects traversal: %s',
    async (p) => {
      await expect(files.read(p)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(files.write(p, text('x'))).rejects.toMatchObject({ code: 'forbidden' });
      await expect(files.list(p)).rejects.toMatchObject({ code: 'forbidden' });
    },
  );

  it('rejects absolute paths outside the workspace', async () => {
    const hostFile = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd';
    await expect(files.read(hostFile)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(files.read(path.join(base, 'sibling.txt'))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(files.write(path.join(base, 'new.txt'), text('x'))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(fs.access(path.join(base, 'new.txt'))).rejects.toBeDefined();
    await expect(files.read('/')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('rejects directory links (symlink / junction) that lead outside, for read, write and list', async () => {
    await fs.symlink(outsideDir, path.join(root, 'link'), 'junction');
    await expect(files.read('link/secret.txt')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(files.list('link')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(files.write('link/planted.txt', text('x'))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(fs.access(path.join(outsideDir, 'planted.txt'))).rejects.toBeDefined();
    await expect(files.write('link/deeper/planted.txt', text('x'))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(fs.access(path.join(outsideDir, 'deeper'))).rejects.toBeDefined();
  });

  it('rejects file symlinks that lead outside (when the OS allows creating them)', async () => {
    try {
      await fs.symlink(path.join(outsideDir, 'secret.txt'), path.join(root, 'secret-link.txt'), 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without symlink privilege
      throw error;
    }
    await expect(files.read('secret-link.txt')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(files.write('secret-link.txt', text('overwritten'))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await fs.readFile(path.join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP SECRET');
  });

  it('allows links that stay inside the workspace', async () => {
    await files.write('real/data.txt', text('data'));
    await fs.symlink(path.join(root, 'real'), path.join(root, 'alias'), 'junction');
    expect(decode(await files.read('alias/data.txt'))).toBe('data');
  });

  it('reports missing files, directories and bad names with typed errors', async () => {
    await expect(files.read('missing.txt')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(files.list('missing')).rejects.toMatchObject({ code: 'not_found' });
    await files.write('dir/x.txt', text('x'));
    await expect(files.read('dir')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(files.read('a\0b')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(files.write('', text('x'))).rejects.toMatchObject({ code: 'bad_request' });
  });

  it.runIf(process.platform === 'win32')('rejects Windows device names and trailing dots', async () => {
    await expect(files.read('CON')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(files.read('nul.txt')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(files.write('sub/COM1', text('x'))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(files.write('name.', text('x'))).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('enforces the size limit on writes', async () => {
    await expect(files.write('big.bin', new Uint8Array(50 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('picks unique names for downloads', async () => {
    expect(await files.uniqueName('downloads', 'report.txt')).toBe('report.txt');
    await files.write('downloads/report.txt', text('1'));
    expect(await files.uniqueName('downloads', 'report.txt')).toBe('report (1).txt');
    await files.write('downloads/report (1).txt', text('2'));
    expect(await files.uniqueName('downloads', 'report.txt')).toBe('report (2).txt');
  });
});

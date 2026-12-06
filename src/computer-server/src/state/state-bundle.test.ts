import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceFs } from '@botdesk/computer-core';
import { STATE_BUNDLE_ENTRIES, STATE_BUNDLE_FORMAT, STATE_BUNDLE_VERSION } from '@botdesk/computer-core/remote';
import { makeTempDir, removeDir } from '../test-support';
import { applyStateBundle, createStateBundle, safeWorkspaceName, scanStateBundle } from './state-bundle';
import { bufferContent, header, tarBytes } from './tar';
import type { TarFile } from './tar';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const file = (name: string, text: string, mode = 0o644): TarFile => ({ name, size: Buffer.byteLength(text), mode, mtime: 1_700_000_000, content: bufferContent(encode(text)) });

const manifest = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({ format: STATE_BUNDLE_FORMAT, version: STATE_BUNDLE_VERSION, createdAt: new Date().toISOString(), protocol: 1, workspace: { files: 0, bytes: 0 }, browser: { storageState: false }, ...overrides });

async function writeBundle(target: string, entries: (TarFile | Buffer)[]): Promise<void> {
  // Raw buffers (hand-made headers) and TarFiles are concatenated; each tarBytes() call ends with two zero blocks that must only appear once.
  const parts: Buffer[] = [];
  for (const entry of entries) {
    if (Buffer.isBuffer(entry)) {
      parts.push(entry);
    } else {
      const bytes: Buffer[] = [];
      for await (const chunk of tarBytes([entry])) bytes.push(chunk);
      const joined = Buffer.concat(bytes);
      parts.push(joined.subarray(0, joined.length - 1024));
    }
  }
  parts.push(Buffer.alloc(1024));
  await pipeline(Readable.from([Buffer.concat(parts)]), createGzip(), createWriteStream(target));
}

describe('safeWorkspaceName', () => {
  it('accepts plain relative paths below workspace/ and rejects everything that could escape', () => {
    expect(safeWorkspaceName('workspace/a/b.txt')).toBe('a/b.txt');
    expect(safeWorkspaceName('workspace/ünï.txt')).toBe('ünï.txt');
    for (const bad of ['workspace/', 'workspace/../x', 'workspace/a/../../x', 'workspace//x', 'workspace/./x', 'workspace/C:/x', 'workspace/a\\b', 'workspace//etc/passwd', '/etc/passwd', 'other/x', 'workspace/a\0b']) {
      expect(safeWorkspaceName(bad), bad).toBeUndefined();
    }
  });
});

describe('state bundle', () => {
  let dir: string;
  let source: WorkspaceFs;
  let target: WorkspaceFs;

  beforeEach(async () => {
    dir = await makeTempDir('state-');
    source = new WorkspaceFs(path.join(dir, 'source'));
    target = new WorkspaceFs(path.join(dir, 'target'));
    await source.init();
    await target.init();
  });
  afterEach(async () => {
    await removeDir(dir);
  });

  it('round-trips workspace files and the browser state, replacing the target workspace', async () => {
    await source.write('notes/todo.txt', encode('buy milk'));
    await source.write('deep/er/data.bin', new Uint8Array([0, 1, 2, 254, 255]));
    await source.write('ünï/côdé.txt', encode('héllo'));
    await target.write('stale.txt', encode('old'));
    const browserState = encode('{"cookies":[{"name":"session"}],"origins":[]}');
    const bundle = path.join(dir, 'bundle.tar.gz');

    const created = await createStateBundle({ workspace: source, browserState: async () => browserState, maxBytes: 1e9 }, bundle);
    expect(created).toMatchObject({ format: 'botdesk-computer-state', version: 1, workspace: { files: 3 }, browser: { storageState: true } });

    let applied: Uint8Array | undefined;
    const result = await applyStateBundle(bundle, { workspace: target, mode: 'replace', maxExtractedBytes: 1e9, applyBrowserState: async (state) => void (applied = state) });
    expect(result).toEqual({ ok: true, files: 3, bytes: 8 + 5 + 6, browserState: true });
    expect(new TextDecoder().decode(await target.read('notes/todo.txt'))).toBe('buy milk');
    expect(Array.from(await target.read('deep/er/data.bin'))).toEqual([0, 1, 2, 254, 255]);
    expect(new TextDecoder().decode(await target.read('ünï/côdé.txt'))).toBe('héllo');
    await expect(target.read('stale.txt')).rejects.toMatchObject({ code: 'not_found' });
    expect(new TextDecoder().decode(applied)).toBe(new TextDecoder().decode(browserState));
  });

  it('merges into the existing workspace when asked to', async () => {
    await source.write('new.txt', encode('n'));
    await target.write('keep.txt', encode('k'));
    const bundle = path.join(dir, 'bundle.tar.gz');
    await createStateBundle({ workspace: source, maxBytes: 1e9 }, bundle);
    const result = await applyStateBundle(bundle, { workspace: target, mode: 'merge', maxExtractedBytes: 1e9 });
    expect(result).toMatchObject({ files: 1, browserState: false });
    expect((await target.list('.')).map((e) => e.name).sort()).toEqual(['keep.txt', 'new.txt']);
  });

  it('exports an empty workspace and refuses a workspace over the limit', async () => {
    const bundle = path.join(dir, 'empty.tar.gz');
    expect(await createStateBundle({ workspace: source, maxBytes: 1e9 }, bundle)).toMatchObject({ workspace: { files: 0, bytes: 0 }, browser: { storageState: false } });
    await source.write('big.txt', encode('x'.repeat(100)));
    await expect(createStateBundle({ workspace: source, maxBytes: 50 }, path.join(dir, 'big.tar.gz'))).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('never exports links and keeps the manifest first', async () => {
    await source.write('real.txt', encode('real'));
    try {
      await symlink(path.join(source.root, 'real.txt'), path.join(source.root, 'link.txt'));
    } catch {
      /* creating links needs privileges on some Windows setups; the rest of the test still holds */
    }
    const bundle = path.join(dir, 'bundle.tar.gz');
    await createStateBundle({ workspace: source, maxBytes: 1e9 }, bundle);
    const scan = await scanStateBundle(bundle, 1e9);
    expect(scan.manifest.workspace.files).toBe(1);
    expect(scan.files).toBe(1);
  });

  it('rejects entries that would escape the workspace before touching anything', async () => {
    await target.write('precious.txt', encode('do not lose me'));
    for (const name of ['workspace/../escaped.txt', 'workspace/a/../../escaped.txt', 'workspace//etc/escaped.txt', 'workspace/C:/escaped.txt']) {
      const bundle = path.join(dir, 'evil.tar.gz');
      await writeBundle(bundle, [file(STATE_BUNDLE_ENTRIES.manifest, manifest()), file(`${STATE_BUNDLE_ENTRIES.workspacePrefix}good.txt`, 'good'), file(name, 'evil')]);
      await expect(applyStateBundle(bundle, { workspace: target, mode: 'replace', maxExtractedBytes: 1e9 }), name).rejects.toMatchObject({ code: 'bad_request' });
    }
    // The replace mode must not have wiped the workspace for a bundle that is refused.
    expect(new TextDecoder().decode(await target.read('precious.txt'))).toBe('do not lose me');
    await expect(stat(path.join(dir, 'escaped.txt'))).rejects.toBeDefined();
    expect(await readdir(dir)).not.toContain('escaped.txt');
  });

  it('ignores links and special files inside a bundle', async () => {
    const symlinkEntry = header('workspace/sneaky', 0, 0o777, 0, '2');
    symlinkEntry.write('/etc/passwd', 157, 'utf8'); // link target; would be read through the link if it were honored
    const bundle = path.join(dir, 'links.tar.gz');
    await writeBundle(bundle, [file(STATE_BUNDLE_ENTRIES.manifest, manifest()), symlinkEntry, file('workspace/real.txt', 'real')]);
    const result = await applyStateBundle(bundle, { workspace: target, mode: 'merge', maxExtractedBytes: 1e9 });
    expect(result.files).toBe(1);
    expect((await target.list('.')).map((e) => e.name)).toEqual(['real.txt']);
  });

  it('refuses archives that are not state bundles, newer versions, bad manifests and garbage', async () => {
    const make = async (name: string, entries: (TarFile | Buffer)[]): Promise<string> => {
      const target2 = path.join(dir, name);
      await writeBundle(target2, entries);
      return target2;
    };
    const opts = { workspace: target, mode: 'replace' as const, maxExtractedBytes: 1e9 };
    await expect(applyStateBundle(await make('no-manifest.tar.gz', [file('workspace/a.txt', 'a')]), opts)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('manifest.json must be the first entry') });
    await expect(applyStateBundle(await make('newer.tar.gz', [file('manifest.json', manifest({ version: 99 }))]), opts)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('version 99') });
    await expect(applyStateBundle(await make('format.tar.gz', [file('manifest.json', manifest({ format: 'something-else' }))]), opts)).rejects.toMatchObject({ message: expect.stringContaining('manifest is invalid') });
    await expect(applyStateBundle(await make('json.tar.gz', [file('manifest.json', '{not json')]), opts)).rejects.toMatchObject({ message: expect.stringContaining('not valid JSON') });
    const garbage = path.join(dir, 'garbage.tar.gz');
    await writeFile(garbage, 'this is not a gzip archive at all');
    await expect(applyStateBundle(garbage, opts)).rejects.toMatchObject({ code: 'bad_request' });
    const big = await make('big.tar.gz', [file('manifest.json', manifest()), file('workspace/big.txt', 'x'.repeat(500))]);
    await expect(applyStateBundle(big, { ...opts, maxExtractedBytes: 100 })).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('keeps file modes and writes into existing folders', async () => {
    await mkdir(path.join(target.root, 'tools'), { recursive: true });
    const bundle = path.join(dir, 'modes.tar.gz');
    await writeBundle(bundle, [file('manifest.json', manifest()), file('workspace/tools/run.sh', '#!/bin/sh\n', 0o755)]);
    await applyStateBundle(bundle, { workspace: target, mode: 'merge', maxExtractedBytes: 1e9 });
    expect((await readFile(path.join(target.root, 'tools', 'run.sh'), 'utf8'))).toBe('#!/bin/sh\n');
    if (process.platform !== 'win32') expect((await stat(path.join(target.root, 'tools', 'run.sh'))).mode & 0o111).not.toBe(0);
  });
});

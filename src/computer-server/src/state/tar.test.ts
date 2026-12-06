import { spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { createReadStream } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeDir } from '../test-support';
import { bufferContent, header, readTar, tarBytes } from './tar';
import type { TarFile } from './tar';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

async function toBuffer(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of chunks) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

async function readAll(source: AsyncIterable<Uint8Array>): Promise<{ name: string; kind: string; size: number; text: string }[]> {
  const out: { name: string; kind: string; size: number; text: string }[] = [];
  await readTar(source, async (entry, body) => {
    out.push({ name: entry.name, kind: entry.kind, size: entry.size, text: (await toBuffer(body())).toString('utf8') });
  });
  return out;
}

const file = (name: string, text: string): TarFile => ({ name, size: Buffer.byteLength(text), mode: 0o644, mtime: 1_700_000_000, content: bufferContent(encode(text)) });

describe('tar writer and reader', () => {
  it('round-trips files including empty ones, unicode names and names longer than 100 bytes', async () => {
    const long = `${'deep/'.repeat(30)}file-with-a-long-name.txt`;
    const entries = [file('a.txt', 'alpha'), file('empty.txt', ''), file('données/ünï côdé.txt', 'héllo wörld'), file(long, 'x'.repeat(1000)), file('big.bin', 'y'.repeat(70_000))];
    const archive = await toBuffer(tarBytes(entries));
    expect(archive.length % 512).toBe(0);
    const read = await readAll(Readable.from([archive]));
    expect(read.map((e) => e.name)).toEqual(['a.txt', 'empty.txt', 'données/ünï côdé.txt', long, 'big.bin']);
    expect(read.map((e) => e.text.length)).toEqual([5, 0, 11, 1000, 70_000]);
    expect(read[0]).toMatchObject({ kind: 'file', text: 'alpha' });
    expect(read[2]?.text).toBe('héllo wörld');
  });

  it('works when the archive arrives in awkward chunk sizes', async () => {
    const archive = await toBuffer(tarBytes([file('one.txt', 'first'), file('two.txt', 'second file')]));
    const pieces: Buffer[] = [];
    for (let i = 0; i < archive.length; i += 77) pieces.push(archive.subarray(i, i + 77));
    expect((await readAll(Readable.from(pieces))).map((e) => e.text)).toEqual(['first', 'second file']);
  });

  it('pads files that shrank and ignores bytes beyond the declared size', async () => {
    const shrunk: TarFile = { name: 'shrunk.txt', size: 10, mode: 0o644, mtime: 0, content: bufferContent(encode('abc')) };
    const grown: TarFile = { name: 'grown.txt', size: 3, mode: 0o644, mtime: 0, content: bufferContent(encode('abcdefgh')) };
    const read = await readAll(Readable.from([await toBuffer(tarBytes([shrunk, grown]))]));
    expect(read[0]?.text).toBe(`abc${'\0'.repeat(7)}`);
    expect(read[1]?.text).toBe('abc');
  });

  it('skips bodies the callback ignores', async () => {
    const archive = await toBuffer(tarBytes([file('skip.txt', 'z'.repeat(5000)), file('keep.txt', 'kept')]));
    const names: string[] = [];
    await readTar(Readable.from([archive]), async (entry, body) => {
      names.push(entry.name);
      if (entry.name === 'keep.txt') expect((await toBuffer(body())).toString()).toBe('kept');
    });
    expect(names).toEqual(['skip.txt', 'keep.txt']);
  });

  it('reports links and special files as "other" so the importer can refuse them', async () => {
    const link = Buffer.concat([header('evil-link', 0, 0o777, 0, '2'), Buffer.alloc(1024)]);
    const dir = Buffer.concat([header('folder/', 0, 0o755, 0, '5'), Buffer.alloc(1024)]);
    const kinds = (await readAll(Readable.from([Buffer.concat([dir.subarray(0, 512), link.subarray(0, 512), Buffer.alloc(1024)])]))).map((e) => [e.name, e.kind]);
    expect(kinds).toEqual([['folder/', 'dir'], ['evil-link', 'other']]);
  });

  it('fails on an archive that ends in the middle of a file and on too many entries', async () => {
    const archive = await toBuffer(tarBytes([file('a.txt', 'x'.repeat(3000))]));
    await expect(readAll(Readable.from([archive.subarray(0, 1200)]))).rejects.toMatchObject({ code: 'bad_request' });
    const many = await toBuffer(tarBytes([file('1', 'a'), file('2', 'b'), file('3', 'c')]));
    await expect(readTar(Readable.from([many]), async () => undefined, { maxEntries: 2 })).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(readTar(Readable.from([many]), async () => undefined, { maxTotalBytes: 2 })).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  describe('with the system tar', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await makeTempDir('tar-');
    });
    afterEach(async () => {
      await removeDir(dir);
    });

    it('produces archives that standard tools can list and read back through gzip', async () => {
      const long = `${'segment/'.repeat(20)}end.txt`;
      const target = path.join(dir, 'bundle.tar.gz');
      await pipeline(Readable.from(tarBytes([file('manifest.json', '{}'), file('workspace/notes/todo.txt', 'buy milk'), file(long, 'long')])), createGzip(), createWriteStream(target));
      const probe = spawnSync('tar', ['--version']);
      if (probe.status === 0) {
        const listing = spawnSync('tar', ['-tzf', target], { encoding: 'utf8' });
        expect(listing.status).toBe(0);
        const names = listing.stdout.split(/\r?\n/).filter(Boolean);
        expect(names).toContain('workspace/notes/todo.txt');
        expect(names).toContain(long);
      }
      const names: string[] = [];
      await readTar(createReadStream(target).pipe(createGunzip()), async (entry) => {
        names.push(entry.name);
      });
      expect(names).toEqual(['manifest.json', 'workspace/notes/todo.txt', long]);
      await writeFile(path.join(dir, 'done'), '');
    });
  });
});

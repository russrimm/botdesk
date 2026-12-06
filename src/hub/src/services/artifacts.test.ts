import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentDisposition } from '../routes/files';
import { createTestHub, type TestHub } from '../test-harness';
import { MAX_ARTIFACT_BYTES, normalizeMime, safeFileName } from './artifacts';

const blobs = vi.hoisted(() => ({
  files: new Map<string, { data: Buffer; type: string }>(),
  containers: [] as string[],
  accounts: [] as string[],
}));
vi.mock('@azure/storage-blob', () => ({
  BlobServiceClient: class {
    constructor(url: string) {
      blobs.accounts.push(url);
    }
    getContainerClient(name: string) {
      return {
        createIfNotExists: async () => {
          blobs.containers.push(name);
        },
        getBlockBlobClient: (path: string) => ({
          uploadData: async (data: Buffer, options: { blobHTTPHeaders: { blobContentType: string } }) => {
            blobs.files.set(`${name}/${path}`, { data, type: options.blobHTTPHeaders.blobContentType });
          },
          downloadToBuffer: async () => {
            const hit = blobs.files.get(`${name}/${path}`);
            if (!hit) throw new Error('BlobNotFound');
            return hit.data;
          },
          deleteIfExists: async () => {
            blobs.files.delete(`${name}/${path}`);
          },
        }),
      };
    }
  },
}));
vi.mock('@azure/identity', () => ({ DefaultAzureCredential: class {} }));

describe('artifact names and types', () => {
  it('normalizes mime types and file names', () => {
    expect(normalizeMime('IMAGE/PNG')).toBe('image/png');
    expect(normalizeMime('text/html; charset=utf-8')).toBe('text/html');
    expect(normalizeMime('not a mime')).toBe('application/octet-stream');
    expect(normalizeMime(undefined)).toBe('application/octet-stream');
    // Path separators and reserved characters never survive, whatever else stays.
    expect(safeFileName('..\\..\\evil:name?.exe')).toBe('_.._evil_name_.exe');
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('  ')).toBeUndefined();
    expect(safeFileName('a'.repeat(300))).toHaveLength(200);
    expect(contentDisposition('attachment', 'Résumé "final".pdf')).toBe(
      'attachment; filename="R_sum_ _final_.pdf"; filename*=UTF-8\'\'R%C3%A9sum%C3%A9%20%22final%22.pdf',
    );
    expect(contentDisposition('inline', undefined)).toBe('inline');
  });
});

describe('artifacts: local storage', () => {
  let th: TestHub;
  afterEach(async () => {
    await th.close();
  });

  it('keeps each user\'s files in their own directory and refuses everybody else', async () => {
    th = await createTestHub();
    const ann = await th.user();
    const mal = await th.user('mallory');
    const saved = await th.s.artifacts.save(ann.id, Buffer.from('quarterly numbers'), 'Text/Plain; charset=utf-8', '../../etc/passwd');
    expect(saved.url).toBe(`/files/${saved.id}`);

    const dir = join(th.hub.config.home, 'artifacts', ann.id);
    expect(await readdir(dir)).toEqual([saved.id]);
    expect((await readFile(join(dir, saved.id))).toString()).toBe('quarterly numbers');

    expect(await th.s.artifacts.read(ann.id, saved.id)).toMatchObject({ mime: 'text/plain', name: '_.._etc_passwd' });
    expect(Buffer.from((await th.s.artifacts.read(ann.id, saved.id))?.bytes ?? []).toString()).toBe('quarterly numbers');
    expect(await th.s.artifacts.read(mal.id, saved.id)).toBeUndefined();
    // Ids and user ids are never used as paths unchecked.
    expect(await th.s.artifacts.read(ann.id, '../' + saved.id)).toBeUndefined();
    expect(await th.s.artifacts.read(ann.id, 'art_missing')).toBeUndefined();

    await th.s.artifacts.delete(mal.id, saved.id); // not the owner: nothing happens
    expect(await th.s.artifacts.read(ann.id, saved.id)).toBeDefined();
    await th.s.artifacts.delete(ann.id, saved.id);
    expect(await th.s.artifacts.read(ann.id, saved.id)).toBeUndefined();
    await expect(stat(join(dir, saved.id))).rejects.toThrow();
  });

  it('refuses files over the size limit', async () => {
    th = await createTestHub();
    const ann = await th.user();
    await expect(th.s.artifacts.save(ann.id, new Uint8Array(MAX_ARTIFACT_BYTES + 1), 'application/pdf', 'big.pdf')).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('serves /files only to signed-in users (401 JSON otherwise) and never lists another user\'s file', async () => {
    th = await createTestHub({ env: { AUTH_MODE: 'entra', PUBLIC_BASE_URL: 'https://app.test' } });
    const owner = { 'x-ms-client-principal-id': 'oid-owner', 'x-ms-client-principal-name': 'owner@b.test' };
    const other = { 'x-ms-client-principal-id': 'oid-other', 'x-ms-client-principal-name': 'other@b.test' };
    const ownerUser = await th.hub.users.ensureUser({ externalId: 'oid-owner', name: 'owner@b.test', email: 'owner@b.test' });
    const saved = await th.s.artifacts.save(ownerUser.id, Buffer.from('hello'), 'audio/ogg', 'memo.ogg');

    const anonymous = await th.app.inject({ method: 'GET', url: saved.url });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ error: { code: 'unauthorized' } });
    expect((await th.app.inject({ method: 'GET', url: saved.url, headers: other })).statusCode).toBe(404);
    const ok = await th.app.inject({ method: 'GET', url: saved.url, headers: owner });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('audio/ogg');
    expect(String(ok.headers['content-disposition'])).toMatch(/^inline;/);
    expect(ok.headers['cache-control']).toBe('private, max-age=3600');
    expect(ok.headers['cross-origin-resource-policy']).toBe('same-origin');
  });
});

describe('artifacts: Azure Blob storage (against an in-memory fake; not validated against a live account)', () => {
  let th: TestHub;
  afterEach(async () => {
    await th.close();
    blobs.files.clear();
    blobs.containers.length = 0;
    blobs.accounts.length = 0;
  });

  it('stores per-user blobs and reads, deletes and isolates them like local files', async () => {
    th = await createTestHub({ env: { STORAGE_ACCOUNT_URL: 'https://acct.blob.core.windows.net' } });
    const ann = await th.user();
    const mal = await th.user('mallory');
    const saved = await th.s.artifacts.save(ann.id, Buffer.from('in the cloud'), 'application/pdf', 'plan.pdf');
    expect(blobs.accounts).toEqual(['https://acct.blob.core.windows.net']);
    expect(blobs.containers).toEqual(['botdesk-artifacts']);
    expect([...blobs.files.keys()]).toEqual([`botdesk-artifacts/${ann.id}/${saved.id}`]);
    expect([...blobs.files.values()][0]?.type).toBe('application/pdf');
    await expect(readdir(join(th.hub.config.home, 'artifacts'))).rejects.toThrow(); // nothing local

    expect(Buffer.from((await th.s.artifacts.read(ann.id, saved.id))?.bytes ?? []).toString()).toBe('in the cloud');
    expect(await th.s.artifacts.read(mal.id, saved.id)).toBeUndefined();
    await th.s.artifacts.delete(ann.id, saved.id);
    expect(blobs.files.size).toBe(0);
    expect(await th.s.artifacts.read(ann.id, saved.id)).toBeUndefined();
  });
});

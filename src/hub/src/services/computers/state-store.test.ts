import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStateStore, type BlobContainerLike } from './state-store';
import { createTestHub, type TestHub } from '../../test-harness';

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

describe('the computer state store', () => {
  let th: TestHub;
  beforeEach(async () => {
    th = await createTestHub();
  });
  afterEach(async () => {
    await th.close();
  });

  const file = (key: string): string => join(th.hub.config.home, 'session-state', ...key.split('/')) + '.json';

  it('round-trips binary state through sealed files under the hub home', async () => {
    const store = createStateStore(th.hub);
    expect(await store.get('usr_1/cmp_1')).toBeUndefined();

    const state = bytes(0, 255, 128, 10, 13, 0xc3, 0x28); // not valid UTF-8
    await store.put('usr_1/cmp_1', state);
    expect(await store.get('usr_1/cmp_1')).toEqual(state);

    const onDisk = await readFile(file('usr_1/cmp_1'), 'utf8');
    expect(JSON.parse(onDisk)).toMatchObject({ v: 1, alg: 'A256GCM' });
    expect(onDisk).not.toContain(Buffer.from(state).toString('base64'));

    await store.put('usr_1/cmp_1', bytes(1, 2, 3));
    expect(await store.get('usr_1/cmp_1')).toEqual(bytes(1, 2, 3));
  });

  it('binds each state to its own key, so a copied file is not accepted for another computer', async () => {
    const store = createStateStore(th.hub);
    await store.put('usr_1/cmp_1', bytes(9, 9, 9));
    await mkdir(dirname(file('usr_2/cmp_2')), { recursive: true });
    await copyFile(file('usr_1/cmp_1'), file('usr_2/cmp_2'));
    await expect(store.get('usr_2/cmp_2')).rejects.toThrow();
  });

  it('refuses keys that could leave the store', async () => {
    const store = createStateStore(th.hub);
    for (const key of ['../escape', 'usr_1/../../escape', 'a//b', '', '/abs', 'usr_1\\cmp_1']) {
      await expect(store.put(key, bytes(1))).rejects.toMatchObject({ code: 'internal' });
      await expect(store.get(key)).rejects.toMatchObject({ code: 'internal' });
    }
  });

  describe('in a Blob container', () => {
    const container = () => {
      const blobs = new Map<string, { data: Buffer; contentType: string }>();
      let failWith: unknown;
      const fake: BlobContainerLike = {
        blob: (name) => ({
          uploadData: async (data, options) => void blobs.set(name, { data, contentType: options.blobHTTPHeaders.blobContentType }),
          downloadToBuffer: async () => {
            if (failWith) throw failWith;
            const found = blobs.get(name);
            if (!found) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
            return found.data;
          },
        }),
      };
      return { blobs, fake, fail: (error: unknown) => void (failWith = error) };
    };

    it('uploads the sealed state as JSON and reads it back; a missing blob is no state', async () => {
      const { blobs, fake } = container();
      const store = createStateStore(th.hub, Promise.resolve(fake));
      expect(await store.get('usr_1/cmp_1')).toBeUndefined();

      await store.put('usr_1/cmp_1', bytes(7, 7, 7, 0, 255));
      expect([...blobs.keys()]).toEqual(['usr_1/cmp_1.json']);
      expect(blobs.get('usr_1/cmp_1.json')?.contentType).toBe('application/json');
      expect(JSON.parse(blobs.get('usr_1/cmp_1.json')?.data.toString('utf8') as string)).toMatchObject({ alg: 'A256GCM' });
      expect(await store.get('usr_1/cmp_1')).toEqual(bytes(7, 7, 7, 0, 255));
    });

    it('does not hide a storage failure as "no saved state"', async () => {
      const { fake, fail } = container();
      const store = createStateStore(th.hub, Promise.resolve(fake));
      fail(Object.assign(new Error('forbidden'), { statusCode: 403 }));
      await expect(store.get('usr_1/cmp_1')).rejects.toThrow('forbidden');
    });
  });
});

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StateBlobStore } from '@botdesk/computer-core';
import { BotdeskError } from '@botdesk/shared';
import type { HubContext } from '../../context';
import type { SealedBlob } from '../../security/crypto';

const CONTAINER = 'session-state';
const KEY_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

interface BlobLike {
  uploadData(data: Buffer, options: { blobHTTPHeaders: { blobContentType: string } }): Promise<unknown>;
  downloadToBuffer(): Promise<Buffer>;
}

export interface BlobContainerLike {
  blob(name: string): BlobLike;
}

const isNotFound = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { statusCode?: unknown }).statusCode === 404;

async function openContainer(url: string): Promise<BlobContainerLike> {
  const [{ BlobServiceClient }, { DefaultAzureCredential }] = await Promise.all([
    import('@azure/storage-blob'),
    import('@azure/identity'),
  ]);
  const container = new BlobServiceClient(url, new DefaultAzureCredential()).getContainerClient(CONTAINER);
  await container.createIfNotExists();
  return { blob: (name) => container.getBlockBlobClient(name) as unknown as BlobLike };
}

/**
 * Where an ephemeral computer (an ACA session) keeps its state between sessions: the Blob container `session-state` when
 * `STORAGE_ACCOUNT_URL` is set (not `computer-state`, which the sandbox mounts as its volume), files under
 * `<home>/session-state` otherwise. The state holds browser cookies and workspace
 * files, so it is always sealed with the hub's envelope encryption (the key never leaves the key provider) and bound to its key.
 */
export function createStateStore(hub: HubContext, container?: Promise<BlobContainerLike>): StateBlobStore {
  const url = hub.config.storageAccountUrl;
  let opened = container;
  const blobs = (): Promise<BlobContainerLike> => {
    if (!url && !opened) throw new BotdeskError('internal', 'Blob storage is not configured', 500);
    opened ??= openContainer(url as string);
    return opened;
  };
  const checked = (key: string): string => {
    if (!KEY_RE.test(key)) throw new BotdeskError('internal', 'Unexpected computer state key', 500);
    return key;
  };
  const localPath = (key: string): string => join(hub.config.home, CONTAINER, ...key.split('/')) + '.json';
  const aad = (key: string): string => `${CONTAINER}:${key}`;

  return {
    async get(key) {
      checked(key);
      let json: string | undefined;
      if (url || container) {
        try {
          json = (await (await blobs()).blob(`${key}.json`).downloadToBuffer()).toString('utf8');
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      } else {
        json = await readFile(localPath(key), 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
      }
      if (json === undefined) return undefined;
      const secret = await hub.crypto.open(JSON.parse(json) as SealedBlob, aad(key));
      return new Uint8Array(Buffer.from(secret.reveal(), 'base64'));
    },

    async put(key, data) {
      checked(key);
      const sealed = await hub.crypto.seal(Buffer.from(data).toString('base64'), aad(key));
      const json = JSON.stringify(sealed);
      if (url || container) {
        await (await blobs()).blob(`${key}.json`).uploadData(Buffer.from(json, 'utf8'), {
          blobHTTPHeaders: { blobContentType: 'application/json' },
        });
        return;
      }
      const target = localPath(key);
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.tmp`;
      await writeFile(temp, json, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, target);
    },
  };
}

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BotdeskError, LIMITS, newId, type Id } from '@botdesk/shared';
import type { HubConfig } from '../config';
import type { DocStore } from '../store/doc-store';
import { createMonotonicClock } from '../util/docs';
import type { ArtifactService } from './types';

export const ARTIFACTS_COLLECTION = 'artifacts';
const BLOB_CONTAINER = 'botdesk-artifacts';
export const MAX_ARTIFACT_BYTES = LIMITS.mail.maxTotalAttachmentBytes;

export interface StoredArtifact {
  id: string;
  userId: Id;
  mime: string;
  name?: string;
  size: number;
  createdAt: string;
  storage: 'local' | 'blob';
}

/** Raster images that are safe to display inline. Everything else downloads as an attachment. */
const INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const isInlineMime = (mime: string): boolean => INLINE_MIMES.has(mime);

export function normalizeMime(mime: string | undefined): string {
  const base = (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(base) ? base : 'application/octet-stream';
}

/** A file name without paths or control characters. */
export function safeFileName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, '_').trim().replace(/^\.+/, '');
  return cleaned ? cleaned.slice(0, 200) : undefined;
}

interface BlobLike {
  uploadData(data: Buffer, options: { blobHTTPHeaders: { blobContentType: string } }): Promise<unknown>;
  downloadToBuffer(): Promise<Buffer>;
  deleteIfExists(): Promise<unknown>;
}

/**
 * Per-user artifact storage (attachments, thumbnails). Local files under `${home}/artifacts/<userId>/<id>`, or an Azure Blob
 * container when `STORAGE_ACCOUNT_URL` is set (Entra auth through `DefaultAzureCredential`; the blob path is
 * unvalidated against a live account in this repository's tests). Access always goes through `read(userId, id)`.
 */
export class ArtifactsServiceImpl implements ArtifactService {
  readonly #clock = createMonotonicClock();
  #container: Promise<{ blob(path: string): BlobLike }> | undefined;

  constructor(
    private readonly store: DocStore,
    private readonly config: Pick<HubConfig, 'home' | 'storageAccountUrl'>,
  ) {}

  async save(userId: Id, bytes: Uint8Array, mime: string, name?: string): Promise<{ id: string; url: string }> {
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new BotdeskError('limit_exceeded', `Files can be at most ${MAX_ARTIFACT_BYTES / (1024 * 1024)} MB.`, 422);
    }
    const id = newId('art');
    const storage: StoredArtifact['storage'] = this.config.storageAccountUrl ? 'blob' : 'local';
    const fileName = safeFileName(name);
    const record: StoredArtifact = {
      id,
      userId,
      mime: normalizeMime(mime),
      ...(fileName ? { name: fileName } : {}),
      size: bytes.byteLength,
      createdAt: this.#clock(),
      storage,
    };
    if (storage === 'blob') {
      const container = await this.#blobContainer();
      await container.blob(`${userId}/${id}`).uploadData(Buffer.from(bytes), {
        blobHTTPHeaders: { blobContentType: record.mime },
      });
    } else {
      await mkdir(this.#dir(userId), { recursive: true });
      await writeFile(this.#path(userId, id), bytes);
    }
    await this.store.put(ARTIFACTS_COLLECTION, record);
    return { id, url: `/files/${id}` };
  }

  async read(userId: Id, id: string): Promise<{ bytes: Uint8Array; mime: string; name?: string } | undefined> {
    const record = await this.store.get<StoredArtifact>(ARTIFACTS_COLLECTION, id);
    if (!record || record.userId !== userId) return undefined;
    try {
      const bytes =
        record.storage === 'blob'
          ? new Uint8Array(await (await this.#blobContainer()).blob(`${userId}/${id}`).downloadToBuffer())
          : new Uint8Array(await readFile(this.#path(userId, id)));
      return { bytes, mime: record.mime, ...(record.name ? { name: record.name } : {}) };
    } catch {
      return undefined;
    }
  }

  async delete(userId: Id, id: string): Promise<void> {
    const record = await this.store.get<StoredArtifact>(ARTIFACTS_COLLECTION, id);
    if (!record || record.userId !== userId) return;
    if (record.storage === 'blob') await (await this.#blobContainer()).blob(`${userId}/${id}`).deleteIfExists();
    else await rm(this.#path(userId, id), { force: true });
    await this.store.delete(ARTIFACTS_COLLECTION, id);
  }

  #dir(userId: Id): string {
    if (!/^[A-Za-z0-9_-]+$/.test(userId)) throw new BotdeskError('internal', 'Unexpected user id', 500);
    return join(this.config.home, 'artifacts', userId);
  }

  #path(userId: Id, id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new BotdeskError('not_found', 'File not found', 404);
    return join(this.#dir(userId), id);
  }

  #blobContainer(): Promise<{ blob(path: string): BlobLike }> {
    this.#container ??= (async () => {
      const url = this.config.storageAccountUrl;
      if (!url) throw new BotdeskError('internal', 'Blob storage is not configured', 500);
      const [{ BlobServiceClient }, { DefaultAzureCredential }] = await Promise.all([
        import('@azure/storage-blob'),
        import('@azure/identity'),
      ]);
      const container = new BlobServiceClient(url, new DefaultAzureCredential()).getContainerClient(BLOB_CONTAINER);
      await container.createIfNotExists();
      return { blob: (path: string) => container.getBlockBlobClient(path) as unknown as BlobLike };
    })();
    return this.#container;
  }
}

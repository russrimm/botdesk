/**
 * State bundle (`botdesk-computer-state` v1, see `STATE_BUNDLE_*` in the protocol): a `.tar.gz` of the workspace plus the
 * browser's `storageState`. Export streams from disk to a temporary file; import streams from a file to disk.
 *
 * Import safety: only `workspace/<relative path>` entries of kind `file` are written. A name with `..`, an absolute path,
 * backslashes, drive letters or NUL bytes is rejected, links and special files are ignored, and every destination is
 * checked against the workspace root after resolving links. (Links created by other processes between the check and
 * the write are not defended against; a state is imported into a computer that is not running work.)
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { BotdeskError } from '@botdesk/shared';
import type { WorkspaceFs } from '@botdesk/computer-core/local';
import {
  PROTOCOL_VERSION,
  STATE_BUNDLE_ENTRIES,
  STATE_BUNDLE_FORMAT,
  STATE_BUNDLE_VERSION,
  stateManifestSchema,
} from '@botdesk/computer-core/remote';
import type { ImportStateBody, StateManifest } from '@botdesk/computer-core/remote';
import { bufferContent, fileContent, readTar, tarBytes } from './tar';
import type { TarFile } from './tar';

interface WorkspaceFile {
  rel: string;
  abs: string;
  size: number;
  mode: number;
  mtime: number;
}

async function listWorkspaceFiles(root: string, rel = ''): Promise<WorkspaceFile[]> {
  const dir = path.join(root, rel);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files: WorkspaceFile[] = [];
  for (const entry of entries) {
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      files.push(...(await listWorkspaceFiles(root, childRel)));
    } else if (entry.isFile()) {
      try {
        const info = await lstat(path.join(root, childRel));
        files.push({ rel: childRel, abs: path.join(root, childRel), size: info.size, mode: info.mode & 0o777 || 0o644, mtime: Math.floor(info.mtimeMs / 1000) });
      } catch {
        /* the file vanished */
      }
    }
  }
  return files;
}

export interface CreateBundleOptions {
  workspace: WorkspaceFs;
  /** Resolves the browser's `storageState` JSON; omit or return undefined when there is no browser. */
  browserState?: () => Promise<Uint8Array | undefined>;
  /** Refuse to export more than this many bytes of workspace files. */
  maxBytes: number;
}

/** Writes the bundle to `destFile`. */
export async function createStateBundle(options: CreateBundleOptions, destFile: string): Promise<StateManifest> {
  await options.workspace.init();
  const files = await listWorkspaceFiles(options.workspace.root);
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  if (bytes > options.maxBytes) {
    throw new BotdeskError('limit_exceeded', `The workspace holds ${bytes} bytes; a state bundle is limited to ${options.maxBytes}.`, 413);
  }
  const browser = options.browserState ? await options.browserState() : undefined;
  const manifest: StateManifest = {
    format: STATE_BUNDLE_FORMAT,
    version: STATE_BUNDLE_VERSION,
    createdAt: new Date().toISOString(),
    protocol: PROTOCOL_VERSION,
    workspace: { files: files.length, bytes },
    browser: { storageState: browser !== undefined },
  };
  const now = Math.floor(Date.now() / 1000);
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));

  async function* entries(): AsyncGenerator<TarFile> {
    yield { name: STATE_BUNDLE_ENTRIES.manifest, size: manifestBytes.length, mode: 0o644, mtime: now, content: bufferContent(manifestBytes) };
    if (browser) yield { name: STATE_BUNDLE_ENTRIES.browserState, size: browser.length, mode: 0o600, mtime: now, content: bufferContent(browser) };
    for (const file of files) {
      yield { name: `${STATE_BUNDLE_ENTRIES.workspacePrefix}${file.rel}`, size: file.size, mode: file.mode, mtime: file.mtime, content: fileContent(file.abs) };
    }
  }

  await mkdir(path.dirname(destFile), { recursive: true });
  await pipeline(Readable.from(tarBytes(entries())), createGzip({ level: 6 }), createWriteStream(destFile, { mode: 0o600 }));
  return manifest;
}

/** A tar entry name below `workspace/` as a safe relative path, or undefined when it must be rejected. */
export function safeWorkspaceName(name: string): string | undefined {
  if (!name.startsWith(STATE_BUNDLE_ENTRIES.workspacePrefix)) return undefined;
  const rel = name.slice(STATE_BUNDLE_ENTRIES.workspacePrefix.length);
  if (rel === '' || rel.length > 4096) return undefined;
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return undefined;
  const segments = rel.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return segments.join('/');
}

async function collect(body: AsyncIterable<Buffer>, maxBytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maxBytes) throw new BotdeskError('limit_exceeded', 'An entry of the state bundle is too large.', 413);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function parseManifest(raw: Buffer): StateManifest {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new BotdeskError('bad_request', 'The state bundle manifest is not valid JSON.', 400);
  }
  const parsed = stateManifestSchema.safeParse(json);
  if (!parsed.success) throw new BotdeskError('bad_request', 'The state bundle manifest is invalid.', 400);
  if (parsed.data.version > STATE_BUNDLE_VERSION) {
    throw new BotdeskError('bad_request', `The state bundle has version ${parsed.data.version}; this server understands up to ${STATE_BUNDLE_VERSION}.`, 400);
  }
  return parsed.data;
}

function openGunzipped(sourceFile: string): { stream: AsyncIterable<Uint8Array>; close: () => void } {
  const gunzip = createGunzip();
  const input = createReadStream(sourceFile);
  input.on('error', (error) => gunzip.destroy(error));
  input.pipe(gunzip);
  return {
    stream: gunzip,
    close: () => {
      input.destroy();
      gunzip.destroy();
    },
  };
}

/** Reads the whole bundle without writing anything: checks the manifest, every path and the total size. */
export async function scanStateBundle(sourceFile: string, maxExtractedBytes: number): Promise<{ manifest: StateManifest; files: number; bytes: number }> {
  const { stream, close } = openGunzipped(sourceFile);
  let manifest: StateManifest | undefined;
  let files = 0;
  let bytes = 0;
  try {
    await readTar(
      stream,
      async (header, body) => {
        if (!manifest) {
          if (header.name !== STATE_BUNDLE_ENTRIES.manifest || header.kind !== 'file') {
            throw new BotdeskError('bad_request', 'This is not a BotDesk state bundle (manifest.json must be the first entry).', 400);
          }
          manifest = parseManifest(await collect(body(), 1024 * 1024));
          return;
        }
        if (header.name === STATE_BUNDLE_ENTRIES.browserState || header.kind !== 'file') return;
        if (!safeWorkspaceName(header.name)) {
          throw new BotdeskError('bad_request', `The state bundle contains an unsafe path "${header.name.slice(0, 120)}".`, 400);
        }
        bytes += header.size;
        files += 1;
        if (bytes > maxExtractedBytes) throw new BotdeskError('limit_exceeded', 'The state bundle expands to more than the allowed size.', 413);
      },
      { maxTotalBytes: maxExtractedBytes + 64 * 1024 * 1024 },
    );
  } catch (error) {
    if (error instanceof BotdeskError) throw error;
    throw new BotdeskError('bad_request', 'The state bundle is not a valid gzip-compressed tar archive.', 400);
  } finally {
    close();
  }
  if (!manifest) throw new BotdeskError('bad_request', 'The state bundle is empty.', 400);
  return { manifest, files, bytes };
}

export interface ApplyBundleOptions {
  workspace: WorkspaceFs;
  applyBrowserState?: (state: Uint8Array) => Promise<void>;
  mode: 'replace' | 'merge';
  /** Upper bound on the total size of the workspace files in the bundle. */
  maxExtractedBytes: number;
}

async function emptyDirectory(dir: string): Promise<void> {
  for (const name of await readdir(dir)) await rm(path.join(dir, name), { recursive: true, force: true });
}

export async function applyStateBundle(sourceFile: string, options: ApplyBundleOptions): Promise<ImportStateBody> {
  await options.workspace.init();
  // Validate everything first so a bad bundle cannot leave a half-replaced workspace behind.
  await scanStateBundle(sourceFile, options.maxExtractedBytes);

  const root = options.workspace.root;
  const realRoot = await realpath(root);
  let browserState: Buffer | undefined;
  let files = 0;
  let bytes = 0;
  if (options.mode === 'replace') await emptyDirectory(root);

  const { stream, close } = openGunzipped(sourceFile);
  try {
    await readTar(stream, async (header, body) => {
      if (header.name === STATE_BUNDLE_ENTRIES.manifest) return;
      if (header.name === STATE_BUNDLE_ENTRIES.browserState && header.kind === 'file') {
        browserState = await collect(body(), 50 * 1024 * 1024);
        return;
      }
      if (header.kind !== 'file') return; // directories are implied by file paths; links and devices are ignored
      const rel = safeWorkspaceName(header.name);
      if (!rel) return;
      const target = options.workspace.resolve(rel);
      await mkdir(path.dirname(target), { recursive: true });
      const realDir = await realpath(path.dirname(target));
      const relative = path.relative(realRoot, realDir);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new BotdeskError('forbidden', `The state bundle path "${rel}" resolves outside the workspace.`, 403);
      }
      try {
        if ((await lstat(target)).isSymbolicLink()) await unlink(target);
      } catch {
        /* does not exist yet */
      }
      await pipeline(Readable.from(body()), createWriteStream(target, { mode: header.mode & 0o777 || 0o644 }));
      files += 1;
      bytes += header.size;
    });
  } finally {
    close();
  }

  let appliedBrowser = false;
  if (browserState && options.applyBrowserState) {
    await options.applyBrowserState(new Uint8Array(browserState));
    appliedBrowser = true;
  }
  return { ok: true, files, bytes, browserState: appliedBrowser };
}

export async function fileSize(file: string): Promise<number> {
  return (await stat(file)).size;
}

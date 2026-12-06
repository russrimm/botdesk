/**
 * File access confined to one directory (the computer's workspace).
 *
 * Paths are workspace-relative (POSIX separators in results). Absolute paths are accepted only when they resolve
 * inside the workspace. `..` traversal, absolute escapes, and symlink/junction escapes are rejected.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BotdeskError } from '@botdesk/shared';
import type { FileEntry } from '@botdesk/shared';

export const MAX_WORKSPACE_FILE_BYTES = 50 * 1024 * 1024;

/** Windows resolves these names to devices in every directory; reading `CON` would block forever. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

function outside(input: string): BotdeskError {
  return new BotdeskError(
    'forbidden',
    `Path "${input}" is outside the workspace. Use a path relative to the workspace root, for example "notes/todo.txt".`,
    403,
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

export class WorkspaceFs {
  private realRoot: string | undefined;

  constructor(readonly root: string) {}

  async init(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    this.realRoot = await fs.realpath(this.root);
  }

  /** Lexical containment check. Returns the absolute path inside the workspace. */
  resolve(input: string): string {
    if (input.includes('\0')) throw new BotdeskError('bad_request', 'Path contains a null byte.', 400);
    const absolute = path.resolve(this.root, input);
    const relative = path.relative(this.root, absolute);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw outside(input);
    if (process.platform === 'win32') {
      for (const segment of relative.split(path.sep)) {
        if (segment && (WINDOWS_DEVICE_NAME.test(segment) || /[. ]$/.test(segment))) {
          throw new BotdeskError('bad_request', `Path "${input}" contains a name that is not allowed.`, 400);
        }
      }
    }
    return absolute;
  }

  /** Workspace-relative path with `/` separators; the empty root is `.`. */
  toRelative(absolute: string): string {
    const relative = path.relative(this.root, absolute).split(path.sep).join('/');
    return relative === '' ? '.' : relative;
  }

  /** Rejects paths whose deepest existing ancestor (or the path itself) resolves outside the workspace. */
  private async assertNoLinkEscape(input: string, absolute: string): Promise<void> {
    const realRoot = this.realRoot ?? (await fs.realpath(this.root));
    let probe = absolute;
    for (;;) {
      try {
        const real = await fs.realpath(probe);
        const relative = path.relative(realRoot, real);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw outside(input);
        return;
      } catch (error) {
        if (error instanceof BotdeskError) throw error;
        if (isNodeError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          const parent = path.dirname(probe);
          if (parent === probe) throw outside(input);
          probe = parent;
          continue;
        }
        throw error;
      }
    }
  }

  private async safePath(input: string): Promise<string> {
    const absolute = this.resolve(input);
    await this.assertNoLinkEscape(input, absolute);
    return absolute;
  }

  async read(input: string): Promise<Uint8Array> {
    const absolute = await this.safePath(input);
    try {
      const stat = await fs.stat(absolute);
      if (stat.isDirectory()) throw new BotdeskError('bad_request', `"${input}" is a directory.`, 400);
      if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
        throw new BotdeskError('limit_exceeded', `"${input}" is larger than ${MAX_WORKSPACE_FILE_BYTES} bytes.`, 413);
      }
      return new Uint8Array(await fs.readFile(absolute));
    } catch (error) {
      throw this.translate(error, input);
    }
  }

  async write(input: string, data: Uint8Array): Promise<void> {
    if (data.byteLength > MAX_WORKSPACE_FILE_BYTES) {
      throw new BotdeskError('limit_exceeded', `Data is larger than ${MAX_WORKSPACE_FILE_BYTES} bytes.`, 413);
    }
    const absolute = await this.safePath(input);
    if (absolute === this.root) throw new BotdeskError('bad_request', 'Cannot write to the workspace root.', 400);
    try {
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      // Re-check after creating directories: a link could have appeared in between.
      await this.assertNoLinkEscape(input, absolute);
      await fs.writeFile(absolute, data);
    } catch (error) {
      throw this.translate(error, input);
    }
  }

  async list(input: string): Promise<FileEntry[]> {
    const absolute = await this.safePath(input);
    try {
      const entries = await fs.readdir(absolute, { withFileTypes: true });
      const result: FileEntry[] = [];
      for (const entry of entries) {
        const full = path.join(absolute, entry.name);
        try {
          const stat = await fs.lstat(full);
          result.push({
            name: entry.name,
            path: this.toRelative(full),
            size: stat.isDirectory() ? 0 : stat.size,
            isDir: stat.isDirectory(),
            mtime: stat.mtime.toISOString(),
          });
        } catch {
          /* the entry vanished between readdir and lstat */
        }
      }
      return result.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    } catch (error) {
      throw this.translate(error, input);
    }
  }

  /** A free file name inside `dir` (relative to the workspace): `report.txt`, then `report (1).txt`, ... */
  async uniqueName(dir: string, name: string): Promise<string> {
    const absoluteDir = this.resolve(dir);
    await fs.mkdir(absoluteDir, { recursive: true });
    const parsed = path.parse(name);
    for (let n = 0; n < 1000; n++) {
      const candidate = n === 0 ? name : `${parsed.name} (${n})${parsed.ext}`;
      try {
        await fs.access(path.join(absoluteDir, candidate));
      } catch {
        return candidate;
      }
    }
    return `${parsed.name}-${Date.now()}${parsed.ext}`;
  }

  private translate(error: unknown, input: string): Error {
    if (error instanceof BotdeskError) return error;
    if (isNodeError(error)) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return new BotdeskError('not_found', `"${input}" was not found.`, 404);
      if (error.code === 'EISDIR') return new BotdeskError('bad_request', `"${input}" is a directory.`, 400);
      if (error.code === 'EACCES' || error.code === 'EPERM') return new BotdeskError('forbidden', `Access to "${input}" was denied.`, 403);
    }
    return new BotdeskError('internal', `The file operation on "${input}" failed.`, 500);
  }
}

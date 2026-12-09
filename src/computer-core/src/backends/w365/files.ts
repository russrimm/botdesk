/**
 * File access on the Cloud PC. The tool catalog has no file tools: "Read a file by using `execute_shell_command` with
 * `type`; write a file by using `execute_python_code` with Python's built-in file I/O" (Learn). Shell output redirection is
 * blocked and stdout is cut at 32 KB, so files move in chunks through small Python scripts.
 *
 * SECURITY: the scripts are Hub-authored templates. Caller-controlled values (paths) are passed as base64-encoded JSON
 * that the script decodes: data, never code. File contents travel as base64 literals (the base64 alphabet contains no quote
 * or backslash). Relative paths resolve inside `~/botdesk` and may not contain `..`; absolute paths are used as given.
 * (unvalidated: the sandbox's file access on a Cloud PC image that has Python; the plain Windows 11 image has none, which the live
 * gateway reported as "Python is not installed or could not be found on this system.")
 */
import { BotdeskError } from '@botdesk/shared';
import type { FileEntry } from '@botdesk/shared';
import { isRecord } from './util';

export const FILE_SCRIPT_MARKERS = {
  read: 'botdesk:file-read',
  write: 'botdesk:file-write',
  list: 'botdesk:file-list',
} as const;

/** stdout is truncated at 32,768 characters: 24,000 raw bytes encode to 32,000 base64 characters. */
export const READ_CHUNK_BYTES = 24_000;
/** The code limit is 262,144 characters; 120,000 raw bytes encode to 160,000. */
export const WRITE_CHUNK_BYTES = 120_000;
export const MAX_LIST_ENTRIES = 500;

const PRELUDE = `import base64, json, os, sys

def _resolve(p):
    p = os.path.expandvars(p.replace('/', os.sep))
    if not os.path.isabs(p):
        p = os.path.join(os.path.expanduser('~'), 'botdesk', p)
    return os.path.normpath(p)

def _fail(code):
    print(json.dumps({'error': code}))
    sys.exit(0)
`;

function header(marker: string, args: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(args), 'utf8').toString('base64');
  return `# ${marker}\n${PRELUDE}\nargs = json.loads(base64.b64decode('${encoded}').decode('utf-8'))\n`;
}

/** Rejects paths the scripts must not receive. */
export function assertFilePath(path: unknown): string {
  if (typeof path !== 'string' || path.trim() === '') throw new BotdeskError('bad_request', 'A file path is required.', 400);
  if (path.includes('\0')) throw new BotdeskError('bad_request', 'The file path is not valid.', 400);
  const absolute = /^([a-zA-Z]:)?[\\/]/.test(path);
  if (!absolute && path.split(/[\\/]/).includes('..')) {
    throw new BotdeskError('forbidden', `Path "${path}" is outside the workspace.`, 403);
  }
  return path;
}

export function readChunkScript(path: string, offset: number, length: number): string {
  return `${header(FILE_SCRIPT_MARKERS.read, { path, offset, length })}
try:
    target = _resolve(args['path'])
    if not os.path.isfile(target):
        _fail('not_found')
    size = os.path.getsize(target)
    with open(target, 'rb') as handle:
        handle.seek(args['offset'])
        data = handle.read(args['length'])
    print(json.dumps({'size': size, 'data': base64.b64encode(data).decode('ascii')}))
except PermissionError:
    _fail('forbidden')
except OSError:
    _fail('io')
`;
}

export function writeChunkScript(path: string, data: Uint8Array, first: boolean): string {
  const encoded = Buffer.from(data).toString('base64');
  return `${header(FILE_SCRIPT_MARKERS.write, { path, first })}
DATA = '${encoded}'
try:
    target = _resolve(args['path'])
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, 'wb' if args['first'] else 'ab') as handle:
        handle.write(base64.b64decode(DATA))
    print(json.dumps({'ok': True, 'size': os.path.getsize(target), 'path': target.replace(os.sep, '/')}))
except PermissionError:
    _fail('forbidden')
except OSError:
    _fail('io')
`;
}

export function listScript(path: string): string {
  return `${header(FILE_SCRIPT_MARKERS.list, { path, max: MAX_LIST_ENTRIES })}
import datetime
try:
    target = _resolve(args['path'])
    if not os.path.exists(target):
        _fail('not_found')
    if not os.path.isdir(target):
        _fail('not_a_directory')
    entries = []
    for entry in os.scandir(target):
        try:
            stat = entry.stat()
            is_dir = entry.is_dir()
            entries.append({'name': entry.name, 'path': entry.path.replace('\\\\', '/'), 'size': 0 if is_dir else stat.st_size, 'isDir': is_dir, 'mtime': datetime.datetime.fromtimestamp(stat.st_mtime, datetime.timezone.utc).isoformat()})
        except OSError:
            continue
    entries.sort(key=lambda item: (not item['isDir'], item['name'].lower()))
    entries = entries[:args['max']]
    out = json.dumps(entries)
    while len(out) > 30000 and entries:
        entries.pop()
        out = json.dumps(entries)
    print(out)
except PermissionError:
    _fail('forbidden')
except OSError:
    _fail('io')
`;
}

function parseJsonOutput(stdout: string): unknown {
  try {
    return JSON.parse(stdout.trim()) as unknown;
  } catch {
    return undefined;
  }
}

function scriptError(path: string, code: string): BotdeskError {
  switch (code) {
    case 'not_found':
      return new BotdeskError('not_found', `"${path}" was not found.`, 404);
    case 'not_a_directory':
      return new BotdeskError('bad_request', `"${path}" is not a directory.`, 400);
    case 'forbidden':
      return new BotdeskError('forbidden', `Access to "${path}" was denied on the Cloud PC.`, 403);
    default:
      return new BotdeskError('computer_unavailable', `The Cloud PC could not access "${path}".`, 503);
  }
}

export function parseReadChunk(path: string, stdout: string): { size: number; data: Uint8Array } {
  const value = parseJsonOutput(stdout);
  if (isRecord(value) && typeof value['error'] === 'string') throw scriptError(path, value['error']);
  if (!isRecord(value) || typeof value['size'] !== 'number' || typeof value['data'] !== 'string') {
    throw new BotdeskError('computer_unavailable', 'The Cloud PC returned an unreadable file chunk (is Python installed?).', 503);
  }
  return { size: value['size'], data: new Uint8Array(Buffer.from(value['data'], 'base64')) };
}

/** Returns the absolute path the script wrote to (environment variables and `~/botdesk` resolved on the Cloud PC). */
export function parseWriteChunk(path: string, stdout: string): string {
  const value = parseJsonOutput(stdout);
  if (isRecord(value) && typeof value['error'] === 'string') throw scriptError(path, value['error']);
  if (!isRecord(value) || value['ok'] !== true) {
    throw new BotdeskError('computer_unavailable', 'The Cloud PC could not write the file (is Python installed?).', 503);
  }
  return typeof value['path'] === 'string' ? value['path'] : path;
}

export function parseList(path: string, stdout: string): FileEntry[] {
  const value = parseJsonOutput(stdout);
  if (isRecord(value) && typeof value['error'] === 'string') throw scriptError(path, value['error']);
  if (!Array.isArray(value)) throw new BotdeskError('computer_unavailable', 'The Cloud PC returned an unreadable directory listing (is Python installed?).', 503);
  const entries: FileEntry[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item['name'] !== 'string') continue;
    entries.push({
      name: item['name'],
      path: typeof item['path'] === 'string' ? item['path'] : item['name'],
      size: typeof item['size'] === 'number' ? item['size'] : 0,
      isDir: item['isDir'] === true,
      mtime: typeof item['mtime'] === 'string' ? item['mtime'] : new Date(0).toISOString(),
    });
  }
  return entries;
}

/** Which Hub-side script a Python source is, from its leading marker (test doubles use this). */
export function fileScriptMarker(source: string): string | undefined {
  return /^#\s*(botdesk:file-[a-z]+)/.exec(source)?.[1];
}

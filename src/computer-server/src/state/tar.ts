/**
 * A small POSIX tar (ustar + PAX long names) writer and reader, streaming, no dependencies, same behavior on Windows
 * and Linux. Used for the state bundle (`.tar.gz`). The reader reports raw entry names; the caller decides what to
 * accept (the state importer rejects anything that could escape the workspace).
 */
import { createReadStream } from 'node:fs';
import { BotdeskError } from '@botdesk/shared';

const BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK);

export interface TarFile {
  /** Path inside the archive, `/` separated, no leading slash. */
  name: string;
  size: number;
  /** Permission bits, for example 0o644. */
  mode: number;
  /** Seconds since the epoch. */
  mtime: number;
  /** Yields the content. Writes exactly `size` bytes: extra data is ignored, missing data is zero-padded. */
  content: () => AsyncIterable<Uint8Array>;
}

export function bufferContent(data: Uint8Array): () => AsyncIterable<Uint8Array> {
  return async function* () {
    yield data;
  };
}

export function fileContent(file: string): () => AsyncIterable<Uint8Array> {
  return () => createReadStream(file);
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const digits = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  if (digits.length > length - 1) throw new BotdeskError('limit_exceeded', 'A value is too large for the tar header.', 413);
  target.write(digits, offset, 'ascii');
  target[offset + length - 1] = 0;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyLength = Buffer.byteLength(body);
  let length = bodyLength + String(bodyLength).length;
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength;
  return Buffer.from(`${length}${body}`);
}

export function header(name: string, size: number, mode: number, mtime: number, type: string): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name.slice(0, 100), 0, 'utf8');
  writeOctal(block, 100, 8, mode);
  writeOctal(block, 108, 8, 0); // uid
  writeOctal(block, 116, 8, 0); // gid
  writeOctal(block, 124, 12, size);
  writeOctal(block, 136, 12, mtime);
  block.fill(0x20, 148, 156); // checksum placeholder
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += block[i] as number;
  block.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

function padding(size: number): Buffer {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest);
}

function isPlainName(name: string): boolean {
  return /^[\x20-\x7e]*$/.test(name) && Buffer.byteLength(name) <= 100;
}

/** Yields the bytes of a complete tar archive for `files`. */
export async function* tarBytes(files: AsyncIterable<TarFile> | Iterable<TarFile>): AsyncGenerator<Buffer> {
  for await (const file of files as AsyncIterable<TarFile>) {
    if (!isPlainName(file.name)) {
      const record = paxRecord('path', file.name);
      yield header(`PaxHeader/${file.name.slice(0, 60).replace(/[^\x20-\x7e]/g, '_')}`, record.length, 0o644, file.mtime, 'x');
      yield record;
      yield padding(record.length);
    }
    yield header(isPlainName(file.name) ? file.name : file.name.slice(0, 40).replace(/[^\x20-\x7e]/g, '_'), file.size, file.mode, file.mtime, '0');
    let remaining = file.size;
    for await (const chunk of file.content()) {
      if (remaining <= 0) break;
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      remaining -= part.length;
      yield Buffer.from(part.buffer, part.byteOffset, part.byteLength);
    }
    if (remaining > 0) yield Buffer.alloc(remaining); // the file shrank while it was being read
    yield padding(file.size);
  }
  yield ZERO_BLOCK;
  yield ZERO_BLOCK;
}

// ---------------------------------------------------------------------------------------------------------------
// reader
// ---------------------------------------------------------------------------------------------------------------

export interface TarEntryHeader {
  name: string;
  size: number;
  mode: number;
  mtime: number;
  /** `file`: regular file; `dir`: directory; `other`: link, device, fifo, ... (never extracted). */
  kind: 'file' | 'dir' | 'other';
}

class ByteQueue {
  private chunks: Buffer[] = [];
  private length = 0;
  private done = false;
  private readonly iterator: AsyncIterator<Uint8Array>;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.iterator.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.length += chunk.length;
    }
    return true;
  }

  /** Exactly `n` bytes, or fewer at the end of the stream. */
  async read(n: number): Promise<Buffer> {
    while (this.length < n && (await this.fill())) {
      /* keep filling */
    }
    return this.take(Math.min(n, this.length));
  }

  /** Between 1 and `n` bytes, or an empty buffer at the end of the stream. */
  async readSome(n: number): Promise<Buffer> {
    while (this.length === 0 && (await this.fill())) {
      /* keep filling */
    }
    return this.take(Math.min(n, this.length));
  }

  private take(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let need = n;
    while (need > 0) {
      const head = this.chunks[0] as Buffer;
      if (head.length <= need) {
        parts.push(head);
        need -= head.length;
        this.chunks.shift();
      } else {
        parts.push(head.subarray(0, need));
        this.chunks[0] = head.subarray(need);
        need = 0;
      }
    }
    this.length -= n;
    return parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts);
  }
}

function readString(block: Buffer, offset: number, length: number): string {
  const end = block.indexOf(0, offset);
  return block.toString('utf8', offset, end === -1 || end > offset + length ? offset + length : end);
}

function readOctal(block: Buffer, offset: number, length: number): number {
  const text = block.toString('ascii', offset, offset + length).replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  const value = Number.parseInt(text, 8);
  if (!Number.isFinite(value) || value < 0) throw new BotdeskError('bad_request', 'The archive has a corrupt header.', 400);
  return value;
}

function parsePax(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.toString('ascii', offset, space), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > data.length) break;
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return result;
}

export interface ReadTarLimits {
  maxEntries?: number;
  maxTotalBytes?: number;
}

/**
 * Walks a (decompressed) tar stream. `onEntry` receives each header and `body()` that yields the entry's data; it may
 * ignore the body. Entries of kind `other` are passed too, so the caller can reject them.
 */
export async function readTar(
  source: AsyncIterable<Uint8Array>,
  onEntry: (header: TarEntryHeader, body: () => AsyncGenerator<Buffer>) => Promise<void>,
  limits: ReadTarLimits = {},
): Promise<void> {
  const queue = new ByteQueue(source);
  const maxEntries = limits.maxEntries ?? 500_000;
  const maxTotal = limits.maxTotalBytes ?? Number.MAX_SAFE_INTEGER;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let entries = 0;
  let total = 0;
  for (;;) {
    const block = await queue.read(BLOCK);
    if (block.length < BLOCK) return; // truncated or empty stream: nothing more to read
    if (block.equals(ZERO_BLOCK)) return;
    const type = String.fromCharCode(block[156] || 0x30);
    const size = readOctal(block, 124, 12);
    const padded = Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x' || type === 'g' || type === 'L') {
      if (size > 1024 * 1024) throw new BotdeskError('bad_request', 'The archive has an oversized extended header.', 400);
      const data = await queue.read(padded);
      const content = data.subarray(0, size);
      if (type === 'x') pax = parsePax(content);
      else if (type === 'L') longName = content.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }

    const prefix = readString(block, 345, 155);
    const baseName = readString(block, 0, 100);
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    const effectiveSize = pax.size !== undefined ? Number.parseInt(pax.size, 10) : size;
    const effectivePadded = Math.ceil(effectiveSize / BLOCK) * BLOCK;
    pax = {};
    longName = undefined;

    if (++entries > maxEntries) throw new BotdeskError('limit_exceeded', 'The archive has too many entries.', 413);
    total += effectiveSize;
    if (total > maxTotal) throw new BotdeskError('limit_exceeded', 'The archive is larger than allowed.', 413);

    const kind: TarEntryHeader['kind'] = type === '0' || type === '\0' || type === '7' ? 'file' : type === '5' ? 'dir' : 'other';
    let consumed = 0;
    const body = async function* (): AsyncGenerator<Buffer> {
      while (consumed < effectiveSize) {
        const chunk = await queue.readSome(Math.min(1024 * 1024, effectiveSize - consumed));
        if (chunk.length === 0) throw new BotdeskError('bad_request', 'The archive ends in the middle of a file.', 400);
        consumed += chunk.length;
        yield chunk;
      }
    };
    await onEntry({ name, size: effectiveSize, mode: readOctal(block, 100, 8), mtime: readOctal(block, 136, 12), kind }, body);
    // Skip whatever the callback did not read, then the block padding.
    while (consumed < effectiveSize) {
      const chunk = await queue.readSome(Math.min(1024 * 1024, effectiveSize - consumed));
      if (chunk.length === 0) throw new BotdeskError('bad_request', 'The archive ends in the middle of a file.', 400);
      consumed += chunk.length;
    }
    const skip = effectivePadded - effectiveSize;
    if (skip > 0) await queue.read(skip);
  }
}

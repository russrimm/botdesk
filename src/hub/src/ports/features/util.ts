import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Injectable millisecond clock (tests drive time without sleeping). */
export type Now = () => number;

export const systemNow: Now = () => Date.now();

export const isoAt = (ms: number): string => new Date(ms).toISOString();

export const sha256Hex = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');

/** Constant-time string comparison (equal-length digests are compared; lengths are not secret). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** URL-safe random token made of `bytes` random bytes. */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

export function truncate(text: string, max: number, ellipsis = '…'): string {
  return text.length <= max
    ? text
    : `${text.slice(0, Math.max(0, max - ellipsis.length))}${ellipsis}`;
}

// eslint-disable-next-line no-control-regex -- the point of these helpers is to match control characters
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Replace every control character (including CR, LF, tab and NUL) with `replacement`. */
export const stripControlChars = (text: string, replacement = ''): string =>
  text.replace(CONTROL_CHARS, replacement);

/** Collapse whitespace and cut to `max` characters. */
export function oneLine(text: string, max = 200): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max);
}

export function errorMessage(err: unknown, max = 300): string {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown error';
  return oneLine(message, max);
}

/** Strip the stored-document bookkeeping and return a shallow copy limited to `keys`. */
export function pick<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) if (key in source) out[key] = source[key];
  return out;
}

/** Lowercased address part of `Name <addr@host>` or a bare address; null when none can be found. */
export function addressOf(value: string): string | null {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
  const raw = (angle?.[1] ?? value).trim().toLowerCase();
  return /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(raw) ? raw : null;
}

/** Runs async work one at a time (in-process critical sections such as claiming a unique name). */
export class Mutex {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work, work);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

/** The result of `work`, or undefined when it takes longer than `ms` (the timer never keeps the process alive). */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

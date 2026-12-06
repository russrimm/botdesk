/** Small helpers for the local Chromium computer. */
import type { MouseButton } from '@botdesk/shared';

/** A failure with a message that is safe and useful to show to a model (as opposed to a raw Playwright error). */
export class ActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionError';
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Rejects after `ms`; the underlying work is not cancelled, but the caller is released. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ActionError(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * First line of an error, without Playwright's `page.goto:`-style prefix and call log, capped in length.
 * Never use this for errors raised while handling a secret.
 */
export function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const first = (raw.split('\n')[0] ?? '').replace(/^(?:browserContext|page|locator|frame|elementHandle|keyboard|mouse)\.\w+:\s*/, '').trim();
  const text = first || 'The action failed.';
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/** Accepts `example.com/path`, `localhost:3000`, and full http(s) URLs; refuses every other scheme. */
export function normalizeNavigationUrl(raw: string): string {
  const input = raw.trim();
  if (!input) throw new ActionError('The URL is empty.');
  if (input.toLowerCase() === 'about:blank') return 'about:blank';
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(input);
  const candidate = hasScheme ? input : `https://${input.replace(/^\/\//, '')}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new ActionError('The URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ActionError(`Only http and https pages can be opened (not ${url.protocol.replace(':', '')}:).`);
  }
  return url.href;
}

const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** A safe single file name for a download (no separators, no reserved characters, no device names). */
export function sanitizeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  if (cleaned.length > 120) {
    const dot = cleaned.lastIndexOf('.');
    const ext = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : '';
    cleaned = `${cleaned.slice(0, 120 - ext.length)}${ext}`;
  }
  if (!cleaned) return 'download';
  return WINDOWS_DEVICE_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
}

export type ButtonTarget = { kind: 'mouse'; button: 'left' | 'right' | 'middle' } | { kind: 'history'; direction: 'back' | 'forward' };

export function mapButton(button: MouseButton | undefined): ButtonTarget {
  switch (button) {
    case 'right':
      return { kind: 'mouse', button: 'right' };
    case 'middle':
      return { kind: 'mouse', button: 'middle' };
    case 'back':
      return { kind: 'history', direction: 'back' };
    case 'forward':
      return { kind: 'history', direction: 'forward' };
    default:
      return { kind: 'mouse', button: 'left' };
  }
}

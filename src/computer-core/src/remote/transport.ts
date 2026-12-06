/**
 * `Transport`: how a `RemoteComputer` reaches its computer-server. A fetch-like function bound to one base URL that
 * adds the host's authentication (a bearer token, an Entra token for the sandbox ingress, the session identifier)
 * and retries transient failures with exponential backoff.
 *
 * Provisioners return a `Transport`; tests can pass any object with the same shape.
 */
import { BotdeskError } from '@botdesk/shared';

export interface TransportRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Per-attempt timeout in ms (covers reading the body unless `stream`). 0 disables it. Default: the transport's. */
  timeoutMs?: number;
  /** Return the response with its body still streaming (Server-Sent Events). The timeout then covers the headers only. */
  stream?: boolean;
  /**
   * `auto` (default): idempotent methods retry network errors and 502/503/504/429; other methods retry only when the
   * request cannot have been processed (connection refused, 429/502/503). `never`/`always` override that.
   */
  retry?: 'auto' | 'never' | 'always';
}

export interface Transport {
  /** Origin (plus optional path prefix) of the computer-server, no trailing slash. Secrets are only ever sent here. */
  readonly baseUrl: string;
  /** `path` is relative to `baseUrl` and starts with `/` (for example `/v1/status`). Never follows redirects. */
  fetch(path: string, init?: TransportRequestInit): Promise<Response>;
}

export type HeaderSource =
  | Record<string, string>
  | (() => Record<string, string> | Promise<Record<string, string>>);

export interface FetchTransportOptions {
  baseUrl: string;
  /** Static headers or a function evaluated per attempt (token refresh). */
  headers?: HeaderSource;
  /** Query parameters appended to every request (for example the ACA session `identifier`). */
  query?: Record<string, string>;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Retries after the first attempt. Default 3. */
  retries?: number;
  /** First backoff delay in ms (doubles each retry, with jitter). Default 250. */
  retryDelayMs?: number;
  /** Upper bound of one backoff delay. Default 4000. */
  maxRetryDelayMs?: number;
  /** Per-attempt timeout in ms. Default 30000. */
  timeoutMs?: number;
  /** Replaceable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const RETRY_STATUS_ANY_METHOD = new Set([429, 502, 503]);
/** Error codes that prove the request never reached the server, so retrying cannot repeat a side effect. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function describeNetworkError(error: unknown): string {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return code ? `${code}` : message.split('\n')[0] || 'network error';
}

class AttemptTimeout extends Error {}

export function createFetchTransport(options: FetchTransportOptions): Transport {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const retries = options.retries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 4000;
  const defaultTimeoutMs = options.timeoutMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;

  const resolveHeaders = async (): Promise<Record<string, string>> => {
    const source = options.headers;
    if (!source) return {};
    return typeof source === 'function' ? await source() : source;
  };

  const backoff = (attempt: number, retryAfter: string | null): number => {
    const seconds = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
    const base = Math.min(maxRetryDelayMs, retryDelayMs * 2 ** attempt);
    return Math.round(base * (0.5 + Math.random() * 0.5));
  };

  return {
    baseUrl,
    async fetch(path: string, init: TransportRequestInit = {}): Promise<Response> {
      const method = (init.method ?? 'GET').toUpperCase();
      const idempotent = IDEMPOTENT.has(method);
      const policy = init.retry ?? 'auto';
      const timeoutMs = init.timeoutMs ?? defaultTimeoutMs;
      const url = new URL(`${baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
      for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);

      let lastFailure = 'no attempt was made';
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (init.signal?.aborted) throw new BotdeskError('computer_unavailable', 'The request was cancelled.', 499);
        const headers = { ...(await resolveHeaders()), ...(init.headers ?? {}) };
        const controller = new AbortController();
        const onAbort = (): void => controller.abort(init.signal?.reason);
        init.signal?.addEventListener('abort', onAbort, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = (): void => {
          if (timeoutMs > 0) {
            timer = setTimeout(() => controller.abort(new AttemptTimeout()), timeoutMs);
            timer.unref?.();
          }
        };
        const disarm = (): void => {
          if (timer) clearTimeout(timer);
          timer = undefined;
        };
        const done = (): void => {
          disarm();
          init.signal?.removeEventListener('abort', onAbort);
        };

        let retryAfter: string | null = null;
        try {
          arm();
          const response = await doFetch(url, {
            method,
            headers,
            ...(init.body === undefined ? {} : { body: init.body as BodyInit }),
            redirect: 'manual',
            signal: controller.signal,
          });
          if (init.stream) disarm(); // the caller's signal keeps controlling the open stream
          const retryStatus =
            RETRY_STATUS_ANY_METHOD.has(response.status) || (idempotent && response.status === 504);
          if (retryStatus && policy !== 'never' && attempt < retries) {
            retryAfter = response.headers.get('retry-after');
            await response.arrayBuffer().catch(() => undefined);
            lastFailure = `HTTP ${response.status}`;
          } else if (init.stream) {
            return response;
          } else {
            const bytes = await response.arrayBuffer();
            done();
            const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
            return new Response(nullBody ? null : bytes, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          }
        } catch (error) {
          done();
          if (init.signal?.aborted) throw new BotdeskError('computer_unavailable', 'The request was cancelled.', 499);
          const timedOut = controller.signal.reason instanceof AttemptTimeout;
          lastFailure = timedOut ? `no answer within ${timeoutMs} ms` : describeNetworkError(error);
          const code = errorCode(error);
          const neverSent = code !== undefined && NEVER_SENT.has(code);
          const retryable = policy === 'always' || (policy === 'auto' && (idempotent || neverSent));
          if (!retryable || attempt >= retries) {
            throw new BotdeskError('computer_unavailable', `The computer could not be reached (${lastFailure}).`, 503);
          }
        }

        // Every other path above returned or threw: this attempt failed in a way that is worth another try.
        done();
        await sleep(backoff(attempt, retryAfter));
      }
      throw new BotdeskError('computer_unavailable', `The computer could not be reached (${lastFailure}).`, 503);
    },
  };
}

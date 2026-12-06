import type { Endpoint, ErrorCode, QueryOf, ReqOf, ResOf } from '@botdesk/shared';
import { parseEndpoint } from '@botdesk/shared';

export type ApiErrorCode = ErrorCode | 'network' | 'invalid_response';

/** Thrown for every failed call. Mirrors the hub's `{ error: { code, message } }` body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

type PathParams<P extends string> = P extends `${string}:${infer Param}/${infer Rest}`
  ? Param | PathParams<`/${Rest}`>
  : P extends `${string}:${infer Param}`
    ? Param
    : never;
type PathOf<K extends string> = K extends `${string} ${infer P}` ? P : never;
export type ParamsOf<K extends Endpoint> = PathParams<PathOf<K>>;

export type ApiOptions<K extends Endpoint> = ([ParamsOf<K>] extends [never]
  ? { params?: undefined }
  : { params: Record<ParamsOf<K>, string | number> }) &
  ([ReqOf<K>] extends [undefined] ? { body?: undefined } : { body: ReqOf<K> }) &
  ([QueryOf<K>] extends [undefined] ? { query?: undefined } : { query?: QueryOf<K> }) & {
    signal?: AbortSignal;
  };

type ApiArgs<K extends Endpoint> = Record<never, never> extends ApiOptions<K>
  ? [opts?: ApiOptions<K>]
  : [opts: ApiOptions<K>];

/** Typed REST helper: `api('GET /api/bots/:botId', { params: { botId } })`. */
export type ApiFn = <K extends Endpoint>(endpoint: K, ...args: ApiArgs<K>) => Promise<ResOf<K>>;

export interface ApiClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Called for every ApiError before it is thrown (the app uses it to catch expired sessions). */
  onError?: (error: ApiError) => void;
}

interface RawOptions {
  params?: Record<string, string | number>;
  query?: Record<string, string | undefined | null>;
  body?: unknown;
  signal?: AbortSignal;
}

/** Substitute `:params` and append the query string. Exported for tests. */
export function buildRequest(
  endpoint: string,
  params?: Record<string, string | number>,
  query?: Record<string, string | undefined | null>,
): { method: string; url: string } {
  const { method, path } = parseEndpoint(endpoint);
  const url = path.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === null || value === '') {
      throw new TypeError(`Missing path parameter "${name}" for ${endpoint}`);
    }
    return encodeURIComponent(String(value));
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return { method, url: qs ? `${url}?${qs}` : url };
}

const STATUS_CODES: Record<number, ErrorCode> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  429: 'rate_limited',
};

function toApiError(status: number, text: string): ApiError {
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  const body = parsed as { error?: { code?: string; message?: string; details?: unknown } } | undefined;
  if (body && typeof body === 'object' && body.error && typeof body.error === 'object') {
    const { code, message, details } = body.error;
    return new ApiError(
      status,
      (code as ApiErrorCode | undefined) ?? STATUS_CODES[status] ?? 'internal',
      message ?? 'Request failed',
      details,
    );
  }
  return new ApiError(
    status,
    STATUS_CODES[status] ?? 'internal',
    status >= 500 ? 'BotDesk hit a server error.' : 'Request failed',
  );
}

export function createApi(options: ApiClientOptions = {}): ApiFn {
  const call = async (endpoint: string, raw: RawOptions = {}): Promise<unknown> => {
    const { method, url } = buildRequest(endpoint, raw.params, raw.query);
    const hasBody = raw.body !== undefined;
    const doFetch =
      options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    let response: Response;
    try {
      response = await doFetch(`${options.baseUrl ?? ''}${url}`, {
        method,
        headers: hasBody
          ? { accept: 'application/json', 'content-type': 'application/json' }
          : { accept: 'application/json' },
        body: hasBody ? JSON.stringify(raw.body) : undefined,
        credentials: 'same-origin',
        // The REST contract never redirects. Behind Entra sign-in an expired session does, to the login page.
        redirect: 'manual',
        signal: raw.signal,
      });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
      const error = new ApiError(0, 'network', 'Can’t reach BotDesk right now. Check your connection and try again.');
      options.onError?.(error);
      throw error;
    }
    if (response.type === 'opaqueredirect') {
      const error = new ApiError(401, 'unauthorized', 'Your session expired. Sign in again to continue.');
      options.onError?.(error);
      throw error;
    }
    const text = await response.text();
    if (!response.ok) {
      const error = toApiError(response.status, text);
      options.onError?.(error);
      throw error;
    }
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      const error = new ApiError(response.status, 'invalid_response', 'BotDesk sent a response this app can’t read.');
      options.onError?.(error);
      throw error;
    }
  };
  return ((endpoint: string, opts?: RawOptions) => call(endpoint, opts)) as ApiFn;
}

/** Default client: resolves `globalThis.fetch` at call time so tests can stub it. */
export const api: ApiFn = ((endpoint: string, opts?: RawOptions) =>
  (createApi() as unknown as (e: string, o?: RawOptions) => Promise<unknown>)(endpoint, opts)) as ApiFn;

const FRIENDLY: Partial<Record<ApiErrorCode, string>> = {
  network: 'Can’t reach BotDesk right now. Check your connection and try again.',
  unauthorized: 'Your session expired. Sign in again to continue.',
  forbidden: 'You don’t have access to that.',
  not_found: 'That item is gone. It may have been deleted.',
  conflict: 'That changed somewhere else. Refresh and try again.',
  rate_limited: 'Slow down a little and try again in a moment.',
  computer_unavailable: 'Your Bot’s computer isn’t running. Start it from Settings, then try again.',
  policy_denied: 'Your policies don’t allow that.',
  domain_mismatch: 'That sign-in belongs to a different site, so it wasn’t used.',
  model_error: 'The model had trouble with that. Try again in a moment.',
};

/** User-facing copy for any thrown value. */
export function friendlyError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'bad_request' || error.code === 'limit_exceeded') return error.message;
    return FRIENDLY[error.code] ?? error.message;
  }
  if (error instanceof Error) return error.message;
  return 'Something went wrong. Try again.';
}

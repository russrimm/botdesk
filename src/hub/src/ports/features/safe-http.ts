/**
 * SSRF-safe outbound HTTP for server-side fetches that a user can aim (watched pages, remote MCP connectors, web push
 * endpoints). Protections:
 *  - only http(s) URLs without embedded credentials; private, loopback, link-local and metadata destinations are refused
 *    (`isPrivateHost` of `@botdesk/computer-core`), and cloud metadata endpoints are refused even when private networks
 *    are allowed for development;
 *  - DNS answers are validated INSIDE the socket's `lookup`, so the address that was checked is the address that is
 *    connected to (no DNS-rebinding window between check and use);
 *  - redirects are followed manually (max 5) and every hop is validated again; credentials never follow a cross-origin hop;
 *  - response bodies are streamed so callers can cap size and time.
 */
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { pipeline, Readable } from 'node:stream';
import zlib from 'node:zlib';
import { BotdeskError } from '@botdesk/shared';
import { isPrivateAddress, isPrivateHost } from '@botdesk/computer-core';

export type SafeFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;
export type LookupFn = (hostname: string, options: LookupOptions, callback: LookupCallback) => void;

export interface SafeHttpOptions {
  /** Permit loopback / RFC 1918 destinations (tests and explicit dev opt-in). Metadata endpoints stay blocked. */
  allowPrivate?: boolean;
  /** Default `['https:', 'http:']`. */
  protocols?: readonly ('http:' | 'https:')[];
  /** Default 5. */
  maxRedirects?: number;
  /** Time allowed until response headers arrive (default 30 s). Streams may then stay open. */
  headersTimeoutMs?: number;
  /** DNS resolver (tests inject a fake to simulate rebinding). */
  lookup?: LookupFn;
}

const METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'metadata.azure.com',
]);

/** Destinations that stay blocked even with `allowPrivate`: cloud metadata services and link-local space. */
function isMetadataAddress(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (METADATA_HOSTS.has(h)) return true;
  if (isIP(h) === 4) return h.startsWith('169.254.') || h === '168.63.129.16';
  if (isIP(h) === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped?.[1]) return isMetadataAddress(mapped[1]);
    return h.startsWith('fe80:') || h === 'fd00:ec2::254';
  }
  return false;
}

function blocked(message: string): BotdeskError {
  return new BotdeskError('policy_denied', message, 403);
}

function invalid(message: string): BotdeskError {
  return new BotdeskError('bad_request', message, 400);
}

/** Synchronous URL screening (scheme, credentials, literal/private/metadata hosts). Throws `bad_request` / `policy_denied`. */
export function assertSafeUrl(input: string | URL, options: SafeHttpOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalid('That is not a valid URL.');
  }
  const protocols = options.protocols ?? ['https:', 'http:'];
  if (!(protocols as readonly string[]).includes(url.protocol)) {
    throw invalid(
      `Only ${protocols.map((p) => p.replace(':', '')).join(' and ')} URLs are allowed.`,
    );
  }
  if (url.username || url.password)
    throw invalid('URLs with embedded credentials are not allowed.');
  if (isMetadataAddress(url.hostname)) throw blocked('That destination is not allowed.');
  if (!options.allowPrivate && isPrivateHost(url.hostname)) {
    throw blocked('Private, loopback and internal addresses are not allowed.');
  }
  return url;
}

/** DNS lookup that refuses private/metadata answers (the connected address is the validated address). */
export function createGuardedLookup(options: SafeHttpOptions = {}): LookupFn {
  const base: LookupFn = options.lookup ?? ((host, opts, cb) => dnsLookup(host, opts, cb as never));
  return (hostname, lookupOptions, callback) => {
    base(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      const list = (Array.isArray(addresses) ? addresses : []) as LookupAddress[];
      const bad = list.find(
        (a) =>
          isMetadataAddress(a.address) || (!options.allowPrivate && isPrivateAddress(a.address)),
      );
      if (bad || list.length === 0) {
        const error: NodeJS.ErrnoException = new Error(
          bad
            ? 'Blocked: the host resolves to a private or internal address.'
            : 'The host did not resolve.',
        );
        error.code = bad ? 'EBLOCKED' : 'ENOTFOUND';
        return callback(error, '');
      }
      if (lookupOptions.all) return callback(null, list);
      const first = list[0] as LookupAddress;
      return callback(null, first.address, first.family);
    });
  };
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function bodyBytes(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (typeof Blob !== 'undefined' && body instanceof Blob)
    return Buffer.from(await body.arrayBuffer());
  throw invalid('Unsupported request body type.');
}

interface RawResponse {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

function requestOnce(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal: AbortSignal | null | undefined,
  options: SafeHttpOptions,
  lookup: LookupFn,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) },
        lookup: lookup as never,
      },
      (res) => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode ?? 502,
          statusText: res.statusMessage ?? '',
          headers: res.headers,
          stream: res,
        });
      },
    );
    const timer = setTimeout(
      () => req.destroy(new Error('Timed out waiting for the server to respond.')),
      options.headersTimeoutMs ?? 30_000,
    );
    const onAbort = (): void => {
      req.destroy(
        (signal?.reason as Error | undefined) ?? new DOMException('Aborted', 'AbortError'),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
    req.end(body);
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function decoded(res: http.IncomingMessage, headers: Headers): Readable {
  const encoding = (headers.get('content-encoding') ?? '').toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? zlib.createGunzip()
      : encoding === 'deflate'
        ? zlib.createInflate()
        : encoding === 'br'
          ? zlib.createBrotliDecompress()
          : undefined;
  if (!decoder) return res;
  headers.delete('content-encoding');
  headers.delete('content-length');
  return pipeline(res, decoder, () => undefined) as unknown as Readable;
}

function toResponse(raw: RawResponse, url: URL): Response {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else if (value !== undefined) headers.set(key, value);
  }
  const noBody = raw.status < 200 || raw.status === 204 || raw.status === 205 || raw.status === 304;
  if (noBody) raw.stream.resume();
  const body = noBody
    ? null
    : (Readable.toWeb(decoded(raw.stream, headers)) as unknown as ReadableStream<Uint8Array>);
  const response = new Response(body, { status: raw.status, statusText: raw.statusText, headers });
  Object.defineProperty(response, 'url', { value: url.href });
  return response;
}

/** A `fetch` replacement implementing the protections described at the top of this file. */
export function createSafeFetch(options: SafeHttpOptions = {}): SafeFetch {
  const lookup = createGuardedLookup(options);
  const maxRedirects = options.maxRedirects ?? 5;
  return async (input, init = {}) => {
    let url = assertSafeUrl(input, options);
    let method = (init.method ?? 'GET').toUpperCase();
    const headers = headerRecord(init.headers);
    headers['accept-encoding'] ??= 'identity';
    let body = await bodyBytes(init.body);
    const mode = init.redirect ?? 'follow';
    for (let hop = 0; ; hop += 1) {
      const raw = await requestOnce(url, method, headers, body, init.signal, options, lookup);
      const location = raw.headers.location;
      if (REDIRECTS.has(raw.status) && location && mode !== 'manual') {
        raw.stream.resume();
        if (mode === 'error')
          throw blocked('The server redirected the request, which is not allowed here.');
        if (hop >= maxRedirects) throw blocked('Too many redirects.');
        const next = assertSafeUrl(new URL(location, url), options);
        if (next.origin !== url.origin) {
          delete headers['authorization'];
          delete headers['cookie'];
        }
        if (
          raw.status === 303 ||
          ((raw.status === 301 || raw.status === 302) && method === 'POST')
        ) {
          method = 'GET';
          body = undefined;
          delete headers['content-type'];
          delete headers['content-length'];
        }
        url = next;
        continue;
      }
      return toResponse(raw, url);
    }
  };
}

/** Read at most `maxBytes` of a response body; the rest is discarded. */
export async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

export interface FetchedText {
  status: number;
  finalUrl: string;
  contentType: string;
  text: string;
  truncated: boolean;
}

const TEXTUAL = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml)|.*\+(json|xml))/i;

function decodeText(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** GET a page as text with size and time limits. Non-textual content types are refused. */
export async function fetchText(
  url: string,
  options: SafeHttpOptions & {
    fetch?: SafeFetch;
    maxBytes?: number;
    timeoutMs?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<FetchedText> {
  const doFetch = options.fetch ?? createSafeFetch(options);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const response = await doFetch(url, {
    method: 'GET',
    headers: {
      accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.1',
      'user-agent': 'BotDesk-Watch/0.1',
      ...(options.headers ?? {}),
    },
    signal,
  });
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType && !TEXTUAL.test(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    throw new BotdeskError(
      'bad_request',
      `The page is not text (${contentType.split(';')[0]}).`,
      400,
    );
  }
  const { bytes, truncated } = await readLimited(response, options.maxBytes ?? 2 * 1024 * 1024);
  return {
    status: response.status,
    finalUrl: response.url || url,
    contentType,
    text: decodeText(bytes, contentType),
    truncated,
  };
}

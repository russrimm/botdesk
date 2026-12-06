import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { BotdeskError } from '@botdesk/shared';
import { isPrivateAddress, matchesHostPattern, type NetworkPolicyEnforcer } from '@botdesk/computer-core';
import { AbortedError } from '../../util/async';

export interface SafeFetchOptions {
  /** Checks the URL of every hop against the user's network policy and the private-range block. */
  enforcer: NetworkPolicyEnforcer;
  /** Default 2 MB. Larger bodies are cut off (`truncated`). */
  maxBytes?: number;
  /** Default 15 s for the whole request including redirects' individual hops. */
  timeoutMs?: number;
  /** Default 5. */
  maxRedirects?: number;
  /** The run's signal: aborting it rejects with `AbortedError`. */
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string;
  body: Buffer;
  truncated: boolean;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const denied = (message: string): BotdeskError => new BotdeskError('policy_denied', message, 403);

function parseHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BotdeskError('bad_request', 'That is not a valid web address.', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw denied('Only http and https pages can be fetched.');
  if (url.username || url.password) throw denied('Addresses with embedded credentials are not allowed.');
  return url;
}

/**
 * The connect-time guard against DNS rebinding: the hostname is resolved HERE, every address is checked, and the socket is
 * opened to one of the checked addresses. (The enforcer's own pre-check can be outrun by a record that changes between the
 * check and the connection.)
 */
function guardedLookup(enforcer: NetworkPolicyEnforcer): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      const list = addresses as dns.LookupAddress[];
      const exempt = enforcer.allowPrivateHosts.some((pattern) => matchesHostPattern(hostname, pattern));
      const allowed = list.filter((a) => exempt || !enforcer.policy.blockPrivateRanges || !isPrivateAddress(a.address));
      const first = allowed[0];
      if (!first) {
        callback(Object.assign(new Error('Blocked by network policy: the host resolves to a private network address.'), { code: 'EPOLICY' }), '', 0);
        return;
      }
      if (options.all) callback(null, allowed);
      else callback(null, first.address, first.family);
    });
  };
}

interface Hop {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
}

function requestOnce(url: URL, options: Required<Pick<SafeFetchOptions, 'maxBytes' | 'timeoutMs'>> & SafeFetchOptions): Promise<Hop> {
  return new Promise<Hop>((resolve, reject) => {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      action();
    };
    const fail = (error: unknown): void =>
      finish(() => {
        if (options.signal?.aborted) reject(new AbortedError());
        else if (timeout.aborted) reject(new BotdeskError('bad_request', 'The page took too long to respond.', 504));
        else if (error instanceof BotdeskError) reject(error);
        else {
          const code = (error as { code?: string } | undefined)?.code;
          reject(
            code === 'EPOLICY'
              ? denied('Blocked by network policy: the host resolves to a private network address.')
              : new BotdeskError('bad_request', 'The page could not be reached.', 502),
          );
        }
      });

    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup(options.enforcer),
        signal,
        headers: {
          'user-agent': 'BotDeskBot/0.1 (+web_fetch)',
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
          'accept-language': 'en-US,en;q=0.9',
          'accept-encoding': 'gzip, deflate, br',
          ...options.headers,
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (REDIRECTS.has(status)) {
          response.resume();
          finish(() => resolve({ status, headers: response.headers, body: Buffer.alloc(0), truncated: false }));
          return;
        }
        let stream: Readable = response;
        const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
        if (encoding === 'gzip' || encoding === 'x-gzip') stream = response.pipe(zlib.createGunzip());
        else if (encoding === 'deflate') stream = response.pipe(zlib.createInflate());
        else if (encoding === 'br') stream = response.pipe(zlib.createBrotliDecompress());
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        stream.on('data', (chunk: Buffer) => {
          if (truncated) return;
          size += chunk.length;
          if (size > options.maxBytes) {
            truncated = true;
            chunks.push(chunk.subarray(0, chunk.length - (size - options.maxBytes)));
            finish(() => resolve({ status, headers: response.headers, body: Buffer.concat(chunks), truncated: true }));
            response.destroy();
            stream.destroy();
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', () => finish(() => resolve({ status, headers: response.headers, body: Buffer.concat(chunks), truncated })));
        stream.on('error', fail);
        response.on('error', fail);
      },
    );
    request.on('error', fail);
    request.end();
  });
}

/**
 * Fetches a web page for the bot. SSRF-safe by construction: http(s) only, no embedded credentials, the user's network
 * policy and the private-range block are enforced on the URL of EVERY hop (redirects are followed manually and re-validated)
 * and again at connect time on the resolved address, with size, time and redirect limits.
 */
export async function safeFetch(url: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const resolved = {
    ...options,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let current = parseHttpUrl(url);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.signal?.aborted) throw new AbortedError();
    await options.enforcer.assertAllowed(current.href);
    const result = await requestOnce(current, resolved);
    const location = result.headers.location;
    if (REDIRECTS.has(result.status) && typeof location === 'string' && location) {
      current = parseHttpUrl(new URL(location, current).href);
      continue;
    }
    return {
      status: result.status,
      finalUrl: current.href,
      contentType: String(result.headers['content-type'] ?? ''),
      body: result.body,
      truncated: result.truncated,
    };
  }
  throw new BotdeskError('bad_request', 'The page redirected too many times.', 400);
}

export function decodeBody(body: Buffer, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

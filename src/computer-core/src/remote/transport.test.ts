import { describe, expect, it, vi } from 'vitest';
import { BotdeskError } from '@botdesk/shared';
import { createFetchTransport } from './transport';

const json = (status: number, body: unknown = {}, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const networkError = (code: string): Error => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

const instant = (): Promise<void> => Promise.resolve();

describe('createFetchTransport', () => {
  it('joins base url, path and query, evaluates headers per attempt and never follows redirects', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let token = 0;
    const fetchFake = vi.fn(async (url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return calls.length === 1 ? json(503) : json(200, { ok: true });
    });
    const transport = createFetchTransport({
      baseUrl: 'https://pool.example/',
      query: { identifier: 'bd-abc' },
      headers: () => ({ authorization: `Bearer t${++token}` }),
      fetch: fetchFake as unknown as typeof fetch,
      sleep: instant,
    });
    const response = await transport.fetch('/v1/status?x=1');
    expect(response.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual(['https://pool.example/v1/status?x=1&identifier=bd-abc', 'https://pool.example/v1/status?x=1&identifier=bd-abc']);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual(['Bearer t1', 'Bearer t2']);
    expect(calls.every((c) => c.init.redirect === 'manual')).toBe(true);
  });

  it('retries idempotent requests on network errors and gives up with computer_unavailable', async () => {
    const fetchFake = vi.fn(async () => {
      throw networkError('ECONNRESET');
    });
    const transport = createFetchTransport({ baseUrl: 'http://x', fetch: fetchFake as unknown as typeof fetch, retries: 2, sleep: instant });
    await expect(transport.fetch('/v1/status')).rejects.toMatchObject({ code: 'computer_unavailable', status: 503 });
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('does not repeat a POST after an error that may have reached the server, but does after "connection refused"', async () => {
    const reset = vi.fn(async () => {
      throw networkError('ECONNRESET');
    });
    const t1 = createFetchTransport({ baseUrl: 'http://x', fetch: reset as unknown as typeof fetch, sleep: instant });
    await expect(t1.fetch('/v1/screens/s/act', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(BotdeskError);
    expect(reset).toHaveBeenCalledTimes(1);

    let attempts = 0;
    const refused = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) throw networkError('ECONNREFUSED');
      return json(200, { ok: true });
    });
    const t2 = createFetchTransport({ baseUrl: 'http://x', fetch: refused as unknown as typeof fetch, sleep: instant });
    expect((await t2.fetch('/v1/start', { method: 'POST' })).status).toBe(200);
    expect(refused).toHaveBeenCalledTimes(3);
  });

  it('retries 502/503/429 for any method, 504 only for idempotent ones, and returns the last answer when exhausted', async () => {
    const always503 = vi.fn(async () => json(503, { error: { code: 'computer_unavailable', message: 'warming up' } }));
    const t1 = createFetchTransport({ baseUrl: 'http://x', fetch: always503 as unknown as typeof fetch, retries: 2, sleep: instant });
    const last = await t1.fetch('/v1/exec', { method: 'POST', body: '{}' });
    expect(last.status).toBe(503);
    expect(always503).toHaveBeenCalledTimes(3);

    const gateway = vi.fn(async () => json(504));
    const t2 = createFetchTransport({ baseUrl: 'http://x', fetch: gateway as unknown as typeof fetch, retries: 2, sleep: instant });
    await t2.fetch('/v1/exec', { method: 'POST', body: '{}' });
    expect(gateway).toHaveBeenCalledTimes(1);
    gateway.mockClear();
    await t2.fetch('/v1/status');
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it('honors retry: never and a Retry-After header', async () => {
    const delays: number[] = [];
    const fetchFake = vi.fn(async () => json(429, {}, { 'retry-after': '2' }));
    const transport = createFetchTransport({ baseUrl: 'http://x', fetch: fetchFake as unknown as typeof fetch, retries: 1, sleep: (ms) => (delays.push(ms), Promise.resolve()) });
    await transport.fetch('/v1/status');
    expect(delays).toEqual([2000]);
    fetchFake.mockClear();
    await transport.fetch('/v1/status', { retry: 'never' });
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('times out an attempt that never answers', async () => {
    const hang = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
    const transport = createFetchTransport({ baseUrl: 'http://x', fetch: hang as unknown as typeof fetch, retries: 0, timeoutMs: 30 });
    await expect(transport.fetch('/v1/status')).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringContaining('no answer within 30 ms') });
  });

  it('honors the caller signal and buffers bodies unless streaming', async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = createFetchTransport({ baseUrl: 'http://x', fetch: vi.fn() as unknown as typeof fetch });
    await expect(transport.fetch('/v1/status', { signal: controller.signal })).rejects.toMatchObject({ status: 499 });

    const streaming = createFetchTransport({
      baseUrl: 'http://x',
      fetch: (async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('data: x\n\n')) }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch,
    });
    const response = await streaming.fetch('/v1/events', { stream: true });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: x\n\n');
    await reader.cancel();
  });

  it('answers 204 without a body', async () => {
    const transport = createFetchTransport({ baseUrl: 'http://x', fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch });
    const response = await transport.fetch('/v1/screens/s', { method: 'DELETE' });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });
});

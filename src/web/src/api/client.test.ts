import { describe, expect, it, vi } from 'vitest';
import { ApiError, buildRequest, createApi, friendlyError } from './client';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('buildRequest', () => {
  it('substitutes and URL-encodes :params', () => {
    const { method, url } = buildRequest('POST /api/bots/:botId/messages', { botId: 'bot/1 x' });
    expect(method).toBe('POST');
    expect(url).toBe('/api/bots/bot%2F1%20x/messages');
  });

  it('throws a clear error when a path parameter is missing', () => {
    expect(() => buildRequest('GET /api/bots/:botId/memory', {})).toThrow('Missing path parameter "botId"');
  });

  it('serializes the query string and skips empty values', () => {
    const { url } = buildRequest('GET /api/audit', undefined, { limit: '50', botId: undefined, q: '', tag: 'a b' });
    expect(url).toBe('/api/audit?limit=50&tag=a+b');
  });

  it('adds no "?" when there is no query', () => {
    expect(buildRequest('GET /api/bots').url).toBe('/api/bots');
  });
});

describe('createApi', () => {
  it('sends JSON bodies with the right method and headers and returns parsed JSON', async () => {
    const fetchMock = vi.fn(async () => json(200, { settings: { timezone: 'UTC' } }));
    const api = createApi({ fetch: fetchMock as unknown as typeof fetch });
    const res = await api('PATCH /api/settings', { body: { timezone: 'UTC' } });
    expect(res).toEqual({ settings: { timezone: 'UTC' } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/settings');
    expect(init.method).toBe('PATCH');
    expect(init.body).toBe('{"timezone":"UTC"}');
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });

  it('substitutes params and appends query for GETs without a body', async () => {
    const fetchMock = vi.fn(async () => json(200, { items: [] }));
    const api = createApi({ fetch: fetchMock as unknown as typeof fetch });
    await api('GET /api/bots/:botId/messages', { params: { botId: 'bot_1' }, query: { before: 'c1', limit: '20' } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/bots/bot_1/messages?before=c1&limit=20');
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)['content-type']).toBeUndefined();
  });

  it('throws ApiError with the hub error code and message', async () => {
    const api = createApi({ fetch: (async () => json(422, { error: { code: 'limit_exceeded', message: 'Too many rules.' } })) as unknown as typeof fetch });
    const error = await api('POST /api/rules', { body: { text: 'x', effect: 'ask' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 422, code: 'limit_exceeded', message: 'Too many rules.' });
  });

  it('maps non-JSON failures from their HTTP status', async () => {
    const api = createApi({ fetch: (async () => new Response('<html>bad gateway</html>', { status: 502 })) as unknown as typeof fetch });
    const error = (await api('GET /api/bots').catch((e: unknown) => e)) as ApiError;
    expect(error.code).toBe('internal');
    expect(error.status).toBe(502);
    const unauth = createApi({ fetch: (async () => new Response('', { status: 401 })) as unknown as typeof fetch });
    expect(((await unauth('GET /api/me').catch((e: unknown) => e)) as ApiError).code).toBe('unauthorized');
  });

  it('reports network failures as a typed error and notifies onError', async () => {
    const onError = vi.fn();
    const api = createApi({ fetch: (async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch, onError });
    const error = (await api('GET /api/bots').catch((e: unknown) => e)) as ApiError;
    expect(error.code).toBe('network');
    expect(error.status).toBe(0);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it('lets aborts through untouched', async () => {
    const abort = new DOMException('Aborted', 'AbortError');
    const api = createApi({ fetch: (async () => Promise.reject(abort)) as unknown as typeof fetch });
    await expect(api('GET /api/bots')).rejects.toBe(abort);
  });

  it('treats a redirect (an expired Entra session sends fetches to the sign-in page) as unauthorized', async () => {
    const redirect = new Response(null, { status: 200 });
    Object.defineProperty(redirect, 'type', { value: 'opaqueredirect' });
    const onError = vi.fn();
    const fetchMock = vi.fn(async () => redirect);
    const api = createApi({ fetch: fetchMock as unknown as typeof fetch, onError });
    const error = (await api('GET /api/bots').catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ status: 401, code: 'unauthorized' });
    expect(onError).toHaveBeenCalledWith(error);
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('manual');
  });

  it('returns undefined for empty success bodies', async () => {
    const api = createApi({ fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch });
    await expect(api('GET /api/health')).resolves.toBeUndefined();
  });

  it('flags unreadable success bodies', async () => {
    const api = createApi({ fetch: (async () => new Response('not json', { status: 200 })) as unknown as typeof fetch });
    const error = (await api('GET /api/bots').catch((e: unknown) => e)) as ApiError;
    expect(error.code).toBe('invalid_response');
  });
});

describe('friendlyError', () => {
  it('keeps hub messages for validation errors and rewrites transport errors', () => {
    expect(friendlyError(new ApiError(400, 'bad_request', 'Name is required.'))).toBe('Name is required.');
    expect(friendlyError(new ApiError(0, 'network', 'x'))).toMatch(/Can’t reach BotDesk/);
    expect(friendlyError(new ApiError(409, 'computer_unavailable', 'x'))).toMatch(/computer isn’t running/);
    expect(friendlyError('weird')).toBe('Something went wrong. Try again.');
  });
});

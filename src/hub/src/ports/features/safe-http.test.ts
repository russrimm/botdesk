import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeUrl, createSafeFetch, fetchText, readLimited, type LookupFn } from './safe-http';

interface Origin {
  server: Server;
  url: string;
  seen: IncomingHttpHeaders[];
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<Origin> {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    handler?.(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

describe('assertSafeUrl', () => {
  it.each([
    'http://127.0.0.1/',
    'http://localhost:8080/',
    'http://10.0.0.5/',
    'http://192.168.1.10/admin',
    'http://172.16.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://2852039166/',
    'http://0x7f.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fd00:ec2::254]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://service.internal/',
    'http://printer/',
  ])('blocks %s', (url) => {
    expect(() => assertSafeUrl(url)).toThrow(/not allowed|valid URL/);
  });

  it('allows public hosts and rejects other schemes and credentials', () => {
    expect(assertSafeUrl('https://example.com/a?b=1').hostname).toBe('example.com');
    expect(assertSafeUrl('http://example.com/').protocol).toBe('http:');
    expect(() => assertSafeUrl('ftp://example.com/')).toThrow(/Only https and http/);
    expect(() => assertSafeUrl('https://example.com/', { protocols: ['https:'] })).not.toThrow();
    expect(() => assertSafeUrl('http://example.com/', { protocols: ['https:'] })).toThrow(
      /Only https/,
    );
    expect(() => assertSafeUrl('https://user:pw@example.com/')).toThrow(/credentials/);
  });

  it('keeps blocking metadata endpoints when private networks are allowed', () => {
    expect(() => assertSafeUrl('http://127.0.0.1:8080/', { allowPrivate: true })).not.toThrow();
    expect(() => assertSafeUrl('http://10.0.0.5/', { allowPrivate: true })).not.toThrow();
    expect(() => assertSafeUrl('http://169.254.169.254/', { allowPrivate: true })).toThrow(
      /not allowed/,
    );
    expect(() => assertSafeUrl('http://metadata.google.internal/', { allowPrivate: true })).toThrow(
      /not allowed/,
    );
    expect(() => assertSafeUrl('http://168.63.129.16/', { allowPrivate: true })).toThrow(
      /not allowed/,
    );
  });
});

describe('DNS answers are validated where the connection is made', () => {
  const resolvesTo =
    (address: string): LookupFn =>
    (_host, options, callback) => {
      const answer = { address, family: address.includes(':') ? 6 : 4 };
      if (options.all) callback(null, [answer]);
      else callback(null, answer.address, answer.family);
    };

  it('refuses a public-looking name that resolves to a private address (DNS rebinding)', async () => {
    const origin = await listen((_req, res) => res.end('secret internal page'));
    const port = new URL(origin.url).port;
    const safeFetch = createSafeFetch({ lookup: resolvesTo('127.0.0.1') });
    await expect(safeFetch(`http://rebind.example.test:${port}/`)).rejects.toThrow(
      /private or internal address/,
    );
    expect(origin.seen).toHaveLength(0);
    for (const address of ['10.0.0.5', '192.168.0.9', '::1', 'fd12:3456::1']) {
      await expect(
        createSafeFetch({ lookup: resolvesTo(address) })(`http://rebind.example.test:${port}/`),
      ).rejects.toThrow(/private or internal/);
    }
  });

  it('refuses metadata answers even when private networks are allowed', async () => {
    const safeFetch = createSafeFetch({
      allowPrivate: true,
      lookup: resolvesTo('169.254.169.254'),
    });
    await expect(safeFetch('http://rebind.example.test/')).rejects.toThrow(
      /private or internal address/,
    );
  });

  it('connects when the validated answer is acceptable', async () => {
    const origin = await listen((_req, res) => res.end('hello'));
    const port = new URL(origin.url).port;
    const safeFetch = createSafeFetch({ allowPrivate: true, lookup: resolvesTo('127.0.0.1') });
    const response = await safeFetch(`http://name.example.test:${port}/`);
    expect(await response.text()).toBe('hello');
    expect(origin.seen[0]?.host).toBe(`name.example.test:${port}`);
  });
});

describe('redirects', () => {
  it('validates every hop and never sends credentials to another origin', async () => {
    const target = await listen((_req, res) => res.end('landed'));
    const source = await listen((_req, res) => {
      res.writeHead(302, { location: `${target.url}/final` }).end();
    });
    const safeFetch = createSafeFetch({ allowPrivate: true });
    const response = await safeFetch(`${source.url}/start`, {
      headers: { authorization: 'Bearer token-1', cookie: 'a=b', 'x-keep': 'yes' },
    });
    expect(await response.text()).toBe('landed');
    expect(source.seen[0]?.authorization).toBe('Bearer token-1');
    expect(target.seen[0]?.authorization).toBeUndefined();
    expect(target.seen[0]?.cookie).toBeUndefined();
    expect(target.seen[0]?.['x-keep']).toBe('yes');
  });

  it('blocks a redirect to a metadata endpoint and caps redirect loops', async () => {
    const toMetadata = await listen((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
    });
    await expect(createSafeFetch({ allowPrivate: true })(`${toMetadata.url}/`)).rejects.toThrow(
      /not allowed/,
    );
    const loop = await listen((req, res) => {
      res.writeHead(302, { location: `${req.url ?? '/'}x` }).end();
    });
    await expect(
      createSafeFetch({ allowPrivate: true, maxRedirects: 3 })(`${loop.url}/a`),
    ).rejects.toThrow(/Too many redirects/);
  });

  it('returns redirects untouched in manual mode and rejects them in error mode', async () => {
    const source = await listen((_req, res) => {
      res.writeHead(307, { location: '/elsewhere' }).end();
    });
    const safeFetch = createSafeFetch({ allowPrivate: true });
    const manual = await safeFetch(`${source.url}/`, { redirect: 'manual' });
    expect(manual.status).toBe(307);
    expect(manual.headers.get('location')).toBe('/elsewhere');
    await expect(safeFetch(`${source.url}/`, { redirect: 'error' })).rejects.toThrow(/redirected/);
  });

  it('turns a POST redirected with 303 into a GET without a body', async () => {
    const methods: string[] = [];
    const origin = await listen((req, res) => {
      methods.push(`${req.method} ${req.url}`);
      if (req.url === '/submit') res.writeHead(303, { location: '/done' }).end();
      else res.end('ok');
    });
    const response = await createSafeFetch({ allowPrivate: true })(`${origin.url}/submit`, {
      method: 'POST',
      body: '{"a":1}',
      headers: { 'content-type': 'application/json' },
    });
    expect(await response.text()).toBe('ok');
    expect(methods).toEqual(['POST /submit', 'GET /done']);
  });
});

describe('fetchText and readLimited', () => {
  it('caps the body size and reports truncation', async () => {
    const origin = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end('x'.repeat(5000));
    });
    const page = await fetchText(`${origin.url}/`, { allowPrivate: true, maxBytes: 1000 });
    expect(page.text).toHaveLength(1000);
    expect(page.truncated).toBe(true);
    expect(page.status).toBe(200);
  });

  it('refuses non-textual content and decodes gzip and charsets', async () => {
    const origin = await listen((req, res) => {
      if (req.url === '/image') res.writeHead(200, { 'content-type': 'image/png' }).end('PNG');
      else if (req.url === '/gzip')
        res
          .writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
          .end(gzipSync('compressed text'));
      else
        res
          .writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' })
          .end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    });
    await expect(fetchText(`${origin.url}/image`, { allowPrivate: true })).rejects.toThrow(
      /not text/,
    );
    expect((await fetchText(`${origin.url}/gzip`, { allowPrivate: true })).text).toBe(
      'compressed text',
    );
    expect((await fetchText(`${origin.url}/latin`, { allowPrivate: true })).text).toBe('café');
  });

  it('fails fast when the server never answers, and honors abort signals', async () => {
    const silent = await listen(() => undefined);
    await expect(
      createSafeFetch({ allowPrivate: true, headersTimeoutMs: 150 })(`${silent.url}/`),
    ).rejects.toThrow(/Timed out/);
    const controller = new AbortController();
    const pending = fetchText(`${silent.url}/`, {
      allowPrivate: true,
      signal: controller.signal,
      timeoutMs: 5000,
    });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow();
  });

  it('refuses private hosts by default', async () => {
    const origin = await listen((_req, res) => res.end('x'));
    await expect(fetchText(`${origin.url}/`)).rejects.toThrow(/not allowed/);
    expect(origin.seen).toHaveLength(0);
  });

  it('readLimited stops reading at the limit', async () => {
    const response = new Response('abcdefghij');
    const { bytes, truncated } = await readLimited(response, 4);
    expect(Buffer.from(bytes).toString()).toBe('abcd');
    expect(truncated).toBe(true);
  });
});

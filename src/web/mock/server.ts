import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import type { Endpoint, ServerEvent } from '@botdesk/shared';
import { BotdeskError, parseEndpoint } from '@botdesk/shared';
import { createHandlers, type Handlers } from './handlers';
import { Scenarios } from './scenarios';
import { renderThumbnail, ScreenHub, type Watcher } from './screens';
import { MockHub, type StoredFile } from './state';

interface Route {
  key: Endpoint;
  method: string;
  regex: RegExp;
  names: string[];
  literals: number;
}

function compile(key: Endpoint): Route {
  const { method, path } = parseEndpoint(key);
  const names: string[] = [];
  const source = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        names.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { key, method, regex: new RegExp(`^${source}$`), names, literals: path.split('/').filter((s) => s && !s.startsWith(':')).length };
}

export interface MockHubServer {
  hub: MockHub;
  scenarios: Scenarios;
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface MockHubOptions {
  port?: number;
  host?: string;
  /** Serve the built web app from this directory (SPA fallback to index.html). */
  serveDir?: string;
  /** Run the unprompted events (new messages, status changes) after the first browser connects. */
  ambient?: boolean;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 40 * 1024 * 1024) throw new BotdeskError('limit_exceeded', 'That request is too large.', 413);
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BotdeskError('bad_request', 'The request body isn’t valid JSON.', 400);
  }
}

/** 1.2 s two-tone chime as an 8-bit mono WAV, so voice memos are playable offline. */
function chime(): Buffer {
  const rate = 8000;
  const samples = Math.floor(rate * 1.2);
  const data = Buffer.alloc(samples);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    const freq = t < 0.5 ? 660 : t < 0.7 ? 0 : 880;
    const envelope = Math.min(1, (t % 0.5) * 20) * Math.max(0, 1 - (t % 0.5) * 1.4);
    data[i] = 128 + Math.round(Math.sin(2 * Math.PI * freq * t) * 60 * envelope);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples, 40);
  return Buffer.concat([header, data]);
}

const CSV = 'retailer,price,shipping,total\nExample Shop,1245.00,0,1245.00\nOfficeChairs,1289.00,49,1338.00\nDeskDepot,1310.00,0,1310.00\n';
const PDF = '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

export async function startMockHub(options: MockHubOptions = {}): Promise<MockHubServer> {
  const hub = new MockHub();
  const screens = new ScreenHub(hub);
  const scenarios = new Scenarios(hub, screens);
  const current = { host: 'localhost' };
  const handlers: Handlers = createHandlers(hub, scenarios, screens, () => `http://${current.host}`);
  const routes = (Object.keys(handlers) as Endpoint[]).map(compile).sort((a, b) => b.literals - a.literals);
  const thumbs = new Map<string, Buffer>();
  const voice = chime();

  const serveFile = (res: ServerResponse, id: string): void => {
    let file: StoredFile | undefined = hub.files.get(id);
    if (!file) {
      if (id.startsWith('thumb_')) {
        let png = thumbs.get(id);
        if (!png) {
          const made = renderThumbnail(id);
          if (made) thumbs.set(id, (png = made));
        }
        if (png) file = { mime: 'image/png', data: png, name: `${id}.png` };
      } else if (id === 'voice_1') file = { mime: 'audio/wav', data: voice, name: 'voice-memo.wav' };
      else if (id === 'file_csv_1') file = { mime: 'text/csv', data: Buffer.from(CSV), name: 'chair-prices.csv' };
      else if (id === 'file_pdf_1') file = { mime: 'application/pdf', data: Buffer.from(PDF), name: 'invoice-8841.pdf' };
    }
    if (!file) return sendJson(res, 404, { error: { code: 'not_found', message: 'File not found.' } });
    res.writeHead(200, {
      'content-type': file.mime,
      'content-length': file.data.length,
      'cache-control': 'private, max-age=60',
      'content-disposition': `inline; filename="${file.name.replace(/"/g, '')}"`,
    });
    res.end(file.data);
  };

  const serveStatic = (req: IncomingMessage, res: ServerResponse, pathname: string): boolean => {
    const dir = options.serveDir;
    if (!dir || req.method !== 'GET') return false;
    const safe = normalize(pathname).replace(/^([/\\])+/, '');
    let target = join(dir, safe);
    if (!target.startsWith(dir)) return false;
    if (!existsSync(target) || statSync(target).isDirectory()) {
      if (extname(safe)) return false;
      target = join(dir, 'index.html');
    }
    if (!existsSync(target)) return false;
    const data = readFileSync(target);
    res.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream', 'cache-control': target.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300' });
    res.end(data);
    return true;
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://mock');
      const pathname = url.pathname;
      current.host = req.headers.host ?? current.host;
      try {
        if (pathname.startsWith('/files/') && req.method === 'GET') return serveFile(res, decodeURIComponent(pathname.slice(7)));

        if (pathname === '/api/connectors/oauth/callback' && req.method === 'GET') {
          const id = url.searchParams.get('state') ?? '';
          const connector = hub.connectors.get(id);
          if (connector) {
            hub.setConnector({ ...connector, status: 'connected', error: undefined, tools: connector.tools.length ? connector.tools : [{ name: 'search', description: `Search ${connector.name}` }, { name: 'read', description: `Read from ${connector.name}` }] });
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return void res.end('<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:3rem"><h1>Connected</h1><p>You can close this window and return to BotDesk.</p>');
        }

        if (pathname.startsWith('/hooks/') && req.method === 'POST') {
          const routineId = decodeURIComponent(pathname.slice(7));
          const bearer = /^Bearer\s+(bdk_\w+)$/i.exec(req.headers.authorization ?? '');
          if (!hub.routines.has(routineId)) return sendJson(res, 404, { error: { code: 'not_found', message: 'Routine not found.' } });
          if (!bearer) return sendJson(res, 401, { error: { code: 'unauthorized', message: 'Send the routine key as a Bearer token.' } });
          const routine = hub.routines.get(routineId);
          const run = hub.setRun({ id: hub.next('run'), routineId, botId: routine?.botId ?? '', trigger: 'Webhook', status: 'running', startedAt: new Date().toISOString(), test: false });
          return sendJson(res, 202, { accepted: true, runId: run.id });
        }

        if (pathname === '/mock/scenario' && req.method === 'POST') {
          scenarios.run(url.searchParams.get('prompt') ?? 'find the best price', url.searchParams.get('bot') ?? 'bot_scout');
          return sendJson(res, 202, { ok: true });
        }
        if (pathname === '/mock/ambient' && req.method === 'POST') {
          scenarios.ambient();
          return sendJson(res, 202, { ok: true });
        }

        if (pathname.startsWith('/api/')) {
          const route = routes.find((r) => r.method === req.method && r.regex.test(pathname));
          if (!route) {
            const known = routes.some((r) => r.regex.test(pathname));
            return sendJson(res, known ? 405 : 404, { error: { code: 'not_found', message: `No such endpoint: ${req.method} ${pathname}` } });
          }
          const match = route.regex.exec(pathname) as RegExpExecArray;
          const params: Record<string, string> = {};
          route.names.forEach((name, i) => {
            params[name] = decodeURIComponent(match[i + 1] ?? '');
          });
          const query: Record<string, string | undefined> = {};
          for (const [k, v] of url.searchParams) query[k] = v;
          const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await readBody(req);
          const handler = handlers[route.key] as (ctx: { params: Record<string, string>; query: Record<string, string | undefined>; body: unknown }) => unknown;
          const result = await handler({ params, query, body });
          return sendJson(res, route.method === 'POST' && route.key.endsWith('/messages') ? 201 : 200, result);
        }

        if (serveStatic(req, res, pathname)) return;
        sendJson(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
      } catch (error) {
        if (error instanceof BotdeskError) return sendJson(res, error.status, { error: { code: error.code, message: error.message } });
        console.error('mock hub error', error);
        sendJson(res, 500, { error: { code: 'internal', message: 'The mock hub hit an unexpected error.' } });
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://mock');
    const screenMatch = /^\/ws\/screens\/([^/]+)$/.exec(pathname);
    if (pathname !== '/ws' && !screenMatch) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (screenMatch) {
        const screenId = decodeURIComponent(screenMatch[1] ?? '');
        const watcher: Watcher = { fps: 10, lastSent: 0, send: (data, binary) => ws.readyState === ws.OPEN && ws.send(data, { binary }) as unknown as void };
        const detach = screens.attach(screenId, watcher);
        if (!detach) {
          ws.send(JSON.stringify({ type: 'error', message: 'That screen doesn’t exist.' }));
          ws.close(1008, 'unknown screen');
          return;
        }
        ws.on('message', (data, isBinary) => {
          if (!isBinary) screens.handleMessage(screenId, data.toString(), watcher);
        });
        ws.on('close', detach);
        return;
      }
      const hello: ServerEvent = { type: 'hello', userId: hub.user.id, serverTime: new Date().toISOString(), devMode: true };
      ws.send(JSON.stringify(hello));
      const unsubscribe = hub.subscribe((event) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
      });
      ws.on('message', () => {
        /* heartbeat pings need no reply */
      });
      ws.on('close', unsubscribe);
      if (options.ambient !== false) scenarios.startAmbient();
    });
  });

  await new Promise<void>((resolveListen) => server.listen(options.port ?? 8787, options.host ?? '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 8787);
  current.host = `localhost:${port}`;

  return {
    hub,
    scenarios,
    port,
    url: `http://localhost:${port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        hub.dispose();
        screens.dispose();
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

const entry = process.argv[1] ? resolve(process.argv[1]) : '';
if (entry && entry === fileURLToPath(import.meta.url)) {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const serveDir = process.argv.includes('--dist') || process.env['MOCK_SERVE_DIST'] ? dist : undefined;
  const mock = await startMockHub({ port: Number(process.env['PORT'] ?? 8787), serveDir });
  console.log(`BotDesk mock hub listening on ${mock.url}${serveDir ? ` (serving ${serveDir})` : ''}`);
  const stop = (): void => {
    void mock.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

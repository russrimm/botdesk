import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { BotdeskError, type ServerEvent } from '@botdesk/shared';
import { principalFromHeaders } from './auth';
import type { HubContext } from './context';
import { installErrorHandler, registerRoutes, type RouteTable } from './routes/define';
import { allPlugins, allRouteTables, type HubPlugin } from './routes/index';

/** Paths where the platform (Container Apps auth) does NOT authenticate: never trust identity headers there. */
const AUTH_EXCLUDED = ['/api/health', '/hooks/'];

export interface HubAppOptions {
  tables?: RouteTable[];
  plugins?: HubPlugin[];
  /** How long the drain hooks may take when the server closes (default 5 s; tests shorten it). */
  drainTimeoutMs?: number;
}

function webDistDir(hub: HubContext): string {
  if (hub.config.webDist) return resolve(hub.config.webDist);
  // src/hub/src (source) and src/hub/dist (bundle) both sit two levels below src/web.
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');
}

/**
 * Cross-site WebSocket hijacking guard: a browser sends the page's `Origin` on the handshake and cookies ride along, so a
 * foreign page could open `/ws/screens/...` as the signed-in user. With Entra auth the origin must be this site.
 * (Dev mode accepts any origin so a Vite dev server on another port can connect.)
 */
function isAllowedWebSocketOrigin(hub: HubContext, origin: string | undefined, hosts: (string | undefined)[]): boolean {
  if (hub.config.authMode === 'dev' || !origin) return true;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const allowed = hosts.filter((h): h is string => Boolean(h)).map((h) => h.toLowerCase());
  if (hub.config.publicBaseUrl) allowed.push(new URL(hub.config.publicBaseUrl).host.toLowerCase());
  return allowed.includes(host);
}

export async function createHubApp(hub: HubContext, options: HubAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: hub.log,
    trustProxy: true,
    // Small by default; the few routes that take files raise it themselves (`RouteDef.bodyLimit`).
    bodyLimit: 1024 * 1024,
  });

  installErrorHandler(app);
  // Fastify runs `preClose` hooks in registration order and the WebSocket plugin's own hook closes every socket, so this one
  // has to come first: work that must end cleanly while its sockets are open (live phone calls) runs here.
  app.addHook('preClose', async () => {
    await hub.drain(options.drainTimeoutMs);
  });
  await app.register(websocket, { options: { maxPayload: 2 * 1024 * 1024 } });

  // The app never belongs in a frame (clickjacking would aim at approval cards and the take-over view); a route that sets
  // its own value for one of these headers keeps it.
  app.addHook('onSend', async (_req, reply, payload) => {
    const defaults: Record<string, string> = {
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
      'referrer-policy': 'same-origin',
    };
    for (const [name, value] of Object.entries(defaults)) {
      if (!reply.hasHeader(name)) void reply.header(name, value);
    }
    return payload;
  });

  app.addHook('onRequest', async (req) => {
    const path = req.url.split('?')[0] ?? '';
    const guarded =
      path.startsWith('/api/') || path === '/ws' || path.startsWith('/ws/') || path.startsWith('/files/');
    if (!guarded || AUTH_EXCLUDED.some((p) => path === p || path.startsWith(p))) return;
    if (
      req.headers.upgrade?.toLowerCase() === 'websocket' &&
      !isAllowedWebSocketOrigin(hub, req.headers.origin, [req.headers.host, req.hostname])
    ) {
      throw new BotdeskError('forbidden', 'Cross-origin WebSocket connections are not allowed', 403);
    }
    const principal = principalFromHeaders(req.headers, hub.config.authMode);
    if (principal) {
      req.user = await hub.users.ensureUser(principal);
    } else if (!req.is404 && (path.startsWith('/api/') || path.startsWith('/files/'))) {
      // Refused before any request body is read. Unknown paths fall through to the JSON 404; the sockets close with 4401.
      throw new BotdeskError('unauthorized', 'Sign in required', 401);
    }
  });

  registerRoutes(app, hub, Object.assign({}, ...(options.tables ?? allRouteTables())) as RouteTable);

  // Realtime events for the signed-in user.
  app.get('/ws', { websocket: true }, (socket, req) => {
    const user = req.user;
    if (!user) {
      socket.close(4401, 'unauthorized');
      return;
    }
    const send = (event: ServerEvent): void => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    };
    send({ type: 'hello', userId: user.id, serverTime: new Date().toISOString(), devMode: hub.config.authMode === 'dev' });
    const unsubscribe = hub.bus.subscribe(user.id, send);
    const keepAlive = setInterval(() => socket.ping(), 30_000);
    socket.on('message', () => {
      // Client events are advisory (`{type:'ping'}`); nothing to do.
    });
    socket.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  });

  for (const plugin of options.plugins ?? allPlugins()) await plugin(app, hub);

  // Static PWA with SPA fallback.
  const dist = webDistDir(hub);
  if (existsSync(join(dist, 'index.html'))) {
    const { default: fastifyStatic } = await import('@fastify/static');
    await app.register(fastifyStatic, {
      root: dist,
      wildcard: false,
      index: ['index.html'],
      // Hashed build output (`assets/`) never changes under its name, so it is cached for a year. The entry points
      // (`index.html`, `sw.js`, the manifest, icons) always revalidate so a new deployment is picked up at once.
      cacheControl: false,
      setHeaders(reply, filePath) {
        const hashed = /[\\/]assets[\\/]/.test(filePath);
        void reply.header('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split('?')[0] ?? '';
      const backend = ['/api', '/ws', '/files', '/hooks'].some((p) => path === p || path.startsWith(`${p}/`));
      if (req.method === 'GET' && !backend) return reply.sendFile('index.html');
      return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
    });
  } else {
    app.setNotFoundHandler((_req, reply) =>
      reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } }),
    );
  }

  return app;
}

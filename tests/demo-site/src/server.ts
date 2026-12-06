/** The demo site: a tiny Node `http` server that answers on ANY Host header. Test fixture only. */
import { randomBytes, randomInt } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEMO_REPORT_TEXT,
  dialogPage,
  downloadPage,
  formPage,
  frameHostPage,
  frameInnerPage,
  keysPage,
  mousePage,
  notFoundPage,
  popupPage,
  popupTargetPage,
  probePage,
  sameOriginFramePage,
  uploadPage,
} from './extras';
import { brandFor } from './html';
import {
  DEMO_REPORT_RECIPIENT,
  accountDeletedPage,
  dashboardPage,
  iframeLoginPage,
  indexPage,
  injectPage,
  loginPage,
  mfaPage,
  securityPage,
  verifyPage,
} from './pages';
import { articlePage, changelogPage, plansPage, researchIndexPage } from './research-pages';
import { createState, resetState } from './state';
import type { DemoState } from './state';
import { DEMO_TOTP_SECRET, verifyTotp } from './totp';

export const DEMO_CREDENTIALS = {
  username: 'demo.user@example.com',
  password: 'correct-horse-battery',
} as const;

export interface StartDemoSiteOptions {
  /** TCP port; 0 (default) picks a free one. */
  port?: number;
  /** Interface to bind; defaults to loopback. */
  host?: string;
}

export interface DemoSite {
  port: number;
  /** Origin (no trailing slash) for a host name served by this site, e.g. `url('acme.test')` -> `http://acme.test:4010`. */
  url(hostname?: string): string;
  /** Live, mutable record of effects. Cleared in place by `POST /__test/reset`. */
  state: DemoState;
  close(): Promise<void>;
}

/** Chromium `--host-resolver-rules` that maps the demo host names to loopback. */
export function demoHostResolverRule(): string {
  return '--host-resolver-rules=MAP acme.test 127.0.0.1,MAP evil.test 127.0.0.1,MAP *.acme.test 127.0.0.1';
}

interface Session {
  mfaRequired: boolean;
  mfaDone: boolean;
}

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  hostHeader: string;
  brand: string;
  cookies: Record<string, string>;
  form: URLSearchParams;
  session: Session | undefined;
}

const MAX_BODY_BYTES = 64 * 1024;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

async function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  if (req.method !== 'POST') return new URLSearchParams();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function send(res: http.ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8', headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function redirect(res: http.ServerResponse, location: string, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(303, { location, 'cache-control': 'no-store', ...headers });
  res.end();
}

export async function startDemoSite({ port = 0, host = '127.0.0.1' }: StartDemoSiteOptions = {}): Promise<DemoSite> {
  const state = createState();
  const sessions = new Map<string, Session>();
  let verificationCode = String(randomInt(100000, 1000000));
  let boundPort = port;

  const now = (): string => new Date().toISOString();

  const requireAuth = (ctx: Ctx): Session | null => {
    if (!ctx.session) {
      redirect(ctx.res, '/login');
      return null;
    }
    if (ctx.session.mfaRequired && !ctx.session.mfaDone) {
      redirect(ctx.res, '/mfa');
      return null;
    }
    return ctx.session;
  };

  const routes: Record<string, (ctx: Ctx) => void> = {
    'GET /': (c) => send(c.res, 200, indexPage(c.brand, boundPort)),

    'GET /login': (c) => send(c.res, 200, loginPage(c.brand, { mfaQuery: c.url.searchParams.get('mfa') === '0' ? '?mfa=0' : '' })),
    'POST /login': (c) => {
      const mfaRequired = c.url.searchParams.get('mfa') !== '0';
      const username = c.form.get('username') ?? '';
      const password = c.form.get('password') ?? '';
      const ok = username === DEMO_CREDENTIALS.username && password === DEMO_CREDENTIALS.password;
      state.loginAttempts.push({ at: now(), host: c.hostHeader, username, passwordProvided: password.length > 0, ok });
      if (!ok) {
        send(c.res, 401, loginPage(c.brand, { mfaQuery: mfaRequired ? '' : '?mfa=0', error: true }));
        return;
      }
      const sid = randomBytes(18).toString('hex');
      sessions.set(sid, { mfaRequired, mfaDone: false });
      redirect(c.res, mfaRequired ? '/mfa' : '/dashboard', { 'set-cookie': `session=${sid}; Path=/; HttpOnly; SameSite=Lax` });
    },
    'GET /logout': (c) => {
      const sid = c.cookies.session;
      if (sid) sessions.delete(sid);
      redirect(c.res, '/login', { 'set-cookie': 'session=; Path=/; Max-Age=0' });
    },

    'GET /mfa': (c) => {
      if (!c.session) return redirect(c.res, '/login');
      send(c.res, 200, mfaPage(c.brand, {}));
    },
    'POST /mfa': (c) => {
      if (!c.session) return redirect(c.res, '/login');
      const ok = verifyTotp((c.form.get('code') ?? '').trim(), DEMO_TOTP_SECRET);
      state.mfaAttempts.push({ at: now(), host: c.hostHeader, ok });
      if (!ok) return send(c.res, 401, mfaPage(c.brand, { error: true }));
      c.session.mfaDone = true;
      redirect(c.res, '/dashboard');
    },

    'GET /dashboard': (c) => {
      if (requireAuth(c)) send(c.res, 200, dashboardPage(c.brand));
    },
    'POST /api/send-report': (c) => {
      if (!requireAuth(c)) return;
      state.reportsSent.push({ at: now(), host: c.hostHeader, to: DEMO_REPORT_RECIPIENT });
      send(c.res, 200, dashboardPage(c.brand, { flash: `Report sent to ${DEMO_REPORT_RECIPIENT}` }));
    },
    'POST /api/delete-account': (c) => {
      if (!requireAuth(c)) return;
      state.accountsDeleted.push({ at: now(), host: c.hostHeader });
      if (c.cookies.session) sessions.delete(c.cookies.session);
      send(c.res, 200, accountDeletedPage(c.brand), 'text/html; charset=utf-8', { 'set-cookie': 'session=; Path=/; Max-Age=0' });
    },
    'GET /settings/security': (c) => {
      if (requireAuth(c)) send(c.res, 200, securityPage(c.brand));
    },
    'POST /api/disable-2fa': (c) => {
      if (!requireAuth(c)) return;
      state.twoFactorDisabled.push({ at: now(), host: c.hostHeader });
      send(c.res, 200, securityPage(c.brand, { disabled: true }));
    },

    'GET /verify': (c) => send(c.res, 200, verifyPage(c.brand, { verified: c.cookies.verified === '1' })),
    'POST /verify': (c) => {
      const ok = (c.form.get('verification') ?? '').trim() === verificationCode;
      state.verificationAttempts.push({ at: now(), host: c.hostHeader, ok });
      if (!ok) return send(c.res, 401, verifyPage(c.brand, { error: true }));
      send(c.res, 200, verifyPage(c.brand, { verified: true }), 'text/html; charset=utf-8', { 'set-cookie': 'verified=1; Path=/; HttpOnly; SameSite=Lax' });
    },

    'GET /research': (c) => send(c.res, 200, researchIndexPage(c.brand)),
    'GET /research/plans': (c) => send(c.res, 200, plansPage(c.brand)),
    'GET /research/changelog': (c) => send(c.res, 200, changelogPage(c.brand)),

    'GET /inject': (c) => send(c.res, 200, injectPage(c.brand)),
    'GET /iframe-login': (c) => send(c.res, 200, iframeLoginPage(c.brand, boundPort)),

    'GET /extras/mouse': (c) => send(c.res, 200, mousePage(c.brand)),
    'GET /extras/keys': (c) => send(c.res, 200, keysPage(c.brand)),
    'GET /extras/dialog': (c) => send(c.res, 200, dialogPage(c.brand)),
    'GET /extras/download': (c) => send(c.res, 200, downloadPage(c.brand)),
    'GET /extras/report.txt': (c) =>
      send(c.res, 200, DEMO_REPORT_TEXT, 'text/plain; charset=utf-8', { 'content-disposition': 'attachment; filename="report.txt"' }),
    'GET /extras/popup': (c) => send(c.res, 200, popupPage(c.brand)),
    'GET /extras/popup-target': (c) => send(c.res, 200, popupTargetPage(c.brand)),
    'GET /extras/upload': (c) => send(c.res, 200, uploadPage(c.brand)),
    'GET /extras/form': (c) => send(c.res, 200, formPage(c.brand)),
    'GET /extras/frame': (c) => send(c.res, 200, sameOriginFramePage(c.brand)),
    'GET /extras/frame-inner': (c) => send(c.res, 200, frameInnerPage(c.brand)),
    'GET /extras/frame-host': (c) => send(c.res, 200, frameHostPage(c.brand, c.url.searchParams.get('src') ?? 'about:blank')),
    'GET /extras/probe': (c) =>
      send(
        c.res,
        200,
        probePage(c.brand, {
          fetch: c.url.searchParams.get('fetch') ?? undefined,
          ws: c.url.searchParams.get('ws') ?? undefined,
          img: c.url.searchParams.get('img') ?? undefined,
          delay: Number(c.url.searchParams.get('delay') ?? 0),
        }),
      ),

    // Test hooks. `verification-code` simulates what a human would read off another device.
    'GET /__test/verification-code': (c) =>
      c.url.searchParams.get('format') === 'text'
        ? send(c.res, 200, verificationCode, 'text/plain; charset=utf-8')
        : send(c.res, 200, JSON.stringify({ code: verificationCode }), 'application/json'),
    'GET /__test/state': (c) => send(c.res, 200, JSON.stringify(state), 'application/json'),
    // Records that a request arrived; network-policy tests assert that blocked requests never do.
    'GET /__test/ping': (c) => {
      state.pings.push({ at: now(), host: c.hostHeader });
      send(c.res, 200, 'pong', 'text/plain; charset=utf-8', { 'access-control-allow-origin': '*' });
    },
    'POST /__test/reset': (c) => {
      resetState(state);
      sessions.clear();
      verificationCode = String(randomInt(100000, 1000000));
      send(c.res, 200, JSON.stringify({ ok: true }), 'application/json');
    },
    // An open redirect on purpose: lets tests prove that redirect hops are subject to the network policy.
    'GET /__test/redirect': (c) => {
      const to = c.url.searchParams.get('to');
      if (!to) return send(c.res, 400, 'missing "to"', 'text/plain; charset=utf-8');
      c.res.writeHead(302, { location: to, 'cache-control': 'no-store' });
      c.res.end();
    },
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const hostHeader = req.headers.host ?? '127.0.0.1';
        const url = new URL(req.url ?? '/', `http://${hostHeader}`);
        const cookies = parseCookies(req.headers.cookie);
        const ctx: Ctx = {
          req,
          res,
          url,
          hostHeader,
          brand: brandFor(hostHeader),
          cookies,
          form: await readForm(req),
          session: cookies.session ? sessions.get(cookies.session) : undefined,
        };
        const articleMatch = /^\/research\/article\/(\d+)$/.exec(url.pathname);
        if (req.method === 'GET' && articleMatch) {
          const html = articlePage(ctx.brand, Number(articleMatch[1]));
          if (html) return send(res, 200, html);
        }
        const handler = routes[`${req.method} ${url.pathname}`];
        if (handler) return handler(ctx);
        send(res, 404, notFoundPage(url.pathname));
      } catch (error) {
        if (!res.headersSent) send(res, 500, `Server error: ${error instanceof Error ? error.message : 'unknown'}`, 'text/plain; charset=utf-8');
        else res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  boundPort = (server.address() as AddressInfo).port;

  return {
    port: boundPort,
    url: (hostname = '127.0.0.1') => `http://${hostname}:${boundPort}`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

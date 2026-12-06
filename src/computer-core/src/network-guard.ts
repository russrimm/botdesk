/**
 * Applies a `NetworkPolicyEnforcer` to a Playwright browser context.
 *
 *  1. `context.route('**\/*')` checks the first hop of every request; blocked requests abort with `blockedbyclient`.
 *  2. `context.routeWebSocket` closes WebSockets to blocked hosts (route() never sees WebSockets).
 *  3. A per-page CDP Fetch hook at the RESPONSE stage checks every redirect hop. Playwright's route handler is not
 *     invoked for redirect hops, so without this an allowed public site could bounce the browser to
 *     `http://169.254.169.254/` or to the hub on loopback.
 *
 * Known gaps (documented in the README):
 *  - Full Chromium (headed mode, `channel: 'chromium'`) runs cross-site iframes in their own process. Their CDP session
 *    can only be attached after the frame commits, so redirect hops of requests that the iframe's document fires in
 *    its first milliseconds (for example an `<img>` in the initial HTML) are not checked; later requests are. The first
 *    hop of every request is always checked. The default headless shell has no out-of-process iframes.
 *  - Requests made by service workers and dedicated workers are only checked on their first hop.
 *  - WebRTC and other non-HTTP protocols are not covered.
 * Hosted backends must also enforce egress rules at the network layer.
 */
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright';
import type { NetworkPolicyEnforcer } from './network-policy';

export interface NetworkGuardHooks {
  /** The enforcer to consult; looked up per request so the policy can be swapped live. */
  enforcer(): NetworkPolicyEnforcer;
  onBlocked?(info: { url: string; reason: string; via: 'request' | 'redirect' | 'websocket' }): void;
}

interface PausedRequest {
  requestId: string;
  request: { url: string };
  responseStatusCode?: number;
  responseErrorReason?: string;
  responseHeaders?: { name: string; value: string }[];
}

export async function installNetworkPolicy(context: BrowserContext, hooks: NetworkGuardHooks): Promise<void> {
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    try {
      const verdict = await hooks.enforcer().check(url);
      if (verdict.allowed) {
        await route.continue();
        return;
      }
      hooks.onBlocked?.({ url, reason: verdict.reason ?? 'Blocked by network policy.', via: 'request' });
    } catch {
      // Fail closed on unexpected errors; if the page is already gone the abort below is a no-op.
    }
    await route.abort('blockedbyclient').catch(() => undefined);
  });

  await context.routeWebSocket(/.*/, async (ws) => {
    const url = ws.url();
    try {
      const verdict = await hooks.enforcer().check(url);
      if (verdict.allowed) {
        ws.connectToServer();
        return;
      }
      hooks.onBlocked?.({ url, reason: verdict.reason ?? 'Blocked by network policy.', via: 'websocket' });
    } catch {
      /* fail closed */
    }
    await ws.close({ code: 1008, reason: 'Blocked by network policy' }).catch(() => undefined);
  });
}

async function handlePausedResponse(session: CDPSession, event: PausedRequest, hooks: NetworkGuardHooks): Promise<void> {
  try {
    if (event.responseErrorReason) {
      await session.send('Fetch.continueRequest', { requestId: event.requestId });
      return;
    }
    const status = event.responseStatusCode;
    if (status !== undefined && status >= 300 && status < 400) {
      const location = event.responseHeaders?.find((h) => h.name.toLowerCase() === 'location')?.value;
      if (location) {
        let target: string | undefined;
        try {
          target = new URL(location, event.request.url).href;
        } catch {
          target = undefined; // an invalid Location is the browser's problem, not a network target
        }
        if (target) {
          const verdict = await hooks.enforcer().check(target);
          if (!verdict.allowed) {
            hooks.onBlocked?.({ url: target, reason: verdict.reason ?? 'Blocked by network policy.', via: 'redirect' });
            await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
            return;
          }
        }
      }
    }
    await session.send('Fetch.continueResponse', { requestId: event.requestId });
  } catch {
    // The page or target went away, or the request was already settled: nothing left to do.
  }
}

/**
 * Hooks redirect responses of one page (and of its out-of-process iframes, when the browser creates them).
 * Resolves once the page-level hook is active, so callers can attach before the first navigation.
 */
export async function attachRedirectGuard(context: BrowserContext, page: Page, hooks: NetworkGuardHooks): Promise<void> {
  const hooked = new WeakSet<Frame>();
  const attempting = new WeakSet<Frame>();

  /** Returns false when the target has no separate CDP session (a same-process frame). */
  const hook = async (target: Page | Frame): Promise<boolean> => {
    let session: CDPSession;
    try {
      session = await context.newCDPSession(target);
    } catch {
      return false;
    }
    session.on('Fetch.requestPaused', (event) => {
      void handlePausedResponse(session, event, hooks);
    });
    try {
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] });
    } catch {
      /* the target closed while attaching */
    }
    return true;
  };

  const hookFrame = (frame: Frame): void => {
    if (frame === page.mainFrame() || hooked.has(frame) || attempting.has(frame)) return;
    attempting.add(frame);
    void hook(frame).then((ok) => {
      attempting.delete(frame);
      if (ok) hooked.add(frame);
    });
  };

  await hook(page);
  page.on('frameattached', hookFrame);
  // An iframe only gets its own target once it commits a cross-site navigation, so try again then.
  page.on('framenavigated', hookFrame);
  for (const frame of page.frames()) hookFrame(frame);
}

/**
 * Everything at once for a context you manage yourself: request routing, WebSocket routing, and the redirect guard
 * on every existing and future page. The redirect guard attaches asynchronously, so for popups it can miss redirect
 * hops of the very first request; `LocalChromiumComputer` attaches it before navigating instead.
 */
export async function installNetworkGuard(context: BrowserContext, hooks: NetworkGuardHooks): Promise<void> {
  await installNetworkPolicy(context, hooks);
  const attach = (page: Page): void => {
    void attachRedirectGuard(context, page, hooks).catch(() => undefined);
  };
  for (const page of context.pages()) attach(page);
  context.on('page', attach);
}

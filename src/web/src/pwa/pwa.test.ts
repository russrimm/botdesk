// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { fakeApi } from '../../test/helpers';
import { navigateFallbackDenylist, hubPath, pwaOptions, staticAsset } from '../../pwa.config';
import { captureInstallPrompt, isIosSafari, isStandalone, useInstallPrompt } from './install';
import { disablePush, enablePush, hasPushSubscription, pushPermission, urlBase64ToBytes, type PushEnv } from './push';

const webRoot = resolve(import.meta.dirname, '..', '..');
const at = (...parts: string[]): string => join(webRoot, ...parts);
const read = (relative: string): string => readFileSync(at(relative), 'utf8');

const req = (url: string, destination: RequestDestination = ''): { url: URL; request: Request } => ({
  url: new URL(url, self.location.origin),
  request: { destination } as Request,
});

const HUB_PATHS = ['/api', '/api/bots', '/api/screens/s1/take-control', '/ws', '/ws/screens/scr_1', '/wsx', '/files/abc', '/hooks/rt_1', '/.auth/me', '/.auth/login/aad', '/.auth/login/aad/callback'];
const APP_PATHS = ['/', '/index.html', '/assets/app-abc123.js', '/apiary', '/files-list', '/icons/icon-192.png'];

describe('service worker never touches hub routes', () => {
  it('has no route for /api, /files, /ws*, /hooks or /.auth, and does not answer navigations to them', () => {
    for (const path of HUB_PATHS) {
      expect(hubPath(req(path)), path).toBe(true);
      expect(navigateFallbackDenylist.some((re) => re.test(path)), `denylist ${path}`).toBe(true);
    }
    for (const path of APP_PATHS) {
      expect(hubPath(req(path)), path).toBe(false);
    }
    expect(navigateFallbackDenylist.some((re) => re.test('/'))).toBe(false);
    expect(navigateFallbackDenylist.some((re) => re.test('/index.html'))).toBe(false);
  });

  it('registers one runtime route, for same-origin static assets only, and never a NetworkOnly interception', () => {
    const rules = pwaOptions.workbox?.runtimeCaching ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.handler).toBe('StaleWhileRevalidate');
    expect(rules.some((r) => r.handler === 'NetworkOnly')).toBe(false);
    const match = rules[0]?.urlPattern as typeof staticAsset;
    expect(match).toBe(staticAsset);
    for (const path of HUB_PATHS) {
      for (const destination of ['', 'document', 'script', 'style', 'font', 'image', 'manifest'] as const) {
        expect(match(req(path, destination)), `${path} (${destination})`).toBe(false);
      }
    }
  });

  it('only runtime-caches same-origin scripts, styles, fonts and images', () => {
    expect(staticAsset(req('/assets/app.js', 'script'))).toBe(true);
    expect(staticAsset(req('/assets/app.css', 'style'))).toBe(true);
    expect(staticAsset(req('/assets/font.woff2', 'font'))).toBe(true);
    expect(staticAsset(req('/icons/icon.png', 'image'))).toBe(true);
    expect(staticAsset(req('/', 'document'))).toBe(false);
    expect(staticAsset(req('/manifest.webmanifest', 'manifest'))).toBe(false);
    expect(staticAsset({ url: new URL('https://cdn.example.com/lib.js'), request: { destination: 'script' } as Request })).toBe(false);
  });

  it('keeps the serialized matcher in sync with hubPath (the worker gets a copy of the function)', () => {
    for (const path of [...HUB_PATHS, ...APP_PATHS]) {
      expect(staticAsset(req(path, 'image')) && hubPath(req(path)), path).toBe(false);
    }
  });

  it('never precaches data routes', () => {
    const patterns = pwaOptions.workbox?.globPatterns ?? [];
    expect(patterns.some((p) => /api|files|hooks|\.auth|ws/.test(p.replace('webmanifest', '')))).toBe(false);
  });
});

describe('web app manifest', () => {
  const manifest = pwaOptions.manifest as Exclude<NonNullable<typeof pwaOptions.manifest>, false>;

  it('is requested with credentials, because the app sits behind sign-in', () => {
    expect(pwaOptions.useCredentials).toBe(true);
  });

  it('is installable: name, start URL, scope, standalone display and the required icon sizes', () => {
    expect(manifest.name).toBe('BotDesk');
    expect(manifest.short_name).toBe('BotDesk');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    const icons = manifest.icons ?? [];
    expect(icons.some((i) => i.sizes === '192x192' && i.type === 'image/png')).toBe(true);
    expect(icons.some((i) => i.sizes === '512x512' && i.type === 'image/png' && i.purpose === 'any')).toBe(true);
    expect(icons.some((i) => i.purpose === 'maskable')).toBe(true);
  });

  it('ships every icon it references', () => {
    for (const icon of manifest.icons ?? []) {
      expect(existsSync(at('public', icon.src)), icon.src).toBe(true);
    }
    for (const shortcut of manifest.shortcuts ?? []) {
      for (const icon of shortcut.icons ?? []) expect(existsSync(at('public', icon.src)), icon.src).toBe(true);
    }
  });

  it('uses the same paper colors as the stylesheet and the HTML theme-color metas', () => {
    const tokens = read('src/styles/tokens.css');
    const light = /--paper:\s*(#[0-9a-f]{6})/i.exec(tokens)?.[1]?.toUpperCase();
    const dark = /\[data-theme='dark'\][^}]*?--paper:\s*(#[0-9a-f]{6})/is.exec(tokens)?.[1]?.toUpperCase();
    const html = read('index.html');
    expect(manifest.theme_color?.toUpperCase()).toBe(light);
    expect(manifest.background_color?.toUpperCase()).toBe(light);
    expect(html).toContain(`content="${light}" media="(prefers-color-scheme: light)"`);
    expect(html).toContain(`content="${dark}" media="(prefers-color-scheme: dark)"`);
  });

  it('has the head tags a phone needs (viewport-fit for safe areas, iOS icon, language)', () => {
    const html = read('index.html');
    expect(html).toMatch(/<html lang="en"/);
    expect(html).toMatch(/name="viewport" content="[^"]*viewport-fit=cover/);
    expect(html).toMatch(/rel="apple-touch-icon"/);
    expect(html).toMatch(/name="apple-mobile-web-app-capable"/);
    expect(existsSync(at('public', 'icons', 'apple-touch-icon.png'))).toBe(true);
  });
});

describe('built output (when a build exists)', () => {
  const distDir = at('dist');
  const built = existsSync(at('dist', 'sw.js')) && existsSync(at('dist', 'index.html'));

  it.skipIf(!built)('links the manifest with credentials, exactly once, so sign-in cookies are sent', () => {
    const html = readFileSync(at('dist', 'index.html'), 'utf8');
    const links = html.match(/<link[^>]+rel="manifest"[^>]*>/g) ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="/manifest.webmanifest"');
    expect(links[0]).toContain('crossorigin="use-credentials"');
    expect(existsSync(join(distDir, 'manifest.webmanifest'))).toBe(true);
  });

  it.skipIf(!built)('ships a service worker with no network interception of hub routes and no precached data routes', () => {
    const sw = readFileSync(at('dist', 'sw.js'), 'utf8');
    expect(sw).not.toMatch(/NetworkOnly/);
    expect(sw).toMatch(/StaleWhileRevalidate/);
    expect(sw).toMatch(/\.auth/);
    expect(sw).toMatch(/push-handlers\.js/);
    const precache = /precacheAndRoute\(\s*(\[[\s\S]*?\])\s*,/.exec(sw)?.[1] ?? '';
    expect(precache).not.toBe('');
    expect(precache).not.toMatch(/"url":"\/?(api|files|ws|hooks|\.auth)\b/);
  });
});

describe('push notifications', () => {
  function fakeEnv(opts: { permission?: NotificationPermission; request?: NotificationPermission; existing?: boolean; json?: object } = {}) {
    const subscription = {
      toJSON: () => opts.json ?? { endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p256-key', auth: 'auth-key' } },
      unsubscribe: vi.fn(async () => true),
    };
    const subscribe = vi.fn(async () => subscription);
    const registration = { pushManager: { getSubscription: vi.fn(async () => (opts.existing ? subscription : null)), subscribe } };
    const requestPermission = vi.fn(async () => opts.request ?? 'granted');
    const env = {
      navigator: { serviceWorker: { ready: Promise.resolve(registration) } },
      Notification: { permission: opts.permission ?? 'default', requestPermission },
      hasPushManager: true,
    } as unknown as PushEnv;
    return { env, subscribe, subscription, requestPermission, registration };
  }

  it('decodes URL-safe base64 keys', () => {
    expect(Array.from(urlBase64ToBytes('AQAB'))).toEqual([1, 0, 1]);
    expect(Array.from(urlBase64ToBytes('-_8'))).toEqual([251, 255]);
    expect(Array.from(urlBase64ToBytes('AQ'))).toEqual([1]);
  });

  it('reports unsupported browsers without touching the API', async () => {
    const { api, calls } = fakeApi();
    const env = { navigator: undefined, Notification: undefined, hasPushManager: false } as PushEnv;
    expect(pushPermission(env)).toBe('unsupported');
    expect(await enablePush(api, env)).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(calls).toEqual([]);
    expect(await hasPushSubscription(env)).toBe(false);
  });

  it('degrades gracefully when the hub has no VAPID key, before asking for permission', async () => {
    const { api } = fakeApi({ 'GET /api/push/vapid-key': { publicKey: null } });
    const { env, requestPermission } = fakeEnv();
    const result = await enablePush(api, env);
    expect(result).toMatchObject({ ok: false, reason: 'no_server_key' });
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('stops when permission is denied', async () => {
    const { api, calls } = fakeApi({ 'GET /api/push/vapid-key': { publicKey: 'AQAB' } });
    const { env, subscribe } = fakeEnv({ request: 'denied' });
    expect(await enablePush(api, env)).toMatchObject({ ok: false, reason: 'denied' });
    expect(subscribe).not.toHaveBeenCalled();
    expect(calls.map((c) => c.endpoint)).toEqual(['GET /api/push/vapid-key']);
  });

  it('subscribes with the hub key and registers the subscription', async () => {
    const { api, callsTo } = fakeApi({ 'GET /api/push/vapid-key': { publicKey: 'AQAB' }, 'POST /api/push/subscribe': { ok: true } });
    const { env, subscribe } = fakeEnv();
    expect(await enablePush(api, env)).toEqual({ ok: true });
    const options = (subscribe.mock.calls[0] as unknown as [{ userVisibleOnly: boolean; applicationServerKey: Uint8Array }])[0];
    expect(options.userVisibleOnly).toBe(true);
    expect(Array.from(options.applicationServerKey)).toEqual([1, 0, 1]);
    expect(callsTo('POST /api/push/subscribe')[0]?.body).toEqual({ endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p256-key', auth: 'auth-key' } });
  });

  it('reuses an existing subscription instead of creating another', async () => {
    const { api, callsTo } = fakeApi({ 'GET /api/push/vapid-key': { publicKey: 'AQAB' }, 'POST /api/push/subscribe': { ok: true } });
    const { env, subscribe } = fakeEnv({ existing: true });
    expect(await enablePush(api, env)).toEqual({ ok: true });
    expect(subscribe).not.toHaveBeenCalled();
    expect(callsTo('POST /api/push/subscribe')).toHaveLength(1);
  });

  it('rejects incomplete subscriptions and reports API failures', async () => {
    const keyed = fakeApi({ 'GET /api/push/vapid-key': { publicKey: 'AQAB' } });
    expect(await enablePush(keyed.api, fakeEnv({ json: { endpoint: 'https://x', keys: {} } }).env)).toMatchObject({ ok: false, reason: 'failed' });
    expect(keyed.callsTo('POST /api/push/subscribe')).toHaveLength(0);
    const broken = fakeApi({ 'GET /api/push/vapid-key': () => Promise.reject(new ApiError(500, 'internal', 'Hub is down')) });
    expect(await enablePush(broken.api, fakeEnv().env)).toEqual({ ok: false, reason: 'failed', message: 'Hub is down' });
  });

  it('can unsubscribe and tell whether a subscription exists', async () => {
    const { env, subscription } = fakeEnv({ existing: true, permission: 'granted' });
    expect(await hasPushSubscription(env)).toBe(true);
    await disablePush(env);
    expect(subscription.unsubscribe).toHaveBeenCalled();
    expect(await hasPushSubscription(fakeEnv({ existing: false, permission: 'granted' }).env)).toBe(false);
  });
});

describe('install prompt', () => {
  it('detects iOS Safari (which has no install prompt) but not iOS Chrome or desktops', () => {
    const nav = (userAgent: string): Navigator => ({ userAgent }) as Navigator;
    expect(isIosSafari(nav('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'))).toBe(true);
    expect(isIosSafari(nav('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/120.0 Mobile/15E148 Safari/604.1'))).toBe(false);
    expect(isIosSafari(nav('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36'))).toBe(false);
  });

  it('knows when it is already running as an installed app', () => {
    const win = (standalone: boolean, nav = false) => ({ matchMedia: () => ({ matches: standalone }), navigator: { standalone: nav } }) as never;
    expect(isStandalone(win(true))).toBe(true);
    expect(isStandalone(win(false, true))).toBe(true);
    expect(isStandalone(win(false))).toBe(false);
  });

  it('captures beforeinstallprompt, offers install once, and notices when the app gets installed', async () => {
    const stop = captureInstallPrompt(window);
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.canInstall).toBe(false);
    expect(await result.current.install()).toBe('unavailable');

    const prompt = vi.fn(async () => undefined);
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt, userChoice: Promise.resolve({ outcome: 'accepted' as const }) });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.canInstall).toBe(true);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.install();
    });
    expect(outcome).toBe('accepted');
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(result.current.canInstall).toBe(false);

    act(() => {
      window.dispatchEvent(new Event('appinstalled'));
    });
    expect(result.current.installed).toBe(true);
    stop();
  });
});

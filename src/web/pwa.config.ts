import type { VitePWAOptions } from 'vite-plugin-pwa';

type Matcher = (ctx: { url: URL; request: Request }) => boolean;

/**
 * Hub routes that carry per-user data or authentication: `/api` (JSON), `/files` (per-user downloads), `/ws*`
 * (sockets), `/hooks` (webhooks) and Easy Auth (`/.auth`). The service worker must not touch them at all:
 * no route in the worker matches them, so the browser handles them natively (cookies, redirects to sign-in, sockets).
 */
export const hubPath: Matcher = ({ url }) => /^\/(?:(?:api|files|hooks|\.auth)(?:\/|$)|ws)/.test(url.pathname);

/**
 * Same-origin static assets only (scripts, styles, fonts, images served by the app itself). This is the only runtime
 * route. It is serialized into the service worker, so it must be self-contained (it repeats the `hubPath` pattern).
 */
export const staticAsset: Matcher = ({ url, request }) =>
  url.origin === self.location.origin &&
  !/^\/(?:(?:api|files|hooks|\.auth)(?:\/|$)|ws)/.test(url.pathname) &&
  ['style', 'script', 'font', 'image'].includes(request.destination);

/** Navigations to these paths are never answered with the app shell. */
export const navigateFallbackDenylist: RegExp[] = [
  /^\/api(?:\/|$)/,
  /^\/ws/,
  /^\/files(?:\/|$)/,
  /^\/hooks(?:\/|$)/,
  /^\/\.auth(?:\/|$)/,
];

export const pwaOptions: Partial<VitePWAOptions> = {
  registerType: 'prompt',
  injectRegister: false,
  // The app sits behind Entra sign-in: the manifest request must carry the session cookie, or it is
  // redirected to the sign-in page. Adds crossorigin="use-credentials" to the injected <link rel="manifest">.
  useCredentials: true,
  includeAssets: ['favicon.svg', 'icons/*.png', 'icons/*.svg', 'theme-init.js'],
  manifest: {
    id: '/',
    name: 'BotDesk',
    short_name: 'BotDesk',
    description: 'Message a teammate that has its own computer.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    theme_color: '#F4EFE6',
    background_color: '#F4EFE6',
    categories: ['productivity', 'business'],
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
    shortcuts: [
      { name: 'Inbox', url: '/#/inbox', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'Computer', url: '/#/computer', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
    ],
  },
  workbox: {
    globPatterns: ['**/*.{js,css,html,svg,png,woff2,webmanifest}'],
    navigateFallback: 'index.html',
    navigateFallbackDenylist,
    cleanupOutdatedCaches: true,
    importScripts: ['push-handlers.js'],
    runtimeCaching: [
      // The only runtime route. Hub routes (/api, /files, /ws*, /hooks, /.auth) have no route here on purpose:
      // the worker never intercepts, caches or redirects them, so cookies and sign-in redirects work natively.
      {
        urlPattern: staticAsset,
        handler: 'StaleWhileRevalidate',
        options: {
          cacheName: 'botdesk-static',
          expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 * 30 },
        },
      },
    ],
  },
  devOptions: { enabled: false },
};

import type { ApiFn } from '../api/client';

export type PushPermission = NotificationPermission | 'unsupported';

export interface PushEnv {
  navigator: Pick<Navigator, 'serviceWorker'> | undefined;
  Notification: Pick<typeof Notification, 'permission' | 'requestPermission'> | undefined;
  hasPushManager: boolean;
}

export function browserPushEnv(): PushEnv {
  return {
    navigator: typeof navigator === 'undefined' ? undefined : navigator,
    Notification: typeof Notification === 'undefined' ? undefined : Notification,
    hasPushManager: typeof PushManager !== 'undefined',
  };
}

export function pushPermission(env: PushEnv = browserPushEnv()): PushPermission {
  if (!env.navigator?.serviceWorker || !env.Notification || !env.hasPushManager) return 'unsupported';
  return env.Notification.permission;
}

/** VAPID public key (URL-safe base64) to the byte array `pushManager.subscribe` expects. */
export function urlBase64ToBytes(base64: string): Uint8Array {
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=').replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export type PushResult =
  | { ok: true }
  | { ok: false; reason: 'unsupported' | 'denied' | 'no_server_key' | 'failed'; message: string };

/** Web Push opt-in: asks for permission, subscribes with the hub's VAPID key, and registers the subscription. */
export async function enablePush(api: ApiFn, env: PushEnv = browserPushEnv()): Promise<PushResult> {
  if (pushPermission(env) === 'unsupported') {
    return { ok: false, reason: 'unsupported', message: 'This browser can’t receive push notifications. Install BotDesk or try a different browser.' };
  }
  try {
    const { publicKey } = await api('GET /api/push/vapid-key');
    if (!publicKey) {
      return { ok: false, reason: 'no_server_key', message: 'Push isn’t set up on this hub yet. You’ll still see updates while BotDesk is open.' };
    }
    const permission = await env.Notification?.requestPermission();
    if (permission !== 'granted') {
      return { ok: false, reason: 'denied', message: 'Notifications are blocked. You can allow them in your browser’s site settings.' };
    }
    const registration = await env.navigator?.serviceWorker.ready;
    if (!registration) return { ok: false, reason: 'unsupported', message: 'The service worker isn’t ready yet. Reload and try again.' };
    const existing = await registration.pushManager.getSubscription();
    const subscription =
      existing ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(publicKey) as BufferSource }));
    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.['p256dh'] || !json.keys['auth']) {
      return { ok: false, reason: 'failed', message: 'The browser returned an incomplete subscription.' };
    }
    await api('POST /api/push/subscribe', { body: { endpoint: json.endpoint, keys: { p256dh: json.keys['p256dh'], auth: json.keys['auth'] } } });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : 'Could not turn on notifications.' };
  }
}

export async function disablePush(env: PushEnv = browserPushEnv()): Promise<void> {
  const registration = await env.navigator?.serviceWorker.ready;
  const subscription = await registration?.pushManager.getSubscription();
  await subscription?.unsubscribe();
}

export async function hasPushSubscription(env: PushEnv = browserPushEnv()): Promise<boolean> {
  if (pushPermission(env) === 'unsupported') return false;
  try {
    const registration = await env.navigator?.serviceWorker.ready;
    return Boolean(await registration?.pushManager.getSubscription());
  } catch {
    return false;
  }
}

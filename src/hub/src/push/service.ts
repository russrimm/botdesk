import https from 'node:https';
import { sendNotification } from 'web-push';
import { BotdeskError, nowIso, type Id, type PushSubscriptionInput } from '@botdesk/shared';
import { looksLikeCredential } from '@botdesk/agent';
import { isPrivateHost } from '@botdesk/computer-core';
import type { HubContext } from '../context';
import type { PushService } from '../services/types';
import { createGuardedLookup } from '../ports/features/safe-http';
import { errorMessage, oneLine, sha256Hex } from '../ports/features/util';
import { loadOrCreateVapid, type VapidKeys } from './vapid';

export const PUSH_COLLECTION = 'push_subscriptions';
const MAX_SUBSCRIPTIONS_PER_USER = 20;

/** The only payload shape that leaves the hub. No secrets, no message bodies beyond a short summary. */
export interface PushPayload {
  title: string;
  body: string;
  botId?: Id;
  /** Notification kind (`done`, `needs_approval`, ...); the service worker uses it as the default tag. */
  kind?: string;
  /** Same-origin path to open when the notification is clicked. */
  url?: string;
  /** Notifications with the same tag replace each other. */
  tag?: string;
}

interface StoredSubscription {
  id: string;
  userId: Id;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
}

export interface PushSendOptions {
  vapid: VapidKeys;
  ttl: number;
  urgency: 'very-low' | 'low' | 'normal' | 'high';
}

export type PushSender = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: PushSendOptions,
) => Promise<unknown>;

/** `web-push` with a DNS-guarded agent: the subscription endpoint is client-supplied, so it must not reach private hosts. */
function defaultSender(): PushSender {
  const agent = new https.Agent({ lookup: createGuardedLookup() as never, keepAlive: false });
  return (subscription, payload, options) =>
    sendNotification(subscription, payload, {
      vapidDetails: {
        subject: options.vapid.subject,
        publicKey: options.vapid.publicKey,
        privateKey: options.vapid.privateKey,
      },
      TTL: options.ttl,
      urgency: options.urgency,
      timeout: 10_000,
      agent,
    });
}

export function sanitizePayload(payload: PushPayload): PushPayload {
  let title = oneLine(payload.title, 100) || 'BotDesk';
  let body = oneLine(payload.body, 240);
  if (looksLikeCredential(title)) title = 'BotDesk';
  if (looksLikeCredential(body)) body = 'Open BotDesk to see the details.';
  const url =
    payload.url && /^\/(?!\/)\S*$/.test(payload.url) && payload.url.length <= 300
      ? payload.url
      : undefined;
  const kind =
    payload.kind && /^[a-z][a-z0-9_]{0,31}$/.test(payload.kind) ? payload.kind : undefined;
  const tag = payload.tag && /^[A-Za-z0-9:_.-]{1,64}$/.test(payload.tag) ? payload.tag : undefined;
  return {
    title,
    body,
    ...(payload.botId ? { botId: payload.botId } : {}),
    ...(kind ? { kind } : {}),
    ...(url ? { url } : {}),
    ...(tag ? { tag } : {}),
  };
}

/** Throws `bad_request` unless the subscription looks like a browser push subscription (https endpoint, valid keys). */
export function validateSubscription(input: PushSubscriptionInput): void {
  let url: URL;
  try {
    url = new URL(input.endpoint);
  } catch {
    throw new BotdeskError('bad_request', 'The push endpoint is not a valid URL.', 400);
  }
  if (url.protocol !== 'https:')
    throw new BotdeskError('bad_request', 'The push endpoint must use https.', 400);
  if (url.username || url.password || input.endpoint.length > 2048) {
    throw new BotdeskError('bad_request', 'The push endpoint is not acceptable.', 400);
  }
  if (isPrivateHost(url.hostname)) {
    throw new BotdeskError('bad_request', 'The push endpoint must be a public host.', 400);
  }
  const p256dh = Buffer.from(input.keys.p256dh, 'base64url');
  const auth = Buffer.from(input.keys.auth, 'base64url');
  if (p256dh.length !== 65 || p256dh[0] !== 4) {
    throw new BotdeskError(
      'bad_request',
      'keys.p256dh must be an uncompressed P-256 public key.',
      400,
    );
  }
  if (auth.length !== 16) throw new BotdeskError('bad_request', 'keys.auth must be 16 bytes.', 400);
}

export class PushServiceImpl implements PushService {
  readonly #ctx: HubContext;
  readonly #sender: PushSender;
  readonly #loadVapid: () => VapidKeys;
  #vapid?: VapidKeys;
  #vapidFailed = false;

  constructor(
    ctx: HubContext,
    options: { sender?: PushSender; vapid?: VapidKeys; persistKeys?: boolean } = {},
  ) {
    this.#ctx = ctx;
    this.#sender = options.sender ?? defaultSender();
    this.#vapid = options.vapid;
    this.#loadVapid = () =>
      loadOrCreateVapid(ctx.config, options.persistKeys ?? !ctx.config.testMode);
  }

  /**
   * Public application server key for `PushManager.subscribe` (never the private key), or null when push is not
   * configured: keys that cannot be persisted would change on every restart and silently break every subscription.
   */
  vapidPublicKey(): string | null {
    return this.#keys()?.publicKey ?? null;
  }

  async subscribe(userId: Id, input: PushSubscriptionInput): Promise<void> {
    validateSubscription(input);
    if (!this.#keys()) {
      throw new BotdeskError('conflict', 'Push notifications are not configured on this hub.', 503);
    }
    const id = sha256Hex(input.endpoint).slice(0, 32);
    const existing = await this.#ctx.store.list<StoredSubscription>(PUSH_COLLECTION, { userId });
    if (!existing.some((s) => s.id === id) && existing.length >= MAX_SUBSCRIPTIONS_PER_USER) {
      // Drop the oldest so a user with many browsers keeps working.
      const oldest = [...existing].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (oldest) await this.#ctx.store.delete(PUSH_COLLECTION, oldest.id);
    }
    await this.#ctx.store.put<StoredSubscription>(PUSH_COLLECTION, {
      id,
      userId,
      endpoint: input.endpoint,
      keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
      createdAt: nowIso(),
    });
  }

  async subscriptionCount(userId: Id): Promise<number> {
    return this.#ctx.store.count(PUSH_COLLECTION, { userId });
  }

  async send(userId: Id, payload: PushPayload): Promise<void> {
    const vapid = this.#keys();
    if (!vapid) return;
    const subscriptions = await this.#ctx.store.list<StoredSubscription>(PUSH_COLLECTION, {
      userId,
    });
    if (subscriptions.length === 0) return;
    const body = JSON.stringify(sanitizePayload(payload));
    const options: PushSendOptions = { vapid, ttl: 60 * 60, urgency: 'normal' };
    await Promise.all(
      subscriptions.map(async (subscription) => {
        try {
          await this.#sender(
            { endpoint: subscription.endpoint, keys: subscription.keys },
            body,
            options,
          );
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) {
            await this.#ctx.store.delete(PUSH_COLLECTION, subscription.id);
          } else {
            // The endpoint is a capability URL: never log it.
            this.#ctx.log.warn({ status, err: errorMessage(err, 120) }, 'web push delivery failed');
          }
        }
      }),
    );
  }

  #keys(): VapidKeys | null {
    if (this.#vapid) return this.#vapid;
    if (this.#vapidFailed) return null;
    try {
      this.#vapid = this.#loadVapid();
      return this.#vapid;
    } catch (err) {
      this.#vapidFailed = true;
      this.#ctx.log.warn(
        { err: errorMessage(err, 120) },
        'web push is disabled: VAPID keys are unavailable',
      );
      return null;
    }
  }
}

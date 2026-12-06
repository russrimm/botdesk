import { newId, type AppNotification, type Bot, type Id } from '@botdesk/shared';
import type { HubContext } from '../context';
import { createMonotonicClock, getOwned, truncate } from '../util/docs';
import { errorText } from '../util/async';
import { SERVICE_KEYS, type NotificationService, type PushService } from './types';

export const NOTIFICATIONS_COLLECTION = 'notifications';
const RETENTION_SECONDS = 60 * 24 * 3600;

export class NotificationsServiceImpl implements NotificationService {
  readonly #clock = createMonotonicClock();

  constructor(private readonly hub: HubContext) {}

  /** Stores, publishes `notification.created`, and sends Web Push when it is enabled for the user and the bot. */
  async notify(args: {
    userId: Id;
    botId?: Id;
    kind: AppNotification['kind'];
    title: string;
    body: string;
  }): Promise<AppNotification> {
    const notification: AppNotification = {
      id: newId('ntf'),
      userId: args.userId,
      ...(args.botId ? { botId: args.botId } : {}),
      kind: args.kind,
      title: truncate(args.title, 120),
      body: truncate(args.body, 500),
      read: false,
      createdAt: this.#clock(),
    };
    await this.hub.store.put(NOTIFICATIONS_COLLECTION, notification, { ttlSeconds: RETENTION_SECONDS });
    this.hub.bus.publish(args.userId, { type: 'notification.created', notification });
    void this.#push(notification);
    return notification;
  }

  /** Newest first. */
  async list(userId: Id, limit = 100): Promise<AppNotification[]> {
    return this.hub.store.list<AppNotification>(NOTIFICATIONS_COLLECTION, {
      userId,
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit,
    });
  }

  async markRead(userId: Id, notificationId: Id): Promise<void> {
    const notification = await getOwned<AppNotification>(
      this.hub.store,
      NOTIFICATIONS_COLLECTION,
      userId,
      notificationId,
      'Notification',
    );
    if (notification.read) return;
    await this.hub.store.put(NOTIFICATIONS_COLLECTION, { ...notification, read: true }, { ttlSeconds: RETENTION_SECONDS });
  }

  async #push(notification: AppNotification): Promise<void> {
    const push = this.hub.services.get(SERVICE_KEYS.push) as PushService | undefined;
    if (!push) return;
    try {
      const settings = await this.hub.users.getSettings(notification.userId);
      if (!settings.notifications) return;
      if (notification.botId) {
        const bot = await this.hub.store.get<Bot>('bots', notification.botId);
        if (bot && bot.userId === notification.userId && !bot.notifications) return;
      }
      await push.send(notification.userId, {
        title: notification.title,
        body: notification.body,
        ...(notification.botId ? { botId: notification.botId, url: `/bots/${notification.botId}` } : {}),
      });
    } catch (error) {
      this.hub.log.warn({ err: errorText(error) }, 'push notification failed');
    }
  }
}

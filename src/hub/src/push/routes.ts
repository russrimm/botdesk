import { z } from 'zod';
import type { RouteTable } from '../routes/define';
import { getService, SERVICE_KEYS } from '../services/types';
import type { PushServiceImpl } from './service';

const SubscribeSchema = z.object({
  endpoint: z.string().min(1).max(2048),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});

export function pushRoutes(): RouteTable {
  return {
    'GET /api/push/vapid-key': {
      // `null` tells the PWA that push is not configured on this hub (it hides the opt-in).
      handler: ({ hub }) => ({
        publicKey: getService<PushServiceImpl>(hub, SERVICE_KEYS.push).vapidPublicKey(),
      }),
    },
    'POST /api/push/subscribe': {
      body: SubscribeSchema as never,
      handler: async ({ hub, user, body }) => {
        await getService<PushServiceImpl>(hub, SERVICE_KEYS.push).subscribe(user.id, body);
        return { ok: true as const };
      },
    },
  };
}

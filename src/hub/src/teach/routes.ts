import { z } from 'zod';
import type { RouteTable } from '../routes/define';
import { getService } from '../services/types';
import { RECORDING_SERVICE_KEY, type RecordingServiceImpl } from './service';

const StartSchema = z.object({ description: z.string().max(5000) });

export function teachRoutes(): RouteTable {
  const svc = (hub: Parameters<typeof getService>[0]): RecordingServiceImpl =>
    getService<RecordingServiceImpl>(hub, RECORDING_SERVICE_KEY);
  return {
    'POST /api/bots/:botId/teach/start': {
      body: StartSchema as never,
      // `warnings` is an extra field next to the documented `recording` and `screen`.
      handler: async ({ hub, user, params, body }) =>
        (await svc(hub).start(user.id, params['botId'] ?? '', body)) as never,
    },
    'POST /api/teach/:recordingId/stop': {
      // Answers at once with status `processing`; `recording.updated` follows with `ready` + `skillId`, or `failed` + `error`.
      handler: async ({ hub, user, params }) =>
        (await svc(hub).stop(user.id, params['recordingId'] ?? '')) as never,
    },
  };
}

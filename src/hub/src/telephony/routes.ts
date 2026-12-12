/**
 * Phone-call routes. `phoneRoutes()` are the typed REST routes behind the signed-in user's session. `telephonyPlugin`
 * registers the carrier's side under `/hooks/telephony/` which is NOT behind the user's session (Container Apps
 * authentication excludes `/hooks/*` and `src/auth.ts` never trusts `X-MS-CLIENT-PRINCIPAL*` there). These endpoints are
 * authenticated by the carrier's signature alone and, for the media stream, by the per-call token that arrives in its
 * `start` message; everything else is refused.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BotdeskError, type PhoneSettings } from '@botdesk/shared';
import type { HubContext } from '../context';
import type { HubPlugin, RouteTable } from '../routes/define';
import { SERVICE_KEYS } from '../services/types';
import type { TelephonyService, VoiceBackendKind } from './service';

const HOOK_MAX_BYTES = 64 * 1024;
const KEEPALIVE_MS = 20_000;

const AnswerSchema = z.object({ questionId: z.string().min(1).max(100), answer: z.string().trim().min(1).max(500) });
const DemoSchema = z.object({ botId: z.string().min(1).max(100).optional() });

function phoneService(hub: HubContext): TelephonyService {
  const service = hub.services.get(SERVICE_KEYS.phone) as TelephonyService | undefined;
  if (!service) throw new BotdeskError('not_found', 'Phone calls are not available on this hub.', 404);
  return service;
}

export function phoneRoutes(): RouteTable {
  return {
    'GET /api/phone/config': {
      handler: ({ hub, user }) => phoneService(hub).config(user.id),
    },
    'GET /api/calls': {
      handler: async ({ hub, user, query }) => ({
        calls: await phoneService(hub).list(user.id, {
          ...(query.limit ? { limit: query.limit } : {}),
          ...(query.botId ? { botId: query.botId } : {}),
        }),
      }),
    },
    'GET /api/calls/:callId': {
      handler: ({ hub, user, params }) => phoneService(hub).get(user.id, params['callId'] ?? ''),
    },
    'POST /api/calls/:callId/hangup': {
      handler: async ({ hub, user, params }) => ({ call: await phoneService(hub).hangUp(user.id, params['callId'] ?? '') }),
    },
    'POST /api/calls/:callId/answer': {
      body: AnswerSchema as never,
      handler: async ({ hub, user, params, body }) => ({
        call: await phoneService(hub).answer(user.id, params['callId'] ?? '', body.questionId, body.answer),
      }),
    },
    'POST /api/dev/phone/demo': {
      body: DemoSchema as never,
      handler: async ({ hub, user, body }) => {
        if (hub.config.authMode !== 'dev') throw new BotdeskError('not_found', 'Not found', 404);
        const { runPhoneDemo } = await import('./demo');
        return runPhoneDemo(hub, user, body.botId);
      },
    },
  };
}

/** Apply a settings change that concerns phone calls: refuse what the hub cannot honor, end calls when they are turned off. */
export async function phoneSettingsGuard(
  hub: HubContext,
  before: PhoneSettings,
  next: PhoneSettings,
): Promise<{ commit(userId: string): Promise<void> }> {
  const service = hub.services.get(SERVICE_KEYS.phone) as TelephonyService | undefined;
  service?.validateSettings(next);
  return { commit: (userId) => service?.onSettingsChanged(userId, before, next) ?? Promise.resolve() };
}

/** `a=1&b=2&b=3` as `{ a: '1', b: ['2', '3'] }`: repeated fields keep every value, signatures cover each of them. */
function parseForm(body: unknown): Record<string, string | string[]> {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : '';
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else out[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
  }
  return out;
}

const pathOf = (req: FastifyRequest): string => req.url.split('?')[0] ?? '';

export const telephonyPlugin: HubPlugin = async (app, hub) => {
  const backendOf = new WeakMap<FastifyRequest, VoiceBackendKind>();
  const serviceOrNull = (): TelephonyService | undefined => {
    const service = hub.services.get(SERVICE_KEYS.phone) as TelephonyService | undefined;
    return service?.active ? service : undefined;
  };

  await app.register(async (scope) => {
    // The carrier signs the exact form fields it sent, so the body is kept raw and decoded here.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: HOOK_MAX_BYTES }, (_req, body, done) => done(null, body));

    const webhook =
      (kind: 'status' | 'amd') =>
      async (req: FastifyRequest, reply: FastifyReply) => {
        const phone = serviceOrNull();
        if (!phone) return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
        const params = parseForm(req.body);
        // The signature comes first: a caller without one learns nothing about which calls exist.
        const backend = phone.verifyWebhook({ path: pathOf(req), headers: req.headers, params });
        if (!backend) return reply.code(403).send({ error: { code: 'forbidden', message: 'The signature check failed.' } });
        const callId = (req.params as { callId: string }).callId;
        const outcome = phone.handleWebhook(callId, kind, backend, params);
        if (outcome === 'unknown') return reply.code(404).send({ error: { code: 'not_found', message: 'Unknown call.' } });
        return reply.code(200).send({});
      };
    scope.post('/hooks/telephony/status/:callId', { bodyLimit: HOOK_MAX_BYTES }, webhook('status'));
    scope.post('/hooks/telephony/amd/:callId', { bodyLimit: HOOK_MAX_BYTES }, webhook('amd'));

    scope.get(
      '/hooks/telephony/stream/:callId',
      {
        websocket: true,
        // Refused before the WebSocket is upgraded: a bad signature, an unknown or finished call, or a second stream.
        onRequest: async (req) => {
          const phone = serviceOrNull();
          if (!phone) throw new BotdeskError('not_found', 'Not found', 404);
          const backend = phone.verifyStream({ path: pathOf(req), headers: req.headers });
          if (!backend) throw new BotdeskError('forbidden', 'The signature check failed.', 403);
          const callId = (req.params as { callId: string }).callId;
          if (!phone.canAcceptStream(callId, backend)) throw new BotdeskError('not_found', 'Unknown call.', 404);
          backendOf.set(req, backend);
        },
      },
      (socket, req) => {
        const phone = serviceOrNull();
        const backend = backendOf.get(req);
        if (!phone || !backend) {
          socket.close(1008, 'refused');
          return;
        }
        // Pings keep an idle-timeout in the path (Container Apps ingress) from closing a quiet but healthy call.
        const ping = setInterval(() => {
          if (socket.readyState === socket.OPEN) socket.ping();
        }, KEEPALIVE_MS);
        ping.unref();
        socket.on('close', () => clearInterval(ping));
        phone.acceptStream((req.params as { callId: string }).callId, backend, socket);
      },
    );

    // `scripts/live-voice-check.mjs` holds this open for minutes through the real ingress. Signed like the stream.
    scope.get(
      '/hooks/telephony/selftest',
      {
        websocket: true,
        onRequest: async (req) => {
          const phone = serviceOrNull();
          if (!phone) throw new BotdeskError('not_found', 'Not found', 404);
          if (!phone.verifyStream({ path: pathOf(req), headers: req.headers })) {
            throw new BotdeskError('forbidden', 'The signature check failed.', 403);
          }
        },
      },
      (socket) => {
        const phone = serviceOrNull();
        if (!phone) socket.close(1008, 'refused');
        else phone.acceptSelftest(socket);
      },
    );
  });
};

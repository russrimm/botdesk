import { BotdeskError } from '@botdesk/shared';
import { z } from 'zod';
import { LiveChatService, type LiveChatEvent } from '../services/liveChat';
import { createLiveAzureDependencies } from '../services/liveChatAzure';
import { listLivePersonas } from '../services/liveChatPersonas';
import { core } from '../services/registry';
import { SERVICE_KEYS, type BotService } from '../services/types';
import type { HubPlugin } from './define';

export function allowedLiveOrigin(origin: string | undefined, host: string | undefined, publicBase?: string): boolean {
  if (!origin || !host) return false;
  try {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return false;
    return url.host.toLowerCase() === host.toLowerCase() || Boolean(publicBase && url.origin === new URL(publicBase).origin);
  } catch { return false; }
}
const command = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), sdp: z.string().min(1).max(65_536), persona: z.string().regex(/^[a-z-]{1,40}$/).optional() }).strict(),
  z.object({ type: z.literal('heartbeat') }).strict(),
  z.object({ type: z.literal('stop') }).strict(),
]);

export const liveChatPlugin: HubPlugin = (app, hub) => {
  const service = new LiveChatService(hub.config.liveChat, createLiveAzureDependencies(hub));
  hub.services.set('liveChat', service);
  hub.onDrain.push(() => service.close());
  const bots = hub.services.get(SERVICE_KEYS.bots) as BotService | undefined;
  if (bots) {
    const unsubscribe = bots.onDeleted((bot) => service.removeForBot(bot.userId, bot.id));
    hub.onClose.push(() => unsubscribe());
  }
  app.get('/api/chat/live/capabilities', async (req) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required.', 401);
    return { enabled: hub.config.liveChat.enabled, model: hub.config.liveChat.deployment, voice: hub.config.liveChat.voice, preview: true, maxDurationMs: 300_000, personas: listLivePersonas() };
  });
  app.get('/api/bots/:botId/voice-sessions', async (req) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required.', 401);
    const { botId } = z.object({ botId: z.string().min(1).max(200) }).parse(req.params);
    await core(hub).bots.require(req.user.id, botId);
    return service.list(req.user.id, botId);
  });
  app.get('/ws/bots/:botId/voice', {
    websocket: true,
    preValidation: async (req) => {
      if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required.', 401);
      if (!allowedLiveOrigin(req.headers.origin, req.headers.host, hub.config.publicBaseUrl)) throw new BotdeskError('forbidden', 'Native voice requires this site origin.', 403);
      const { botId } = z.object({ botId: z.string().min(1).max(200) }).parse(req.params);
      await core(hub).bots.require(req.user.id, botId);
    },
  }, (socket, req) => {
    const user = req.user!;
    const { botId } = z.object({ botId: z.string() }).parse(req.params);
    const abort = new AbortController();
    let started = false;
    let id: string | undefined;
    let beat = Date.now();
    const send = (event: LiveChatEvent): void => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event)); };
    const stop = (): void => {
      abort.abort(new Error('Browser voice control closed.'));
      if (id) void service.stop(user.id, id, 'Browser stopped voice.').catch((error: unknown) => {
        if (!(error instanceof BotdeskError && error.code === 'not_found')) hub.log.warn({ code: 'voice_stop_failed' }, 'voice stop failed');
      });
    };
    const heartbeat = setInterval(() => {
      if (Date.now() - beat >= 15_000) { stop(); socket.close(4408, 'heartbeat timeout'); }
    }, 1000);
    socket.on('close', () => { clearInterval(heartbeat); stop(); });
    socket.on('error', () => { stop(); });
    socket.on('message', (data) => {
      void (async () => {
        const text = data.toString();
        if (Buffer.byteLength(text) > 70_000) throw new BotdeskError('bad_request', 'Voice command is too large.', 400);
        const parsed = command.parse(JSON.parse(text));
        if (parsed.type === 'stop') { stop(); return; }
        if (parsed.type === 'heartbeat') {
          beat = Date.now();
          if (id) service.heartbeat(user.id, id);
          return;
        }
        if (started) throw new BotdeskError('bad_request', 'Voice has already started on this connection.', 400);
        started = true;
        const answer = await service.start(user.id, botId, parsed.sdp, send, abort.signal, parsed.persona);
        id = answer.id;
        send({ type: 'answer', ...answer });
      })().catch((error: unknown) => {
        hub.log.warn({ code: error instanceof BotdeskError ? error.code : 'voice_error' }, 'voice control failed');
        send({ type: 'error', code: error instanceof BotdeskError ? error.code : 'voice_error', message: error instanceof BotdeskError ? error.message : 'Native voice could not connect. Remote closure may be unconfirmed.' });
        stop(); socket.close(4400, 'voice failed');
      });
    });
  });
};

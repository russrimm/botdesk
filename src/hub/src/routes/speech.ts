import { z } from 'zod';
import { BotdeskError } from '@botdesk/shared';
import { core } from '../services/registry';
import { SpeechSynthesizer } from '../services/speech';
import type { HubPlugin } from './define';

export const speechPlugin: HubPlugin = (app, hub) => {
  const speech = new SpeechSynthesizer(hub.config.chat.speech);
  const requests = new Map<string, { started: number; count: number }>();
  hub.onClose.push(() => speech.close());

  app.get('/api/chat/capabilities', async (req) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
    return {
      fast: hub.config.chat.enabled && hub.config.modelMode === 'foundry' && Boolean(hub.config.foundryEndpoint),
      speech: Boolean(hub.config.chat.speech.region && hub.config.chat.speech.resourceId),
      deployment: hub.config.chat.deployment,
      voice: hub.config.chat.speech.voice,
    };
  });

  app.post('/api/messages/:messageId/speech', async (req, reply) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
    z.object({}).strict().parse(req.body ?? {});
    const { messageId } = z.object({ messageId: z.string().min(1).max(200) }).parse(req.params);
    const message = await core(hub).conversations.getMessage(req.user.id, messageId);
    if (message.authorKind !== 'bot') throw new BotdeskError('bad_request', 'Only bot replies can be read aloud.', 400);
    const text = message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
    const now = Date.now();
    for (const [id, value] of requests) if (now - value.started >= 60_000) requests.delete(id);
    const budget = requests.get(req.user.id) ?? { started: now, count: 0 };
    if (budget.count >= 20) throw new BotdeskError('rate_limited', 'Speech request limit reached. Try again in a minute.', 429);
    budget.count++;
    requests.set(req.user.id, budget);
    const controller = new AbortController();
    const stop = (): void => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.on('close', stop);
    try {
      const audio = await speech.synthesize(text, controller.signal);
      return reply.type('audio/mpeg')
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .send(audio);
    } catch (error) {
      hub.log.warn({ messageId, code: error instanceof BotdeskError ? error.code : 'internal' }, 'chat speech failed');
      throw error;
    } finally {
      reply.raw.off('close', stop);
    }
  });
};

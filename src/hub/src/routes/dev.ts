import { BotdeskError } from '@botdesk/shared';
import { core } from '../services/registry';
import { ModelScriptSchema, MAX_SCRIPT_STEPS, toScriptStep } from '../services/runs/script';
import type { HubPlugin } from './define';

const LABELS = ['planner', 'cua', 'review', 'summarize', 'skill', 'default'];

/**
 * Dev only (`AUTH_MODE=dev`, `MODEL_MODE=scripted`): load a JSON script into the scripted model so tests and E2E runs are
 * deterministic. The format is documented in `services/runs/script.ts` and the hub README.
 *
 *   POST /api/dev/model-script   { reset?: boolean, queues: { planner: [ {text:"..."} ], cua: [...], review: [...] } }
 *   GET  /api/dev/model-script   -> { remaining: { planner: 0, ... }, requests: <calls so far> }
 */
export const devPlugin: HubPlugin = (app, hub) => {
  if (hub.config.authMode !== 'dev') return;

  const requireScripted = (): void => {
    if (hub.config.modelMode !== 'scripted') {
      throw new BotdeskError('conflict', 'The model is not in scripted mode (MODEL_MODE=scripted).', 409);
    }
  };
  const remaining = (): Record<string, number> => {
    const { scripted } = core(hub).models;
    return Object.fromEntries(LABELS.map((label) => [label, scripted.remaining(label)]));
  };

  app.post('/api/dev/model-script', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
    requireScripted();
    const script = ModelScriptSchema.parse(req.body ?? {});
    const total = Object.values(script.queues).reduce((n, steps) => n + steps.length, 0);
    if (total > MAX_SCRIPT_STEPS) throw new BotdeskError('limit_exceeded', `A script can have at most ${MAX_SCRIPT_STEPS} steps.`, 422);
    const converted = Object.entries(script.queues).map(([label, steps]) => {
      try {
        return [label, steps.map(toScriptStep)] as const;
      } catch (error) {
        throw new BotdeskError('bad_request', `Queue "${label}": ${error instanceof Error ? error.message : 'invalid step'}`, 400);
      }
    });
    const models = core(hub).models;
    const model = script.reset ? models.resetScripted() : models.scripted;
    for (const [label, steps] of converted) model.enqueueFor(label, ...steps);
    return { ok: true as const, queued: Object.fromEntries(converted.map(([label]) => [label, model.remaining(label)])) };
  });

  app.get('/api/dev/model-script', async (req) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
    requireScripted();
    return { remaining: remaining(), requests: core(hub).models.scripted.calls.length };
  });
};

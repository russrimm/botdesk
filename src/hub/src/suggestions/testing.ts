/** Fixtures for the suggestion and initiative tests: the routine environment plus the suggestion services. */
import { newId, nowIso, type MemoryEntry } from '@botdesk/shared';
import { registerService } from '../services/types';
import { makeRoutineEnv, type RoutineEnv } from '../routines/testing';
import { InitiativeService, type InitiativeOptions } from './initiative';
import { INITIATIVE_SERVICE_KEY } from './routes';
import { SUGGESTION_SERVICE_KEY, SuggestionServiceImpl } from './service';

export interface SuggestionEnv extends RoutineEnv {
  suggestions: SuggestionServiceImpl;
  initiative: InitiativeService;
  /** Add work-log entries for the primary bot (oldest first, so the last one is the newest). */
  addWorklog(...texts: string[]): Promise<void>;
}

export async function makeSuggestionEnv(
  options: Parameters<typeof makeRoutineEnv>[0] & { initiative?: InitiativeOptions } = {},
): Promise<SuggestionEnv> {
  const env = await makeRoutineEnv(options);
  const suggestions = new SuggestionServiceImpl(env.ctx);
  const initiative = new InitiativeService(env.ctx, suggestions, {
    now: () => env.clock.now,
    ...options.initiative,
  });
  registerService(env.ctx, SUGGESTION_SERVICE_KEY, suggestions);
  registerService(env.ctx, INITIATIVE_SERVICE_KEY, initiative);
  let sequence = 0;
  return {
    ...env,
    suggestions,
    initiative,
    async addWorklog(...texts) {
      for (const text of texts) {
        sequence += 1;
        await env.ctx.store.put<MemoryEntry>('memory', {
          id: newId('mem'),
          userId: env.user.id,
          scope: 'bot',
          botId: env.bot.id,
          kind: 'worklog',
          text,
          createdAt: new Date(Date.parse(nowIso()) + sequence).toISOString(),
          source: 'bot',
        });
      }
    },
  };
}

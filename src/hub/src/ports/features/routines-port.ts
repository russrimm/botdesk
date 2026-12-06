import { BotdeskError, type Routine, type RoutineInput } from '@botdesk/shared';
import type { RoutinesPort, RunContext } from '@botdesk/agent';
import type { RoutineServiceImpl } from '../../routines/service';

/** A run nobody is watching: routines, webhooks, inbound mail, bot-to-bot messages and system work. */
const isBackground = (ctx: RunContext): boolean => ctx.background || ctx.trigger !== 'user';

/**
 * The agent's `RoutinesPort`. A bot only sees and changes ITS OWN routines. Background runs (which may have been started by
 * outside content such as an email) cannot create routines or edit them, except to pause one: otherwise a prompt-injected
 * run could plant a recurring job that outlives the conversation.
 */
export function createRoutinesPort(routines: () => RoutineServiceImpl): RoutinesPort {
  const owned = async (ctx: RunContext, routineId: string): Promise<Routine> => {
    const routine = await routines().get(ctx.userId, routineId);
    if (routine.botId !== ctx.botId) throw new BotdeskError('not_found', 'Routine not found', 404);
    return routine;
  };
  return {
    list: (ctx) => routines().list(ctx.userId, ctx.botId),
    async create(ctx, input: RoutineInput) {
      if (isBackground(ctx)) {
        throw new BotdeskError(
          'policy_denied',
          'Routines can only be created while talking to the user. Ask the user to create it, or suggest it in your reply.',
          403,
        );
      }
      return routines().create(ctx.userId, { ...input, botId: ctx.botId });
    },
    async update(ctx, routineId, patch) {
      await owned(ctx, routineId);
      if (isBackground(ctx)) {
        const keys = Object.keys(patch).filter(
          (k) => (patch as Record<string, unknown>)[k] !== undefined,
        );
        if (keys.length !== 1 || patch.paused !== true) {
          throw new BotdeskError(
            'policy_denied',
            'Background work can only pause a routine, not change it.',
            403,
          );
        }
      }
      const { botId: _ignored, ...safe } = patch;
      return routines().update(ctx.userId, routineId, safe);
    },
  };
}

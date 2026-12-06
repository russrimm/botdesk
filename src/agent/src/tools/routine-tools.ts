import type { Routine, RoutineInput, RoutineTrigger } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { z } from 'zod';
import { oneLine } from '../util/text';
import { checkNavigationUrl } from '../util/urls';
import { deniedResult } from './helpers';
import type { Tool, ToolResult } from './types';
import { defineTool, failure } from './types';

const scheduleTrigger = z.object({
  type: z.literal('schedule'),
  cron: z
    .string()
    .optional()
    .describe(
      'Five-field cron in the user\'s time zone, e.g. "0 8 * * 1-5". Use this OR everyMinutes.',
    ),
  everyMinutes: z
    .number()
    .int()
    .optional()
    .describe(`Repeat every N minutes (at least ${LIMITS.routines.minScheduleMinutes}).`),
  timezone: z.string().optional().describe("IANA time zone; defaults to the user's."),
});
const webhookTrigger = z.object({ type: z.literal('webhook'), filter: z.string().optional() });
const emailTrigger = z.object({
  type: z.literal('email'),
  senders: z.array(z.string()).optional(),
  subjectContains: z.string().optional(),
  alias: z.string().optional(),
  includeUnauthenticated: z.boolean().optional(),
});
const watchTrigger = z.object({
  type: z.literal('watch'),
  target: z.union([
    z.object({ kind: z.literal('web'), url: z.string(), selector: z.string().optional() }),
    z.object({ kind: z.literal('app'), connectorId: z.string(), query: z.string() }),
  ]),
  intervalMinutes: z.number().int(),
  change: z
    .string()
    .optional()
    .describe('Plain-language description of the change that counts, e.g. "a price drop".'),
});
const eventTrigger = z.object({
  type: z.literal('event'),
  source: z.enum(['github', 'slack', 'teams', 'linear', 'sentry', 'pagerduty', 'gmail', 'other']),
  description: z.string().optional(),
  filter: z.record(z.string(), z.string()).optional(),
});
const trigger = z.discriminatedUnion('type', [
  scheduleTrigger,
  webhookTrigger,
  emailTrigger,
  watchTrigger,
  eventTrigger,
]);

type TriggerArg = z.infer<typeof trigger>;

/** Limits from `LIMITS.routines`; the hub enforces them too, this gives the bot an actionable message first. */
export function validateRoutineTriggers(triggers: readonly TriggerArg[]): string | undefined {
  if (triggers.length === 0) return 'A routine needs at least one trigger.';
  if (triggers.length > LIMITS.routines.triggersPerRoutine)
    return `A routine can have at most ${LIMITS.routines.triggersPerRoutine} triggers.`;
  let watched = 0;
  for (const t of triggers) {
    if (t.type === 'schedule') {
      if (!t.cron === (t.everyMinutes === undefined))
        return 'A schedule needs exactly one of cron or everyMinutes.';
      if (t.everyMinutes !== undefined && t.everyMinutes < LIMITS.routines.minScheduleMinutes) {
        return `Schedules can repeat at most every ${LIMITS.routines.minScheduleMinutes} minutes.`;
      }
      if (t.cron && t.cron.trim().split(/\s+/).length !== 5)
        return 'A cron expression needs five fields (minute hour day-of-month month day-of-week).';
    } else if (t.type === 'email') {
      if ((t.senders?.length ?? 0) > LIMITS.routines.emailSendersPerTrigger)
        return `An email trigger can list at most ${LIMITS.routines.emailSendersPerTrigger} senders.`;
    } else if (t.type === 'watch') {
      watched += 1;
      if (t.target.kind === 'web') {
        if (t.intervalMinutes < LIMITS.routines.watchWebMinIntervalMinutes)
          return `Watching a web page needs an interval of at least ${LIMITS.routines.watchWebMinIntervalMinutes} minutes.`;
        const nav = checkNavigationUrl(t.target.url);
        if (!nav.ok) return `That page cannot be watched: ${nav.reason}`;
      } else if (t.intervalMinutes < LIMITS.routines.watchAppIntervalMinutes) {
        return `Watching an app needs an interval of at least ${LIMITS.routines.watchAppIntervalMinutes} minutes.`;
      }
    }
  }
  if (watched > LIMITS.routines.watchedTargetsPerRoutine)
    return `A routine can watch at most ${LIMITS.routines.watchedTargetsPerRoutine} targets.`;
  return undefined;
}

function describeTrigger(t: RoutineTrigger): string {
  switch (t.type) {
    case 'schedule':
      return t.cron ? `schedule "${t.cron}" (${t.timezone})` : `every ${t.everyMinutes} min`;
    case 'watch':
      return `watch ${t.target.kind === 'web' ? t.target.url : 'app'} every ${t.intervalMinutes} min`;
    case 'email':
      return 'incoming email';
    case 'event':
      return `${t.source} event`;
    default:
      return 'webhook';
  }
}

function formatRoutine(r: Routine): string {
  return `- [${r.id}] "${oneLine(r.name, 60)}"${r.paused ? ' (paused)' : ''}: ${oneLine(r.instruction, 120)} | triggers: ${r.triggers.map(describeTrigger).join('; ')}${r.nextRunAt ? ` | next run ${r.nextRunAt}` : ''}`;
}

const routineList = defineTool({
  name: 'routine_list',
  description: 'List the routines (automations) you own.',
  schema: z.object({}),
  describe: () => 'Listing routines',
  async run(_a, rt): Promise<ToolResult> {
    const routines = rt.ports.routines;
    if (!routines) return failure('Routines are not available.');
    const list = await routines.list(rt.ctx);
    return {
      text: list.length > 0 ? list.map(formatRoutine).join('\n') : 'You have no routines yet.',
      summary: `Listed routines (${list.length})`,
    };
  },
});

const routineCreate = defineTool({
  name: 'routine_create',
  description:
    'Create a routine: an instruction you run automatically when a trigger fires (schedule, webhook, incoming email, watched page/app, event). Routines run in the background: emails become drafts and risky actions wait for approval. Only create one when the user asked for it.',
  schema: z.object({
    name: z.string().min(1).max(80),
    instruction: z
      .string()
      .min(3)
      .max(4000)
      .describe('What to do on each run, written as the user would say it. No passwords.'),
    triggers: z.array(trigger).min(1).max(LIMITS.routines.triggersPerRoutine),
    skill_ids: z.array(z.string()).optional(),
  }),
  describe: (a) => `Creating the routine "${oneLine(a.name, 60)}"`,
  async run(a, rt): Promise<ToolResult> {
    const routines = rt.ports.routines;
    if (!routines) return failure('Routines are not available.');
    const bad = validateRoutineTriggers(a.triggers);
    if (bad) return failure(bad);
    const existing = await routines.list(rt.ctx);
    if (existing.length >= LIMITS.routines.perBot)
      return failure(`This bot already has the maximum of ${LIMITS.routines.perBot} routines.`);
    const settings = await rt.settings();
    const input: RoutineInput = {
      botId: rt.ctx.botId,
      name: a.name.trim(),
      instruction: a.instruction.trim(),
      ...(a.skill_ids?.length ? { skillIds: a.skill_ids } : {}),
      triggers: a.triggers.map((t) =>
        t.type === 'schedule'
          ? ({ ...t, timezone: t.timezone ?? settings.timezone } as RoutineTrigger)
          : (t as RoutineTrigger),
      ),
    };
    const summary = `Create the routine "${oneLine(input.name, 60)}"`;
    const outcome = await rt.gate.check({
      tool: 'routine_create',
      category: 'automation',
      summary,
      args: {
        name: input.name,
        instruction: oneLine(input.instruction, 200),
        triggers: input.triggers.map(describeTrigger),
      },
      text: input.instruction,
    });
    if (!outcome.allowed) return deniedResult(outcome, summary);
    const routine = await routines.create(rt.ctx, input);
    return {
      text: `Created the routine "${routine.name}" (id ${routine.id}).`,
      summary: `Created the routine "${routine.name}"`,
    };
  },
});

const routineUpdate = defineTool({
  name: 'routine_update',
  description: 'Change, pause or resume one of your routines.',
  schema: z.object({
    id: z.string().min(1),
    name: z.string().min(1).max(80).optional(),
    instruction: z.string().min(3).max(4000).optional(),
    triggers: z.array(trigger).min(1).max(LIMITS.routines.triggersPerRoutine).optional(),
    paused: z.boolean().optional(),
  }),
  describe: (a) => `Updating the routine ${a.id}`,
  async run(a, rt): Promise<ToolResult> {
    const routines = rt.ports.routines;
    if (!routines) return failure('Routines are not available.');
    if (a.triggers) {
      const bad = validateRoutineTriggers(a.triggers);
      if (bad) return failure(bad);
    }
    const settings = await rt.settings();
    const patch = {
      ...(a.name ? { name: a.name.trim() } : {}),
      ...(a.instruction ? { instruction: a.instruction.trim() } : {}),
      ...(a.triggers
        ? {
            triggers: a.triggers.map((t) =>
              t.type === 'schedule'
                ? ({ ...t, timezone: t.timezone ?? settings.timezone } as RoutineTrigger)
                : (t as RoutineTrigger),
            ),
          }
        : {}),
      ...(a.paused !== undefined ? { paused: a.paused } : {}),
    };
    // Pausing is always safe; anything else changes what runs unattended.
    const onlyPause = Object.keys(patch).length === 1 && a.paused === true;
    if (!onlyPause) {
      const summary = `Update the routine ${a.id}`;
      const outcome = await rt.gate.check({
        tool: 'routine_update',
        category: 'automation',
        summary,
        args: {
          id: a.id,
          ...(a.name ? { name: a.name } : {}),
          ...(a.instruction ? { instruction: oneLine(a.instruction, 200) } : {}),
          ...(a.paused !== undefined ? { paused: a.paused } : {}),
        },
        text: a.instruction,
      });
      if (!outcome.allowed) return deniedResult(outcome, summary);
    }
    const routine = await routines.update(rt.ctx, a.id, patch);
    return {
      text: `Updated the routine "${routine.name}"${routine.paused ? ' (paused)' : ''}.`,
      summary: `Updated the routine "${routine.name}"`,
    };
  },
});

export const routineTools: Tool[] = [routineList, routineCreate, routineUpdate];

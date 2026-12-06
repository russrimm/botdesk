import { BotdeskError, LIMITS, type RoutineTrigger } from '@botdesk/shared';
import { assertSafeUrl } from '../ports/features/safe-http';
import { normalizeSenderPattern } from './match';
import { MAX_EVERY_MINUTES, cronProblem, isValidTimeZone } from './schedule';

export const NAME_MAX = 80;
export const INSTRUCTION_MAX = 4000;
const MAX_SKILLS = 50;
const EVENT_SOURCES = [
  'github',
  'slack',
  'teams',
  'linear',
  'sentry',
  'pagerduty',
  'gmail',
  'other',
] as const;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FILTER_KEY = /^[A-Za-z0-9_.-]{1,100}$/;

export interface TriggerContext {
  /** The user's time zone, used when a schedule does not name one. */
  timezone: string;
  /** Epoch ms used to evaluate cron expressions. */
  now: number;
  /** Web pages watched by the user's OTHER routines (`LIMITS.routines.watchedWebPagesTotal` applies across routines). */
  webWatchesElsewhere: number;
  /** Tests only: let page watches target loopback fixtures. */
  allowPrivateWatchUrls?: boolean;
}

const bad = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);
const limit = (message: string): BotdeskError => new BotdeskError('limit_exceeded', message, 400);

export function validateName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw bad('Give the routine a name.');
  if (name.length > NAME_MAX) throw bad(`Names can be up to ${NAME_MAX} characters.`);
  return name;
}

export function validateInstruction(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw bad('Tell the bot what to do on each run.');
  if (text.length > INSTRUCTION_MAX)
    throw bad(`The instruction can be up to ${INSTRUCTION_MAX} characters.`);
  return text;
}

export function validateSkillIds(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !id))
    throw bad('skillIds must be a list of skill ids.');
  const ids = [...new Set(raw as string[])];
  if (ids.length > MAX_SKILLS) throw bad(`A routine can use at most ${MAX_SKILLS} skills.`);
  return ids;
}

function intervalIn(value: unknown, min: number, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value))
    throw bad(`${what} must be a whole number of minutes.`);
  if (value < min) throw bad(`${what} must be at least ${min} minutes.`);
  if (value > MAX_EVERY_MINUTES) throw bad(`${what} must be at most ${MAX_EVERY_MINUTES} minutes.`);
  return value;
}

function text(value: unknown, max: number, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw bad(`${what} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw bad(`${what} can be up to ${max} characters.`);
  return trimmed || undefined;
}

/** Page watches fetch from the hub, so the same destination rules as every other server-side fetch apply. */
function watchUrl(raw: unknown, allowPrivate: boolean): string {
  if (typeof raw !== 'string' || !raw.trim()) throw bad('Enter the address of the page to watch.');
  try {
    return assertSafeUrl(raw.trim(), { protocols: ['https:', 'http:'], allowPrivate }).href;
  } catch (err) {
    throw bad(
      `That page cannot be watched: ${err instanceof BotdeskError ? err.message : 'invalid address'}`,
    );
  }
}

function normalizeTrigger(trigger: RoutineTrigger, ctx: TriggerContext): RoutineTrigger {
  const t = trigger as unknown as Record<string, unknown>;
  switch (t['type']) {
    case 'schedule': {
      const hasCron = typeof t['cron'] === 'string' && t['cron'].trim() !== '';
      const hasEvery = t['everyMinutes'] !== undefined && t['everyMinutes'] !== null;
      if (hasCron === hasEvery) throw bad('A schedule needs exactly one of cron or everyMinutes.');
      const timezone =
        typeof t['timezone'] === 'string' && t['timezone'] ? t['timezone'] : ctx.timezone;
      if (!isValidTimeZone(timezone))
        throw bad(`"${timezone.slice(0, 60)}" is not a known time zone.`);
      if (hasEvery) {
        return {
          type: 'schedule',
          everyMinutes: intervalIn(
            t['everyMinutes'],
            LIMITS.routines.minScheduleMinutes,
            'The interval',
          ),
          timezone,
        };
      }
      const cron = (t['cron'] as string).trim().replace(/\s+/g, ' ');
      const problem = cronProblem(cron, timezone, ctx.now);
      if (problem) throw bad(problem);
      return { type: 'schedule', cron, timezone };
    }
    case 'webhook': {
      const filter = text(t['filter'], 500, 'The filter');
      return { type: 'webhook', ...(filter ? { filter } : {}) };
    }
    case 'email': {
      const raw = t['senders'];
      if (raw !== undefined && (!Array.isArray(raw) || raw.some((s) => typeof s !== 'string')))
        throw bad('senders must be a list of addresses or domains.');
      const list = (raw as string[] | undefined) ?? [];
      if (list.length > LIMITS.routines.emailSendersPerTrigger) {
        throw limit(
          `An email trigger can list at most ${LIMITS.routines.emailSendersPerTrigger} senders.`,
        );
      }
      const senders: string[] = [];
      for (const item of list) {
        const pattern = normalizeSenderPattern(item);
        if (!pattern) throw bad(`"${item.slice(0, 60)}" is not an email address or a domain.`);
        if (!senders.includes(pattern)) senders.push(pattern);
      }
      const subjectContains = text(t['subjectContains'], 200, 'The subject filter');
      const alias = text(t['alias'], 64, 'The alias')?.toLowerCase();
      if (alias && !ALIAS.test(alias))
        throw bad('An alias can use lowercase letters, digits, dots, dashes and underscores.');
      return {
        type: 'email',
        ...(senders.length > 0 ? { senders } : {}),
        ...(subjectContains ? { subjectContains } : {}),
        ...(alias ? { alias } : {}),
        ...(t['includeUnauthenticated'] === true ? { includeUnauthenticated: true } : {}),
      };
    }
    case 'watch': {
      const target = t['target'] as Record<string, unknown> | undefined;
      const change = text(t['change'], 500, 'The change description');
      if (target?.['kind'] === 'web') {
        const url = watchUrl(target['url'], ctx.allowPrivateWatchUrls === true);
        const selector = text(target['selector'], 200, 'The selector');
        return {
          type: 'watch',
          target: { kind: 'web', url, ...(selector ? { selector } : {}) },
          intervalMinutes: intervalIn(
            t['intervalMinutes'],
            LIMITS.routines.watchWebMinIntervalMinutes,
            'Watching a web page needs an interval that',
          ),
          ...(change ? { change } : {}),
        };
      }
      if (target?.['kind'] === 'app') {
        const connectorId =
          typeof target['connectorId'] === 'string' ? target['connectorId'].trim() : '';
        const query = text(target['query'], 500, 'The query');
        if (!connectorId) throw bad('Choose a connected app to watch.');
        if (!query) throw bad('Describe what to look for in the app.');
        return {
          type: 'watch',
          target: { kind: 'app', connectorId, query },
          intervalMinutes: intervalIn(
            t['intervalMinutes'],
            LIMITS.routines.watchAppIntervalMinutes,
            'Watching an app needs an interval that',
          ),
          ...(change ? { change } : {}),
        };
      }
      throw bad('A watch needs a web page or an app to look at.');
    }
    case 'event': {
      const source = t['source'];
      if (!EVENT_SOURCES.includes(source as (typeof EVENT_SOURCES)[number]))
        throw bad('Choose an event source.');
      const description = text(t['description'], 500, 'The description');
      const rawFilter = t['filter'];
      const filter: Record<string, string> = {};
      if (rawFilter !== undefined && rawFilter !== null) {
        if (typeof rawFilter !== 'object' || Array.isArray(rawFilter))
          throw bad('The event filter must be key=value pairs.');
        const entries = Object.entries(rawFilter as Record<string, unknown>);
        if (entries.length > 20) throw bad('An event filter can have at most 20 conditions.');
        for (const [key, value] of entries) {
          if (!FILTER_KEY.test(key)) throw bad(`"${key.slice(0, 40)}" is not a valid filter key.`);
          if (typeof value !== 'string' || value.length === 0 || value.length > 200)
            throw bad(`The filter value for "${key}" must be 1-200 characters.`);
          filter[key] = value;
        }
      }
      return {
        type: 'event',
        source: source as (typeof EVENT_SOURCES)[number],
        ...(description ? { description } : {}),
        ...(Object.keys(filter).length > 0 ? { filter } : {}),
      };
    }
    default:
      throw bad('Unknown trigger type.');
  }
}

/** Validate and normalize a routine's triggers against every limit in `LIMITS.routines`. */
export function normalizeTriggers(input: unknown, ctx: TriggerContext): RoutineTrigger[] {
  if (!Array.isArray(input) || input.length === 0)
    throw bad('A routine needs at least one trigger.');
  if (input.length > LIMITS.routines.triggersPerRoutine) {
    throw limit(`A routine can have at most ${LIMITS.routines.triggersPerRoutine} triggers.`);
  }
  const out = (input as RoutineTrigger[]).map((trigger, index) => {
    try {
      return normalizeTrigger(trigger, ctx);
    } catch (err) {
      if (err instanceof BotdeskError && input.length > 1) {
        throw new BotdeskError(err.code, `Trigger ${index + 1}: ${err.message}`, err.status);
      }
      throw err;
    }
  });
  const watches = out.filter((t) => t.type === 'watch');
  if (watches.length > LIMITS.routines.watchedTargetsPerRoutine) {
    throw limit(`A routine can watch at most ${LIMITS.routines.watchedTargetsPerRoutine} targets.`);
  }
  const webWatches = watches.filter((t) => t.type === 'watch' && t.target.kind === 'web').length;
  if (ctx.webWatchesElsewhere + webWatches > LIMITS.routines.watchedWebPagesTotal) {
    throw limit(
      `Your bots can watch at most ${LIMITS.routines.watchedWebPagesTotal} web pages in total.`,
    );
  }
  return out;
}

export const countWebWatches = (triggers: readonly RoutineTrigger[]): number =>
  triggers.filter((t) => t.type === 'watch' && t.target.kind === 'web').length;

/**
 * Spots scheduled routines that only POLL for something a trigger could catch, so the primary bot can SUGGEST moving them
 * (never changes anything itself). Today: a routine that looks at a web page on a schedule and acts only when the page
 * changed can instead use a page watch, which runs the routine only when the content actually changed.
 */
import { LIMITS, type Routine, type RoutineTrigger } from '@botdesk/shared';
import { nextCronRun } from '../routines/schedule';
import { oneLine, sha256Hex } from '../ports/features/util';

const POLLING =
  /\b(check(?:s|ing)?|monitor(?:s|ing)?|watch(?:es|ing)?|look(?:s|ing)? (?:at|for)|see if|keep an eye|(?:let|tell) me (?:know )?(?:when|if)|notify me (?:when|if)|alert me (?:when|if)|ping me (?:when|if)|any new|is there (?:a |any )?new)\b/i;
const CHANGE =
  /\b(chang(?:e|es|ed)|updates?|updated|new|drops?|dropped|price|in stock|back in stock|available|availability|published|posted|released?|appears?|opens?|sold out|status)\b/i;
/** A routine that reports every time (a digest, a briefing) is not polling: it should keep its schedule. */
const REPORTING = /\b(summar(?:y|ize|ise)|digest|report|briefing|recap|overview|newsletter)\b/i;
const URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/gi;
const MAX_URLS = 3;

export interface TriggerIdea {
  routineId: string;
  title: string;
  description: string;
  /** Triggers to add; the routine's schedule triggers are dropped when the idea is accepted. */
  addTriggers: RoutineTrigger[];
  fingerprint: string;
}

/** Minutes between runs of the first schedule trigger (cron schedules: the gap after the next run). */
function scheduleMinutes(
  trigger: Extract<RoutineTrigger, { type: 'schedule' }>,
  now: number,
): number | undefined {
  if (trigger.everyMinutes) return trigger.everyMinutes;
  if (!trigger.cron) return undefined;
  const first = nextCronRun(trigger.cron, trigger.timezone, now);
  const second =
    first === undefined ? undefined : nextCronRun(trigger.cron, trigger.timezone, first);
  return first !== undefined && second !== undefined
    ? Math.round((second - first) / 60_000)
    : undefined;
}

const human = (minutes: number): string => {
  if (minutes % 1440 === 0) return minutes === 1440 ? 'once a day' : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'every hour' : `every ${minutes / 60} hours`;
  return `every ${minutes} minutes`;
};

/** One idea for the routine, or undefined when it is not a page-polling routine. */
export function pollingIdea(routine: Routine, now: number): TriggerIdea | undefined {
  if (routine.paused) return undefined;
  const schedule = routine.triggers.find(
    (t): t is Extract<RoutineTrigger, { type: 'schedule' }> => t.type === 'schedule',
  );
  if (!schedule || routine.triggers.some((t) => t.type === 'watch')) return undefined;
  const text = routine.instruction;
  if (!POLLING.test(text) || !CHANGE.test(text) || REPORTING.test(text)) return undefined;
  const urls = [...new Set(text.match(URL_IN_TEXT)?.map((u) => u.replace(/[.,;:!?]+$/, '')) ?? [])];
  if (urls.length === 0 || urls.length > MAX_URLS) return undefined;
  const first = urls[0] as string;
  let host: string;
  try {
    const parsed = new URL(first);
    if (parsed.protocol !== 'https:') return undefined;
    host = parsed.hostname;
  } catch {
    return undefined;
  }
  const scheduled = scheduleMinutes(schedule, now) ?? 60;
  const interval = Math.min(1440, Math.max(LIMITS.routines.watchWebMinIntervalMinutes, scheduled));
  const name = oneLine(routine.name, 50);
  return {
    routineId: routine.id,
    title: `Run "${name}" only when ${host} changes`,
    description:
      `"${routine.name}" looks at ${first} ${human(scheduled)} to see whether something changed. ` +
      `I can watch the page instead (checking ${human(interval)}) and run the routine only when the content actually changes, ` +
      "so it does not run when nothing happened. Accepting replaces the routine's schedule with the page watch.",
    addTriggers: [
      { type: 'watch', target: { kind: 'web', url: first }, intervalMinutes: interval },
    ],
    fingerprint: `move:${routine.id}:${sha256Hex(first).slice(0, 12)}`,
  };
}

export function pollingIdeas(routines: readonly Routine[], now: number): TriggerIdea[] {
  return routines.flatMap((routine) => {
    const idea = pollingIdea(routine, now);
    return idea ? [idea] : [];
  });
}

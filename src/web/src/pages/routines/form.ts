import type { Id, Routine, RoutineInput, RoutineTrigger } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';

type EventSource = Extract<RoutineTrigger, { type: 'event' }>['source'];

/** Form-state shape of a trigger: numbers and lists stay as strings until validated. */
export type TriggerDraft =
  | { type: 'schedule'; mode: 'interval' | 'cron'; every: string; cron: string; timezone: string }
  | { type: 'webhook'; filter: string }
  | { type: 'email'; senders: string; subjectContains: string; alias: string; includeUnauthenticated: boolean }
  | { type: 'watch'; kind: 'web' | 'app'; url: string; selector: string; connectorId: string; query: string; interval: string; change: string }
  | { type: 'event'; source: EventSource; description: string; filter: string };

export interface RoutineDraft {
  botId: Id;
  name: string;
  instruction: string;
  skillIds: Id[];
  triggers: TriggerDraft[];
}

export function blankTrigger(type: TriggerDraft['type'], timezone: string): TriggerDraft {
  switch (type) {
    case 'schedule':
      return { type, mode: 'interval', every: '60', cron: '', timezone };
    case 'webhook':
      return { type, filter: '' };
    case 'email':
      return { type, senders: '', subjectContains: '', alias: '', includeUnauthenticated: false };
    case 'watch':
      return { type, kind: 'web', url: '', selector: '', connectorId: '', query: '', interval: String(LIMITS.routines.watchWebMinIntervalMinutes), change: '' };
    case 'event':
      return { type, source: 'github', description: '', filter: '' };
  }
}

const list = (value: string): string[] => value.split(/[,\n;]+/).map((v) => v.trim()).filter(Boolean);

export function draftFromRoutine(routine: Routine): RoutineDraft {
  return {
    botId: routine.botId,
    name: routine.name,
    instruction: routine.instruction,
    skillIds: routine.skillIds,
    triggers: routine.triggers.map((t): TriggerDraft => {
      switch (t.type) {
        case 'schedule':
          return { type: 'schedule', mode: t.cron ? 'cron' : 'interval', every: String(t.everyMinutes ?? 60), cron: t.cron ?? '', timezone: t.timezone };
        case 'webhook':
          return { type: 'webhook', filter: t.filter ?? '' };
        case 'email':
          return { type: 'email', senders: (t.senders ?? []).join(', '), subjectContains: t.subjectContains ?? '', alias: t.alias ?? '', includeUnauthenticated: Boolean(t.includeUnauthenticated) };
        case 'watch':
          return t.target.kind === 'web'
            ? { type: 'watch', kind: 'web', url: t.target.url, selector: t.target.selector ?? '', connectorId: '', query: '', interval: String(t.intervalMinutes), change: t.change ?? '' }
            : { type: 'watch', kind: 'app', url: '', selector: '', connectorId: t.target.connectorId, query: t.target.query, interval: String(t.intervalMinutes), change: t.change ?? '' };
        case 'event':
          return { type: 'event', source: t.source, description: t.description ?? '', filter: Object.entries(t.filter ?? {}).map(([k, v]) => `${k}=${v}`).join('\n') };
      }
    }),
  };
}

export function triggerFromDraft(t: TriggerDraft): RoutineTrigger {
  switch (t.type) {
    case 'schedule':
      return t.mode === 'cron' ? { type: 'schedule', cron: t.cron.trim(), timezone: t.timezone } : { type: 'schedule', everyMinutes: Number(t.every), timezone: t.timezone };
    case 'webhook':
      return { type: 'webhook', filter: t.filter.trim() || undefined };
    case 'email':
      return {
        type: 'email',
        senders: list(t.senders).length ? list(t.senders) : undefined,
        subjectContains: t.subjectContains.trim() || undefined,
        alias: t.alias.trim() || undefined,
        includeUnauthenticated: t.includeUnauthenticated || undefined,
      };
    case 'watch':
      return {
        type: 'watch',
        target: t.kind === 'web' ? { kind: 'web', url: t.url.trim(), selector: t.selector.trim() || undefined } : { kind: 'app', connectorId: t.connectorId, query: t.query.trim() },
        intervalMinutes: Number(t.interval),
        change: t.change.trim() || undefined,
      };
    case 'event': {
      const filter = Object.fromEntries(
        t.filter
          .split('\n')
          .map((line) => line.split('=').map((s) => s.trim()))
          .filter((pair): pair is [string, string] => pair.length === 2 && Boolean(pair[0]) && Boolean(pair[1])),
      );
      return { type: 'event', source: t.source, description: t.description.trim() || undefined, filter: Object.keys(filter).length ? filter : undefined };
    }
  }
}

export function toRoutineInput(draft: RoutineDraft): RoutineInput {
  return {
    botId: draft.botId,
    name: draft.name.trim(),
    instruction: draft.instruction.trim(),
    skillIds: draft.skillIds,
    triggers: draft.triggers.map(triggerFromDraft),
  };
}

export interface ValidationContext {
  /** Web pages already watched by other routines (the account-wide cap applies across routines). */
  otherWebWatches: number;
}

export interface ValidationResult {
  ok: boolean;
  fields: Record<string, string>;
  /** Errors per trigger index. */
  triggers: Record<number, Record<string, string>>;
  /** Problems with the trigger list as a whole. */
  general: string[];
}

const CRON_FIELD = /^[\d*/,\-A-Za-z?LW#]+$/;
const isInteger = (value: string): boolean => /^\d+$/.test(value.trim());

/** Mirrors the hub's limits (`LIMITS.routines`) so mistakes show up before the request is sent. */
export function validateRoutineDraft(draft: RoutineDraft, ctx: ValidationContext = { otherWebWatches: 0 }): ValidationResult {
  const fields: Record<string, string> = {};
  const triggers: Record<number, Record<string, string>> = {};
  const general: string[] = [];
  if (!draft.botId) fields['botId'] = 'Choose which Bot runs this.';
  if (!draft.name.trim()) fields['name'] = 'Give the routine a name.';
  else if (draft.name.length > 80) fields['name'] = 'Names can be up to 80 characters.';
  if (!draft.instruction.trim()) fields['instruction'] = 'Tell the Bot what to do on each run.';

  if (draft.triggers.length === 0) general.push('Add at least one trigger.');
  if (draft.triggers.length > LIMITS.routines.triggersPerRoutine) general.push(`A routine can have up to ${LIMITS.routines.triggersPerRoutine} triggers.`);

  const watches = draft.triggers.filter((t) => t.type === 'watch');
  if (watches.length > LIMITS.routines.watchedTargetsPerRoutine) general.push(`A routine can watch up to ${LIMITS.routines.watchedTargetsPerRoutine} targets.`);
  const webWatches = watches.filter((t) => t.type === 'watch' && t.kind === 'web').length;
  if (ctx.otherWebWatches + webWatches > LIMITS.routines.watchedWebPagesTotal) general.push(`Your Bots can watch up to ${LIMITS.routines.watchedWebPagesTotal} web pages in total.`);

  draft.triggers.forEach((t, index) => {
    const e: Record<string, string> = {};
    if (t.type === 'schedule') {
      if (t.mode === 'interval') {
        if (!isInteger(t.every)) e['every'] = 'Enter a whole number of minutes.';
        else if (Number(t.every) < LIMITS.routines.minScheduleMinutes) e['every'] = `At least every ${LIMITS.routines.minScheduleMinutes} minutes.`;
      } else {
        const parts = t.cron.trim().split(/\s+/);
        if (parts.length !== 5 || !parts.every((p) => CRON_FIELD.test(p))) e['cron'] = 'Use a 5-field cron expression, like 0 9 * * 1-5.';
      }
    } else if (t.type === 'email') {
      if (list(t.senders).length > LIMITS.routines.emailSendersPerTrigger) e['senders'] = `List up to ${LIMITS.routines.emailSendersPerTrigger} senders.`;
      else if (list(t.senders).some((s) => !s.includes('@') && !s.includes('.'))) e['senders'] = 'Use email addresses or domains, separated by commas.';
    } else if (t.type === 'watch') {
      const min = t.kind === 'web' ? LIMITS.routines.watchWebMinIntervalMinutes : LIMITS.routines.watchAppIntervalMinutes;
      if (t.kind === 'web') {
        if (!/^https?:\/\/\S+$/i.test(t.url.trim())) e['url'] = 'Enter a web address starting with http:// or https://.';
      } else {
        if (!t.connectorId) e['connectorId'] = 'Choose a connected app.';
        if (!t.query.trim()) e['query'] = 'Describe what to look for.';
      }
      if (!isInteger(t.interval)) e['interval'] = 'Enter a whole number of minutes.';
      else if (Number(t.interval) < min) e['interval'] = `${t.kind === 'web' ? 'Web pages' : 'Apps'} can be checked at most every ${min} minutes.`;
    } else if (t.type === 'event') {
      const bad = t.filter.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => l.split('=').length !== 2 || l.startsWith('=') || l.endsWith('='));
      if (bad) e['filter'] = `“${bad}” should look like key=value.`;
    }
    if (Object.keys(e).length) triggers[index] = e;
  });

  const ok = Object.keys(fields).length === 0 && Object.keys(triggers).length === 0 && general.length === 0;
  return { ok, fields, triggers, general };
}

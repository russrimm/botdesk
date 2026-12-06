import { describe, expect, it } from 'vitest';
import { LIMITS } from '@botdesk/shared';
import { routine } from '../../../test/fixtures';
import {
  blankTrigger,
  draftFromRoutine,
  toRoutineInput,
  triggerFromDraft,
  validateRoutineDraft,
  type RoutineDraft,
  type TriggerDraft,
} from './form';

const TZ = 'America/Chicago';

const schedule = (every: string): TriggerDraft => ({ ...(blankTrigger('schedule', TZ) as Extract<TriggerDraft, { type: 'schedule' }>), every });

const valid = (extra: Partial<RoutineDraft> = {}): RoutineDraft => ({
  botId: 'bot_scout',
  name: 'Price watch',
  instruction: 'Check the price',
  skillIds: [],
  triggers: [schedule('60')],
  ...extra,
});

describe('validateRoutineDraft basics', () => {
  it('accepts a complete draft', () => {
    expect(validateRoutineDraft(valid())).toEqual({ ok: true, fields: {}, triggers: {}, general: [] });
  });

  it('requires a Bot, a name, an instruction and at least one trigger', () => {
    const result = validateRoutineDraft({ botId: '', name: '  ', instruction: '', skillIds: [], triggers: [] });
    expect(result.ok).toBe(false);
    expect(Object.keys(result.fields).sort()).toEqual(['botId', 'instruction', 'name']);
    expect(result.general).toEqual(['Add at least one trigger.']);
  });

  it('caps the name at 80 characters', () => {
    expect(validateRoutineDraft(valid({ name: 'x'.repeat(81) })).fields['name']).toMatch(/80 characters/);
    expect(validateRoutineDraft(valid({ name: 'x'.repeat(80) })).ok).toBe(true);
  });
});

describe('schedule triggers', () => {
  it(`enforces the ${LIMITS.routines.minScheduleMinutes}-minute minimum`, () => {
    expect(validateRoutineDraft(valid({ triggers: [schedule('4')] })).triggers[0]).toEqual({ every: 'At least every 5 minutes.' });
    expect(validateRoutineDraft(valid({ triggers: [schedule('1')] })).ok).toBe(false);
    expect(validateRoutineDraft(valid({ triggers: [schedule('5')] })).ok).toBe(true);
    expect(validateRoutineDraft(valid({ triggers: [schedule('1440')] })).ok).toBe(true);
  });

  it('wants whole numbers', () => {
    for (const bad of ['', 'abc', '5.5', '-10', '1e3']) {
      expect(validateRoutineDraft(valid({ triggers: [schedule(bad)] })).triggers[0]).toEqual({ every: 'Enter a whole number of minutes.' });
    }
  });

  it('validates 5-field cron expressions', () => {
    const cron = (value: string): TriggerDraft => ({ type: 'schedule', mode: 'cron', every: '60', cron: value, timezone: TZ });
    expect(validateRoutineDraft(valid({ triggers: [cron('0 9 * * 1-5')] })).ok).toBe(true);
    expect(validateRoutineDraft(valid({ triggers: [cron('*/15 8-17 * * MON-FRI')] })).ok).toBe(true);
    for (const bad of ['', 'every day', '0 9 * *', '0 9 * * * *', '0 9 * * 1;5']) {
      expect(validateRoutineDraft(valid({ triggers: [cron(bad)] })).triggers[0]?.['cron']).toMatch(/5-field cron/);
    }
  });
});

describe('trigger count limits', () => {
  it(`allows exactly ${LIMITS.routines.triggersPerRoutine} triggers and rejects one more`, () => {
    const make = (n: number): TriggerDraft[] => Array.from({ length: n }, () => schedule('60'));
    expect(validateRoutineDraft(valid({ triggers: make(LIMITS.routines.triggersPerRoutine) })).ok).toBe(true);
    const over = validateRoutineDraft(valid({ triggers: make(LIMITS.routines.triggersPerRoutine + 1) }));
    expect(over.ok).toBe(false);
    expect(over.general).toEqual([`A routine can have up to ${LIMITS.routines.triggersPerRoutine} triggers.`]);
  });

  it(`caps watched targets per routine (${LIMITS.routines.watchedTargetsPerRoutine}) and web pages overall (${LIMITS.routines.watchedWebPagesTotal})`, () => {
    const watch = (n: number): TriggerDraft[] =>
      Array.from({ length: n }, (_v, i) => ({ ...(blankTrigger('watch', TZ) as Extract<TriggerDraft, { type: 'watch' }>), url: `https://example.com/${i}` }));
    expect(validateRoutineDraft(valid({ triggers: watch(3) })).ok).toBe(true);
    expect(validateRoutineDraft(valid({ triggers: watch(4) })).general).toEqual(['A routine can watch up to 3 targets.']);
    expect(validateRoutineDraft(valid({ triggers: watch(3) }), { otherWebWatches: 3 }).general).toEqual(['Your Bots can watch up to 5 web pages in total.']);
    expect(validateRoutineDraft(valid({ triggers: watch(3) }), { otherWebWatches: 2 }).ok).toBe(true);
  });
});

describe('other trigger types', () => {
  it('checks watch targets and intervals (web 15 min, app 10 min)', () => {
    const web = { ...(blankTrigger('watch', TZ) as Extract<TriggerDraft, { type: 'watch' }>), url: 'https://example.com/p', interval: '14' };
    expect(validateRoutineDraft(valid({ triggers: [web] })).triggers[0]).toEqual({ interval: 'Web pages can be checked at most every 15 minutes.' });
    expect(validateRoutineDraft(valid({ triggers: [{ ...web, interval: '15' }] })).ok).toBe(true);
    expect(validateRoutineDraft(valid({ triggers: [{ ...web, url: 'example.com' }] })).triggers[0]?.['url']).toMatch(/http/);
    const app = { ...web, kind: 'app' as const, url: '', interval: '9' };
    expect(validateRoutineDraft(valid({ triggers: [app] })).triggers[0]).toEqual({
      connectorId: 'Choose a connected app.',
      query: 'Describe what to look for.',
      interval: 'Apps can be checked at most every 10 minutes.',
    });
    expect(validateRoutineDraft(valid({ triggers: [{ ...app, connectorId: 'conn_1', query: 'new issues', interval: '10' }] })).ok).toBe(true);
  });

  it('checks email senders', () => {
    const email = (senders: string): TriggerDraft => ({ type: 'email', senders, subjectContains: '', alias: '', includeUnauthenticated: false });
    expect(validateRoutineDraft(valid({ triggers: [email('billing@example.com, example.org')] })).ok).toBe(true);
    expect(validateRoutineDraft(valid({ triggers: [email('nonsense')] })).triggers[0]?.['senders']).toMatch(/email addresses or domains/);
    const many = Array.from({ length: LIMITS.routines.emailSendersPerTrigger + 1 }, (_v, i) => `u${i}@example.com`).join(', ');
    expect(validateRoutineDraft(valid({ triggers: [email(many)] })).triggers[0]?.['senders']).toMatch(/up to 50/);
    expect(validateRoutineDraft(valid({ triggers: [email('')] })).ok).toBe(true);
  });

  it('checks event filters', () => {
    const event = (filter: string): TriggerDraft => ({ type: 'event', source: 'github', description: '', filter });
    expect(validateRoutineDraft(valid({ triggers: [event('repo=botdesk\nlabel=urgent')] })).ok).toBe(true);
    expect(validateRoutineDraft(valid({ triggers: [event('repo')] })).triggers[0]?.['filter']).toMatch(/key=value/);
    expect(validateRoutineDraft(valid({ triggers: [event('=x')] })).ok).toBe(false);
  });
});

describe('conversion', () => {
  it('turns form state into the API shape', () => {
    const input = toRoutineInput({
      botId: 'bot_scout',
      name: '  Digest  ',
      instruction: '  Summarize  ',
      skillIds: ['skill_1'],
      triggers: [
        schedule('30'),
        { type: 'schedule', mode: 'cron', every: '60', cron: ' 0 9 * * 1-5 ', timezone: TZ },
        { type: 'webhook', filter: '  ' },
        { type: 'email', senders: 'a@example.com; b.example.org\nc@example.com', subjectContains: ' invoice ', alias: '', includeUnauthenticated: false },
        { type: 'watch', kind: 'web', url: ' https://example.com ', selector: '', connectorId: '', query: '', interval: '30', change: 'price drop' },
        { type: 'event', source: 'github', description: '', filter: 'repo = botdesk\nbroken\nlabel=urgent' },
      ],
    });
    expect(input).toEqual({
      botId: 'bot_scout',
      name: 'Digest',
      instruction: 'Summarize',
      skillIds: ['skill_1'],
      triggers: [
        { type: 'schedule', everyMinutes: 30, timezone: TZ },
        { type: 'schedule', cron: '0 9 * * 1-5', timezone: TZ },
        { type: 'webhook' },
        { type: 'email', senders: ['a@example.com', 'b.example.org', 'c@example.com'], subjectContains: 'invoice' },
        { type: 'watch', target: { kind: 'web', url: 'https://example.com' }, intervalMinutes: 30, change: 'price drop' },
        { type: 'event', source: 'github', filter: { repo: 'botdesk', label: 'urgent' } },
      ],
    });
  });

  it('round-trips an existing routine through the form', () => {
    const original = routine({
      triggers: [
        { type: 'schedule', everyMinutes: 120, timezone: TZ },
        { type: 'schedule', cron: '0 9 * * *', timezone: TZ },
        { type: 'watch', target: { kind: 'app', connectorId: 'conn_1', query: 'urgent' }, intervalMinutes: 10 },
        { type: 'event', source: 'slack', description: 'a message', filter: { channel: 'ops' } },
        { type: 'email', senders: ['a@example.com'], alias: 'receipts', includeUnauthenticated: true },
        { type: 'webhook', filter: 'only deploys' },
      ],
    });
    const draft = draftFromRoutine(original);
    expect(draft.triggers.map((t) => t.type)).toEqual(['schedule', 'schedule', 'watch', 'event', 'email', 'webhook']);
    expect(draft.triggers.map(triggerFromDraft)).toEqual(original.triggers);
    expect(validateRoutineDraft(draft).ok).toBe(true);
  });
});

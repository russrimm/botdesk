import { describe, expect, it } from 'vitest';
import { defaultPhoneSettings, type PhoneSettings } from '@botdesk/shared';
import { loadConfig } from '../config';
import { checkDestination, effectiveLimits, evaluateDial, remainingBudgetUsd, type Denial, type Usage } from './policy';

const hub = { ...loadConfig({}).voice, enabled: true };
const idle: Usage = { callsLast24h: 0, spendLast24hUsd: 0, activeForUser: 0, activeInHub: 0 };
const settings = (over: Partial<PhoneSettings> = {}): PhoneSettings => ({ ...defaultPhoneSettings(), enabled: true, ...over });
const denied = (result: unknown): Denial => {
  expect(result).toMatchObject({ ok: false });
  return result as Denial;
};

describe('checkDestination', () => {
  const us = { allowedCountries: ['1'] };

  it('accepts a formatted United States number and returns E.164', () => {
    expect(checkDestination('+1 (555) 555-0123', us)).toEqual({ ok: true, number: '+15555550123' });
    expect(checkDestination('+1 800 555 0199', us)).toEqual({ ok: true, number: '+18005550199' });
  });

  it('refuses numbers that are not E.164', () => {
    expect(denied(checkDestination('555-555-0123', us)).reason).toBe('invalid_number');
    expect(denied(checkDestination('+1555555', us)).reason).toBe('invalid_number');
    expect(denied(checkDestination('call me maybe', us)).reason).toBe('invalid_number');
  });

  it('never calls emergency numbers or short codes, however they are written', () => {
    for (const input of ['911', '+911', '112', '+112', '999', '000', '988', '411', '611', '+1 911 555 0123', '+1 (555) 911-0123']) {
      expect(denied(checkDestination(input, { allowedCountries: ['1', '44', '61'] })).reason, input).toBe('emergency');
    }
  });

  it('blocks premium-rate numbers and the non-US/Canada +1 area codes', () => {
    expect(denied(checkDestination('+1 900 555 0123', us)).reason).toBe('blocked_number');
    expect(denied(checkDestination('+1 555 976 0123', us)).reason).toBe('blocked_number');
    expect(denied(checkDestination('+1 876 555 0123', us)).reason).toBe('blocked_number');
    expect(denied(checkDestination('+1 809 555 0123', us)).reason).toBe('blocked_number');
    expect(denied(checkDestination('+44 9091 234 567', { allowedCountries: ['44'] })).reason).toBe('blocked_number');
    expect(denied(checkDestination('+882 1234 5678', { allowedCountries: ['1'] })).reason).toBe('blocked_number');
  });

  it('only allows the countries on the allow-list', () => {
    const uk = denied(checkDestination('+44 20 7946 0958', us));
    expect(uk.reason).toBe('country_not_allowed');
    expect(uk.message).toContain('+44');
    expect(checkDestination('+44 20 7946 0958', { allowedCountries: ['1', '44'] })).toEqual({ ok: true, number: '+442079460958' });
  });

  it('refuses a call to the carrier number the calls come from', () => {
    expect(denied(checkDestination('+15555550100', { ...us, fromNumber: '+15555550100' })).reason).toBe('blocked_number');
  });
});

describe('effectiveLimits', () => {
  it('never goes above the hub, whatever the user saved', () => {
    const limits = effectiveLimits(
      settings({ allowedCountries: ['1', '44'], maxMinutesPerCall: 30, maxCallsPerDay: 100, dailySpendCapUsd: 500 }),
      { ...hub, limits: { ...hub.limits, maxMinutesPerCall: 15, maxCallsPerDay: 20, dailySpendCapUsd: 8 } },
    );
    expect(limits).toEqual({ allowedCountries: ['1'], maxMinutes: 15, maxCallsPerDay: 20, dailySpendCapUsd: 8 });
  });
});

describe('evaluateDial', () => {
  const dial = (over: Partial<Parameters<typeof evaluateDial>[0]> = {}) =>
    evaluateDial({ number: '+15555550123', settings: settings(), hub, usage: idle, ...over });

  it('places a normal call for the default length at the estimated maximum cost', () => {
    expect(dial()).toEqual({ ok: true, number: '+15555550123', maxMinutes: 10, estimatedMaxCostUsd: 1.2075 });
  });

  it('is off unless both the hub and the user turned it on', () => {
    expect(denied(dial({ settings: settings({ enabled: false }) })).reason).toBe('calls_off');
    expect(denied(dial({ hub: { ...hub, enabled: false } })).message).toContain('hub');
  });

  it('shortens a call to what the user, the hub and the request allow', () => {
    expect(dial({ requestedMinutes: 3 })).toMatchObject({ ok: true, maxMinutes: 3 });
    expect(dial({ requestedMinutes: 25 })).toMatchObject({ ok: true, maxMinutes: 10 });
    expect(dial({ settings: settings({ maxMinutesPerCall: 30 }), requestedMinutes: 40, hub: { ...hub, limits: { ...hub.limits, maxMinutesPerCall: 20 } } })).toMatchObject({ maxMinutes: 20 });
  });

  it('allows one call at a time per user and two per hub', () => {
    expect(denied(dial({ usage: { ...idle, activeForUser: 1 } })).reason).toBe('concurrency_user');
    expect(denied(dial({ usage: { ...idle, activeInHub: 2 } })).reason).toBe('concurrency_hub');
    expect(dial({ usage: { ...idle, activeInHub: 1 } })).toMatchObject({ ok: true });
  });

  it('counts calls per rolling day', () => {
    expect(denied(dial({ usage: { ...idle, callsLast24h: 10 } })).reason).toBe('daily_calls');
    expect(dial({ usage: { ...idle, callsLast24h: 9 } })).toMatchObject({ ok: true });
  });

  it('keeps a call within what the daily budget pays for, and refuses when not even a minute fits', () => {
    const limits = effectiveLimits(settings(), hub);
    expect(dial({ usage: { ...idle, spendLast24hUsd: 4.6 } })).toMatchObject({ ok: true, maxMinutes: 3 });
    expect(remainingBudgetUsd(limits, { ...idle, spendLast24hUsd: 4.9 })).toBeCloseTo(0.1, 4);
    expect(remainingBudgetUsd(limits, { ...idle, spendLast24hUsd: 9 })).toBe(0);
    expect(denied(dial({ usage: { ...idle, spendLast24hUsd: 4.95 } })).reason).toBe('daily_spend');
  });

  it('refuses a number the destination rules refuse', () => {
    expect(denied(dial({ number: '+19115550123' })).reason).toBe('emergency');
    expect(denied(dial({ number: '+442079460958' })).reason).toBe('country_not_allowed');
  });
});

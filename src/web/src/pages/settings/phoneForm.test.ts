import { LIMITS, defaultPhoneSettings } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { checkNewNumber, draftOf, validatePhoneDraft, type PhoneDraft } from './phoneForm';

const limits = { maxMinutesPerCall: 30, maxCallsPerDay: 10, dailySpendCapUsd: 5 };
const draft = (extra: Partial<PhoneDraft> = {}): PhoneDraft => ({ ...draftOf(defaultPhoneSettings(), ['1', '44']), ...extra });
const errorsOf = (extra: Partial<PhoneDraft>) => validatePhoneDraft(draft(extra), limits).errors;

describe('draftOf', () => {
  it('keeps only the countries this hub lists, in the hub’s order', () => {
    const saved = { ...defaultPhoneSettings(), allowedCountries: ['353', '1', '81'] };
    expect(draftOf(saved, ['1', '44', '353']).countries).toEqual(['1', '353']);
  });
});

describe('validatePhoneDraft', () => {
  it('turns a good draft into the settings to save', () => {
    const { settings, errors } = validatePhoneDraft(draft({ enabled: true, minutes: ' 15 ', callsPerDay: '4', capUsd: '$2.5', numbers: ['+15555550123'] }), limits);
    expect(errors).toEqual({});
    expect(settings).toEqual({ enabled: true, allowedCountries: ['1'], maxMinutesPerCall: 15, maxCallsPerDay: 4, dailySpendCapUsd: 2.5, backgroundNumbers: ['+15555550123'] });
  });

  it.each([['0'], ['31'], ['1.5'], ['-3'], ['ten'], ['']])('refuses %j minutes', (minutes) => {
    expect(errorsOf({ minutes }).minutes).toBe('Enter a whole number from 1 to 30.');
    expect(validatePhoneDraft(draft({ minutes }), limits).settings).toBeNull();
  });

  it.each([['0'], ['11'], ['2.5'], ['']])('refuses %j calls per day', (callsPerDay) => {
    expect(errorsOf({ callsPerDay }).callsPerDay).toBe('Enter a whole number from 1 to 10.');
  });

  it.each([['0'], ['0.00'], ['5.01'], ['2.555'], ['five'], ['']])('refuses a %j spend cap', (capUsd) => {
    expect(errorsOf({ capUsd }).capUsd).toBe('Enter an amount from $0.01 to $5.00.');
  });

  it.each([['5'], ['0.01'], ['.5'], ['3.'], ['$4.25']])('accepts a %j spend cap', (capUsd) => {
    expect(errorsOf({ capUsd }).capUsd).toBeUndefined();
  });

  it('needs at least one country', () => {
    expect(errorsOf({ countries: [] }).countries).toBe('Choose at least one country.');
  });
});

describe('checkNewNumber', () => {
  it('normalizes what people type', () => {
    expect(checkNewNumber(' +1 (555) 555-0123 ', [], ['1'])).toEqual({ number: '+15555550123' });
    expect(checkNewNumber('+44 20 7946 0958', [], ['1', '44'])).toEqual({ number: '+442079460958' });
  });

  it.each([['5555550123'], ['911'], ['+1 555 123'], ['+1 555 010 0123'], ['+15555550123 ext 4'], ['call me']])('refuses %j as not a number', (input) => {
    expect(checkNewNumber(input, [], ['1'])).toEqual({ error: expect.stringContaining('doesn’t look like a phone number') });
  });

  it('refuses a number that is listed, outside the allowed countries, or past the limit', () => {
    expect(checkNewNumber('+15555550123', ['+15555550123'], ['1'])).toEqual({ error: 'That number is already on the list.' });
    expect(checkNewNumber('+442079460958', [], ['1'])).toEqual({ error: 'That number isn’t in a country you allowed above.' });
    const full = Array.from({ length: LIMITS.phone.maxBackgroundNumbers }, (_v, i) => `+1555555${String(1000 + i)}`);
    expect(checkNewNumber('+15555550123', full, ['1'])).toEqual({ error: `You can list up to ${LIMITS.phone.maxBackgroundNumbers} numbers.` });
  });
});

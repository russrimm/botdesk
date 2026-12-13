import { describe, expect, it } from 'vitest';
import { LIMITS } from './limits';
import { defaultPhoneSettings, estimateCallCostUsd, maskPhoneNumber, normalizePhoneNumber } from './phone';

describe('normalizePhoneNumber', () => {
  it('accepts common formatting and returns strict E.164', () => {
    expect(normalizePhoneNumber('+1 (555) 555-0123')).toBe('+15555550123');
    expect(normalizePhoneNumber(' +1.555.555.0123 ')).toBe('+15555550123');
    expect(normalizePhoneNumber('+44 20 7946 0958')).toBe('+442079460958');
  });

  it('refuses anything that is not strict E.164', () => {
    for (const bad of ['5555550123', '+0155555501', '+1555555012', '+155555501234', '+1 155 555 0123', '+1 555 155 0123', '+1555555012x3', '+1 555 555 0123;ext=4', 'tel:+15555550123', '+1555*5550123', '']) {
      expect(normalizePhoneNumber(bad), bad).toBeNull();
    }
  });
});

describe('maskPhoneNumber', () => {
  it('keeps only the country code and the last four digits', () => {
    expect(maskPhoneNumber('+15555550123')).toBe('+1 ••• ••• 0123');
    expect(maskPhoneNumber('+442079460958')).toBe('+44 ••• ••• 0958');
    expect(maskPhoneNumber('12')).toBe('••••');
  });
});

describe('estimateCallCostUsd', () => {
  it('prices minutes at carrier plus model rates and adds answering-machine detection once', () => {
    const rates = LIMITS.phone.rates;
    expect(estimateCallCostUsd(600, rates)).toBeCloseTo(10 * (0.02 + 0.1) + 0.0075, 4);
    expect(estimateCallCostUsd(600, rates, { machineDetection: false })).toBeCloseTo(1.2, 4);
    expect(estimateCallCostUsd(0, rates)).toBeCloseTo(0.0075, 4);
  });
});

describe('defaultPhoneSettings', () => {
  it('is off, United States and Canada only, and never shares the array of the defaults', () => {
    const a = defaultPhoneSettings();
    expect(a).toMatchObject({ enabled: false, allowedCountries: ['1'], maxMinutesPerCall: 10, maxCallsPerDay: 10, dailySpendCapUsd: 5, backgroundNumbers: [] });
    a.allowedCountries.push('44');
    expect(defaultPhoneSettings().allowedCountries).toEqual(['1']);
  });
});

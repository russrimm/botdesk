import { LIMITS, callingCodeOf, normalizePhoneNumber, type PhoneConfig, type PhoneSettings } from '@botdesk/shared';
import { formatUsd } from '../../lib/phone';

/** The phone settings as the form edits them: numbers stay text until they are checked. */
export interface PhoneDraft {
  enabled: boolean;
  /** Calling codes, in the order the hub lists them. */
  countries: string[];
  minutes: string;
  callsPerDay: string;
  capUsd: string;
  numbers: string[];
}

export type PhoneErrors = Partial<Record<'countries' | 'minutes' | 'callsPerDay' | 'capUsd', string>>;

/** The hub's ceilings for what a user may set. */
export type PhoneHubLimits = Pick<PhoneConfig['limits'], 'maxMinutesPerCall' | 'maxCallsPerDay' | 'dailySpendCapUsd'>;

/** The saved settings, limited to the countries this hub allows. */
export function draftOf(saved: PhoneSettings, hubCodes: readonly string[]): PhoneDraft {
  return {
    enabled: saved.enabled,
    countries: hubCodes.filter((code) => saved.allowedCountries.includes(code)),
    minutes: String(saved.maxMinutesPerCall),
    callsPerDay: String(saved.maxCallsPerDay),
    capUsd: String(saved.dailySpendCapUsd),
    numbers: [...saved.backgroundNumbers],
  };
}

const whole = (text: string): number | null => (/^\d{1,4}$/.test(text.trim()) ? Number(text.trim()) : null);

/** Dollars and cents, with or without a leading "$". */
const dollars = (text: string): number | null => {
  const clean = text.trim().replace(/^\$/, '');
  return /^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(clean) ? Number(clean) : null;
};

/** The settings to save, or what is wrong with each field. */
export function validatePhoneDraft(draft: PhoneDraft, limits: PhoneHubLimits): { settings: PhoneSettings | null; errors: PhoneErrors } {
  const errors: PhoneErrors = {};
  if (draft.countries.length === 0) errors.countries = 'Choose at least one country.';
  const minutes = whole(draft.minutes);
  if (minutes === null || minutes < 1 || minutes > limits.maxMinutesPerCall) errors.minutes = `Enter a whole number from 1 to ${limits.maxMinutesPerCall}.`;
  const calls = whole(draft.callsPerDay);
  if (calls === null || calls < 1 || calls > limits.maxCallsPerDay) errors.callsPerDay = `Enter a whole number from 1 to ${limits.maxCallsPerDay}.`;
  const cap = dollars(draft.capUsd);
  if (cap === null || cap < 0.01 || cap > limits.dailySpendCapUsd) errors.capUsd = `Enter an amount from $0.01 to ${formatUsd(limits.dailySpendCapUsd)}.`;
  if (minutes === null || calls === null || cap === null || Object.keys(errors).length > 0) return { settings: null, errors };
  return {
    errors,
    settings: {
      enabled: draft.enabled,
      allowedCountries: draft.countries,
      maxMinutesPerCall: minutes,
      maxCallsPerDay: calls,
      dailySpendCapUsd: Math.round(cap * 100) / 100,
      backgroundNumbers: draft.numbers,
    },
  };
}

/** A number typed into the background list: normalized, or the reason it cannot be added. */
export function checkNewNumber(input: string, listed: readonly string[], countries: readonly string[]): { number: string } | { error: string } {
  const number = normalizePhoneNumber(input);
  if (!number) return { error: 'That doesn’t look like a phone number. Use the international format with a +, like +1 555 555 0123.' };
  if (listed.includes(number)) return { error: 'That number is already on the list.' };
  if (listed.length >= LIMITS.phone.maxBackgroundNumbers) return { error: `You can list up to ${LIMITS.phone.maxBackgroundNumbers} numbers.` };
  if (!callingCodeOf(number, countries)) return { error: 'That number isn’t in a country you allowed above.' };
  return { number };
}

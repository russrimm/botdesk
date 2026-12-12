/**
 * Phone-call helpers shared by the hub, the agent and the web client (types live in `domain.ts`): the calling codes a
 * user can allow, strict E.164 handling, number masking and the cost estimate behind the approval card.
 */
import { LIMITS } from './limits';
import type { PhoneSettings } from './domain';

/** Calling codes (without "+") a user may allow, with the names the settings card shows. `1` also covers Canada. */
export const PHONE_COUNTRIES: readonly { code: string; name: string }[] = [
  { code: '1', name: 'United States and Canada' },
  { code: '44', name: 'United Kingdom' },
  { code: '353', name: 'Ireland' },
  { code: '61', name: 'Australia' },
  { code: '64', name: 'New Zealand' },
  { code: '49', name: 'Germany' },
  { code: '33', name: 'France' },
  { code: '34', name: 'Spain' },
  { code: '39', name: 'Italy' },
  { code: '31', name: 'Netherlands' },
  { code: '52', name: 'Mexico' },
  { code: '81', name: 'Japan' },
];

export const DEFAULT_PHONE_SETTINGS: PhoneSettings = {
  enabled: false,
  allowedCountries: ['1'],
  maxMinutesPerCall: LIMITS.phone.defaultMaxMinutes,
  maxCallsPerDay: LIMITS.phone.maxCallsPerDay,
  dailySpendCapUsd: LIMITS.phone.dailySpendCapUsd,
  backgroundNumbers: [],
};

/** A fresh copy of the defaults (settings objects are replaced as a whole, never mutated). */
export const defaultPhoneSettings = (): PhoneSettings => ({
  ...DEFAULT_PHONE_SETTINGS,
  allowedCountries: [...DEFAULT_PHONE_SETTINGS.allowedCountries],
  backgroundNumbers: [],
});

/**
 * Strict E.164: a leading "+" and 8 to 15 digits, the first one not 0. Spaces, dots, dashes and parentheses are dropped
 * (people and models format numbers); anything else (letters, extensions, "*", "#", pauses) makes the number invalid.
 * North American numbers (`+1`) must have exactly ten digits after the country code, in the NXX NXX XXXX shape.
 * Returns the normalized number, or null.
 */
export function normalizePhoneNumber(input: string): string | null {
  const stripped = input.trim().replace(/[\s.\-()]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(stripped)) return null;
  if (stripped.startsWith('+1') && !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(stripped)) return null;
  return stripped;
}

/** The longest allowed calling code that starts the number, or undefined. */
export function callingCodeOf(e164: string, codes: readonly string[] = PHONE_COUNTRIES.map((c) => c.code)): string | undefined {
  const digits = e164.replace(/^\+/, '');
  return [...codes].sort((a, b) => b.length - a.length).find((code) => digits.startsWith(code));
}

/** `+15555550123` -> `+1 ••• ••• 0123`: enough for the owner to recognize it, nothing else. Used in logs and audit entries. */
export function maskPhoneNumber(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  if (digits.length < 8) return '••••';
  const code = callingCodeOf(e164) ?? digits.slice(0, 1);
  return `+${code} ••• ••• ${digits.slice(-4)}`;
}

export interface PhoneRates {
  carrierPerMinute: number;
  modelPerMinute: number;
  answeringMachinePerCall: number;
}

/** Estimated cost in USD of `seconds` of a call (rounded up to a hundredth of a cent). Always an estimate. */
export function estimateCallCostUsd(seconds: number, rates: PhoneRates, options: { machineDetection?: boolean } = {}): number {
  const minutes = Math.max(0, seconds) / 60;
  const cost = minutes * (rates.carrierPerMinute + rates.modelPerMinute) + (options.machineDetection === false ? 0 : rates.answeringMachinePerCall);
  // toFixed first: binary floating point would otherwise turn 1.2075 into 1.2076.
  return Math.ceil(Number((cost * 10_000).toFixed(6))) / 10_000;
}

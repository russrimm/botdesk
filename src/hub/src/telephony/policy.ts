/**
 * The dial policy: everything that decides, before any money is spent, whether a call may be placed. Pure functions over
 * the number, the user's settings, the hub's ceilings and what the user has already used, so every rule is unit tested.
 * `service.ts` calls `evaluateDial` when a Bot asks for a call (so the owner is never asked about a call that would be
 * refused) and again when the call is placed.
 */
import {
  LIMITS,
  PHONE_COUNTRIES,
  callingCodeOf,
  estimateCallCostUsd,
  normalizePhoneNumber,
  type PhoneRates,
  type PhoneSettings,
} from '@botdesk/shared';
import type { VoiceConfig } from '../config';

export type PolicyReason =
  | 'invalid_number'
  | 'emergency'
  | 'blocked_number'
  | 'country_not_allowed'
  | 'calls_off'
  | 'concurrency_user'
  | 'concurrency_hub'
  | 'daily_calls'
  | 'daily_spend';

export type Denial = { ok: false; reason: PolicyReason; message: string };

export const deny = (reason: PolicyReason, message: string): Denial => ({ ok: false, reason, message });

/** Emergency numbers and short codes people dial by mistake. A Bot never calls these, in any country. */
const EMERGENCY_SHORT_CODES = new Set(['911', '112', '999', '000', '110', '119', '118', '933', '988', '100', '101', '102', '108', '15', '17', '18']);

/**
 * North American numbers outside the United States and Canada that share +1: the Caribbean (a classic source of toll
 * fraud and "one ring" scams) and Pacific territories. The "+1" entry of the allow-list means United States and Canada.
 */
const NON_US_CANADA_NANP = new Set([
  '242', '246', '264', '268', '284', '340', '345', '441', '473', '649', '658', '664', '670', '671', '684', '721', '758',
  '767', '784', '787', '809', '829', '849', '868', '869', '876', '939',
]);

/** Premium-rate and international-network prefixes. Not exhaustive: a safety net in addition to the country allow-list. */
const PREMIUM_PREFIXES: { re: RegExp; what: string }[] = [
  { re: /^\+449/, what: 'United Kingdom premium-rate (09)' },
  { re: /^\+49(?:900|137)/, what: 'German premium-rate' },
  { re: /^\+3389/, what: 'French premium-rate (089)' },
  { re: /^\+6119/, what: 'Australian premium-rate (19)' },
  { re: /^\+35315/, what: 'Irish premium-rate (15)' },
  { re: /^\+319[01]/, what: 'Dutch premium-rate (090)' },
  { re: /^\+34(?:80[367]|905)/, what: 'Spanish premium-rate' },
  { re: /^\+3989/, what: 'Italian premium-rate (89)' },
  { re: /^\+64900/, what: 'New Zealand premium-rate (0900)' },
  { re: /^\+81990/, what: 'Japanese premium-rate (0990)' },
  { re: /^\+52900/, what: 'Mexican premium-rate (900)' },
  { re: /^\+(?:870|871|872|873|874|878|881|882|883|888|979|991|999)/, what: 'satellite, international-network or premium-rate' },
];

export function isEmergencyOrShortCode(input: string): boolean {
  const digits = input.replace(/\D/g, '');
  if (digits.length === 0) return false;
  if (EMERGENCY_SHORT_CODES.has(digits)) return true;
  // N11 service codes (211, 311, 411, 511, 611, 711, 811 and 911) and any other short code are not phone numbers to dial.
  return digits.length <= 6 && !input.trim().startsWith('+');
}

/** Why a normalized E.164 number is blocked, or undefined. */
export function blockedReason(e164: string): string | undefined {
  if (e164.startsWith('+1')) {
    const area = e164.slice(2, 5);
    const exchange = e164.slice(5, 8);
    if (/^[2-9]11$/.test(area) || /^[2-9]11$/.test(exchange)) return 'emergency';
    if (area === '900' || exchange === '976' || area === '976') return 'Premium-rate numbers (900 and 976) are blocked.';
    if (NON_US_CANADA_NANP.has(area)) {
      return `Area code ${area} is not in the United States or Canada (the +1 entry of the allow-list covers only those two), so it is blocked.`;
    }
    return undefined;
  }
  const premium = PREMIUM_PREFIXES.find((p) => p.re.test(e164));
  return premium ? `${premium.what} numbers are blocked.` : undefined;
}

export interface DestinationOptions {
  /** Calling codes without "+" that may be dialed. */
  allowedCountries: readonly string[];
  /** The carrier number calls are placed from: a call to it would loop. */
  fromNumber?: string;
}

/** Strict E.164 check, then the deny list, then the country allow-list. */
export function checkDestination(input: string, options: DestinationOptions): { ok: true; number: string } | Denial {
  const raw = input.trim();
  if (isEmergencyOrShortCode(raw)) {
    return deny('emergency', "Emergency numbers (such as 911, 112 and 999) and short codes can't be called by a Bot.");
  }
  const number = normalizePhoneNumber(raw);
  if (!number) {
    return deny('invalid_number', 'That is not a valid phone number. Use the full international format with the country code, for example +15555550123.');
  }
  const blocked = blockedReason(number);
  if (blocked === 'emergency') {
    return deny('emergency', "Emergency numbers (such as 911, 112 and 999) and short codes can't be called by a Bot.");
  }
  if (blocked) return deny('blocked_number', blocked);
  const code = callingCodeOf(number, options.allowedCountries);
  if (!code) {
    const known = PHONE_COUNTRIES.find((c) => number.startsWith(`+${c.code}`));
    const allowed = options.allowedCountries.map((c) => `+${c}`).join(', ') || 'none';
    return deny(
      'country_not_allowed',
      `Calls to ${known ? `+${known.code} (${known.name})` : 'that country'} are not allowed. Allowed calling codes: ${allowed}. The owner can change this in Settings > Phone calls.`,
    );
  }
  if (options.fromNumber && number === options.fromNumber) {
    return deny('blocked_number', "A call can't be placed to the carrier number the calls come from.");
  }
  return { ok: true, number };
}

/** What a user has already used in the last 24 hours, and what is running now. */
export interface Usage {
  callsLast24h: number;
  /** Estimated spend of the calls in the last 24 hours (running calls count at their maximum). */
  spendLast24hUsd: number;
  activeForUser: number;
  activeInHub: number;
}

/** The effective limits for one user: their settings, never above what the hub allows. */
export interface EffectiveLimits {
  allowedCountries: string[];
  maxMinutes: number;
  maxCallsPerDay: number;
  dailySpendCapUsd: number;
}

export function effectiveLimits(settings: PhoneSettings, hub: VoiceConfig): EffectiveLimits {
  return {
    allowedCountries: settings.allowedCountries.filter((code) => hub.allowedCountries.includes(code)),
    maxMinutes: Math.max(1, Math.min(settings.maxMinutesPerCall, hub.limits.maxMinutesPerCall, LIMITS.phone.hardMaxMinutes)),
    maxCallsPerDay: Math.min(settings.maxCallsPerDay, hub.limits.maxCallsPerDay),
    dailySpendCapUsd: Math.min(settings.dailySpendCapUsd, hub.limits.dailySpendCapUsd),
  };
}

export interface DialInput {
  /** As given by the Bot: any common formatting. */
  number: string;
  settings: PhoneSettings;
  hub: VoiceConfig;
  usage: Usage;
  /** Minutes the Bot asked for (clamped to what is allowed). */
  requestedMinutes?: number;
  /** The carrier number calls are placed from (a call to it is refused). */
  fromNumber?: string;
}

export interface DialDecision {
  ok: true;
  number: string;
  maxMinutes: number;
  estimatedMaxCostUsd: number;
}

const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** Remaining estimated budget (USD) for one more call, never below zero. */
export function remainingBudgetUsd(limits: EffectiveLimits, usage: Usage): number {
  return Math.max(0, limits.dailySpendCapUsd - usage.spendLast24hUsd);
}

/** The longest call (whole minutes) the remaining budget pays for at the configured rates; 0 when not even one minute fits. */
export function affordableMinutes(remainingUsd: number, rates: PhoneRates): number {
  const perMinute = rates.carrierPerMinute + rates.modelPerMinute;
  if (perMinute <= 0) return LIMITS.phone.hardMaxMinutes;
  return Math.max(0, Math.floor((remainingUsd - rates.answeringMachinePerCall) / perMinute));
}

/** Decide whether a call may be placed, and for how long and at what estimated maximum cost. */
export function evaluateDial(input: DialInput): DialDecision | Denial {
  const { settings, hub, usage } = input;
  if (!hub.enabled || !settings.enabled) {
    return deny(
      'calls_off',
      hub.enabled ? "Phone calls are turned off in the user's settings (Settings > Phone calls)." : 'Phone calls are turned off on this hub.',
    );
  }
  const limits = effectiveLimits(settings, hub);
  const destination = checkDestination(input.number, {
    allowedCountries: limits.allowedCountries,
    ...(input.fromNumber ? { fromNumber: input.fromNumber } : {}),
  });
  if (!destination.ok) return destination;

  if (usage.activeForUser >= LIMITS.phone.maxConcurrentPerUser) {
    return deny('concurrency_user', 'A call is already in progress for this user. Wait until it ends.');
  }
  if (usage.activeInHub >= hub.limits.maxConcurrentPerHub) {
    return deny('concurrency_hub', 'The hub is already handling the most calls it allows at once. Try again in a few minutes.');
  }
  if (usage.callsLast24h >= limits.maxCallsPerDay) {
    return deny('daily_calls', `The limit of ${limits.maxCallsPerDay} calls per day was reached. It resets as older calls pass 24 hours.`);
  }
  const remaining = remainingBudgetUsd(limits, usage);
  const affordable = affordableMinutes(remaining, hub.rates);
  if (affordable < 1) {
    return deny(
      'daily_spend',
      `The estimated spend limit of ${money(limits.dailySpendCapUsd)} per day would be exceeded (about ${money(usage.spendLast24hUsd)} used in the last 24 hours).`,
    );
  }
  const requested = input.requestedMinutes ?? limits.maxMinutes;
  const maxMinutes = Math.max(1, Math.min(requested, limits.maxMinutes, affordable));
  return {
    ok: true,
    number: destination.number,
    maxMinutes,
    estimatedMaxCostUsd: estimateCallCostUsd(maxMinutes * 60, hub.rates),
  };
}

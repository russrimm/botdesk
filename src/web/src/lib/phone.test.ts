import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { formatDuration, formatUsd, isCallLive, phoneError, plainWords } from './phone';

describe('phone helpers', () => {
  it('formats an estimate in dollars, and never lets a real amount read as free', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(Number.NaN)).toBe('$0.00');
    expect(formatUsd(0.0075)).toBe('$0.01');
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(1.2000000000000002)).toBe('$1.20');
    expect(formatUsd(1234.5)).toBe('$1,234.50');
  });

  it('formats a duration as minutes and seconds, with hours only when needed', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(59.9)).toBe('0:59');
    expect(formatDuration(83)).toBe('1:23');
    expect(formatDuration(600)).toBe('10:00');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatDuration(-4)).toBe('0:00');
  });

  it('tells a call that can still change from one that is over', () => {
    for (const state of ['queued', 'dialing', 'ringing', 'connected', 'on_hold'] as const) expect(isCallLive({ state })).toBe(true);
    for (const state of ['ended', 'failed'] as const) expect(isCallLive({ state })).toBe(false);
  });

  it('turns an unknown enum value into words', () => {
    expect(plainWords('some_new_reason')).toBe('some new reason');
  });

  it('keeps the hub’s own words when it says "not now", and the app’s usual wording for other failures', () => {
    expect(phoneError(new ApiError(409, 'conflict', 'This call has already ended.'))).toBe('This call has already ended.');
    expect(phoneError(new ApiError(403, 'forbidden', 'Nope.'))).toBe('You don’t have access to that.');
    expect(phoneError(new ApiError(0, 'network', 'x'))).toMatch(/^Can’t reach BotDesk/);
  });
});

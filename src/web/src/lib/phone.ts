import type { PhoneCall, PhoneCallEndReason, PhoneCallOutcome, PhoneCallState, PhoneTranscriptEntry } from '@botdesk/shared';
import { ApiError, friendlyError } from '../api/client';

export const CALL_STATE_LABEL: Record<PhoneCallState, string> = {
  queued: 'Queued',
  dialing: 'Dialing',
  ringing: 'Ringing',
  connected: 'Connected',
  on_hold: 'On hold',
  ended: 'Ended',
  failed: 'Failed',
};

/** The call can still change (and cost money): from queued to hang-up. */
export const isCallLive = (call: Pick<PhoneCall, 'state'>): boolean => call.state !== 'ended' && call.state !== 'failed';

/** Why a call ended, as a fragment that reads on its own ("The other party hung up"). */
export const END_REASON_LABEL: Record<PhoneCallEndReason, string> = {
  completed: 'The assistant finished and said goodbye',
  other_party_hung_up: 'The other party hung up',
  owner_hung_up: 'You hung up',
  owner_turned_off: 'You turned phone calls off',
  no_answer: 'Nobody answered',
  busy: 'The line was busy',
  voicemail: 'It went to voicemail',
  time_limit: 'It reached the longest call time',
  hold_limit: 'It was on hold too long',
  silence_limit: 'The line was silent too long',
  spend_cap: 'It reached the daily spend cap',
  carrier_error: 'The phone carrier had a problem',
  model_error: 'The voice assistant had a problem',
  connection_lost: 'The connection was lost',
  hub_shutdown: 'BotDesk restarted during the call',
};

export const OUTCOME_LABEL: Record<PhoneCallOutcome, string> = {
  achieved: 'Goal reached',
  partly_achieved: 'Partly done',
  not_achieved: 'Not done',
  unknown: 'Outcome unknown',
};

export const SPEAKER_LABEL: Record<PhoneTranscriptEntry['speaker'], string> = {
  assistant: 'Assistant',
  other: 'Other party',
  owner: 'You',
  system: 'System',
};

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** Dollars for an estimate. A positive amount below one cent never reads as free. */
export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return USD.format(0);
  return value < 0.005 ? '<$0.01' : USD.format(value);
}

/** `83` -> "1:23", `3725` -> "1:02:05". */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** Unknown enum values from a newer hub still read as words: "some_reason" -> "some reason". */
export const plainWords = (value: string): string => value.replace(/_/g, ' ');

/** The hub words its "not now" answers for the owner ("This call has already ended."); other failures keep the app's usual wording. */
export const phoneError = (cause: unknown): string => (cause instanceof ApiError && cause.code === 'conflict' ? cause.message : friendlyError(cause));

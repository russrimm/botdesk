import type { AuditEvent } from '@botdesk/shared';
import type { IconName } from '../ui/Icon';
import { END_REASON_LABEL, OUTCOME_LABEL, formatDuration, formatUsd, plainWords } from './phone';
import { pluralize } from './time';

export interface AuditLabel {
  label: string;
  tone: 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'human';
  icon: IconName;
  /** The metadata the event carries, as one readable line. */
  summary: string;
}

/** Why the hub refused a call before dialing. */
const REFUSAL_REASON: Record<string, string> = {
  invalid_number: 'The number wasn’t valid',
  emergency: 'It was an emergency or short number',
  blocked_number: 'The number is blocked',
  country_not_allowed: 'The country isn’t allowed',
  calls_off: 'Phone calls were turned off',
  concurrency_user: 'A call was already going',
  concurrency_hub: 'The hub was at its call limit',
  daily_calls: 'You reached your calls per day',
  daily_spend: 'You reached your daily spend cap',
  carrier_refused: 'The phone carrier refused the call',
};

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** A known value gets its readable label; a value from a newer hub still reads as words. */
function words(table: Record<string, string>, value: unknown): string | undefined {
  const raw = str(value);
  return raw === undefined ? undefined : Object.hasOwn(table, raw) ? table[raw] : plainWords(raw);
}

const line = (...parts: (string | undefined | false)[]): string => parts.filter(Boolean).join(' · ');

/** Readable labels for the phone call events. Every other kind (and anything this does not recognize) renders as before. */
export function describeAuditEvent(event: Pick<AuditEvent, 'kind' | 'detail'>): AuditLabel | undefined {
  const d = event.detail;
  const to = str(d['to']);
  const maxMinutes = num(d['maxMinutes']);
  const maxCost = num(d['estimatedMaxCostUsd']);
  const cost = num(d['estimatedCostUsd']);
  const seconds = num(d['durationSeconds']);
  const reason = words(END_REASON_LABEL, d['endReason']);
  switch (event.kind) {
    case 'phone.call.refused':
      return { label: 'Call refused', tone: 'warn', icon: 'phone-off', summary: line(words(REFUSAL_REASON, d['reason'])) };
    case 'phone.call.placed':
      return {
        label: 'Call placed',
        tone: 'accent',
        icon: 'phone',
        summary: line(
          to && `To ${to}`,
          maxMinutes !== undefined && `Up to ${pluralize(maxMinutes, 'minute')}`,
          maxCost !== undefined && `Estimated maximum cost ${formatUsd(maxCost)}`,
          d['background'] === true && 'Background work',
          d['demo'] === true && 'Demo call',
        ),
      };
    case 'phone.call.answered':
      return { label: 'Call answered', tone: 'ok', icon: 'phone', summary: 'The other party picked up' };
    case 'phone.call.question':
      return { label: 'Question during a call', tone: 'human', icon: 'hand', summary: 'The voice assistant asked you a question' };
    case 'phone.call.answer':
      return { label: 'Question answered', tone: 'ok', icon: 'check', summary: 'You answered the voice assistant’s question' };
    case 'phone.call.hangup': {
      const by = str(d['by']);
      return { label: 'Call hung up', tone: 'neutral', icon: 'phone-off', summary: line(by && `By ${by === 'owner' ? 'you' : plainWords(by)}`) };
    }
    case 'phone.call.ended':
      return {
        label: 'Call ended',
        tone: 'neutral',
        icon: 'phone-off',
        summary: line(
          to && `To ${to}`,
          seconds !== undefined && `Lasted ${formatDuration(seconds)}`,
          words(OUTCOME_LABEL, d['outcome']),
          reason,
          cost !== undefined && `Estimated cost ${formatUsd(cost)}`,
        ),
      };
    case 'phone.call.failed':
      return { label: 'Call failed', tone: 'danger', icon: 'alert', summary: line(reason) };
    default:
      return undefined;
  }
}

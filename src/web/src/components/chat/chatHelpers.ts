import type { Message } from '@botdesk/shared';

const COMPUTER_STARTERS = ['Find the best price for a standing desk', 'Summarize what’s new on example.com', 'Draft a short thank-you note to my team'];
const FAST_STARTERS = ['Explain how a heat pump works in simple terms', 'Give me three ideas for a team offsite', 'Draft a short thank-you note to my team'];

/** Ideas that fit the chosen mode: Fast chat has no computer, so none of its starters needs one. */
export function startersFor(mode: 'fast' | 'agent'): string[] {
  return mode === 'fast' ? FAST_STARTERS : COMPUTER_STARTERS;
}

/** Whether a message gets a "Read aloud" button: a Bot's plain text reply, not a card that asks for a decision or a secret. */
export function isSpeakableReply(message: Pick<Message, 'authorKind' | 'parts'> & { origin?: Message['origin'] }): boolean {
  if (message.authorKind !== 'bot' || message.origin === 'system') return false;
  if (message.parts.some((part) => part.type === 'approval' || part.type === 'secure_form' || part.type === 'takeover')) return false;
  return message.parts.some((part) => part.type === 'text' && part.text.trim().length > 0);
}

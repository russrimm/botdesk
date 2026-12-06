import type { Id, Message } from '@botdesk/shared';
import type { ConversationTurn } from '@botdesk/agent';
import { truncate } from '../../util/docs';

const MAX_TURN_CHARS = 6000;

/** The plain text of a message: its text parts, plus a short note for attachments. Cards and tool steps are not text. */
export function messageText(message: Message): string {
  const pieces: string[] = [];
  const attached: string[] = [];
  for (const part of message.parts) {
    if (part.type === 'text') pieces.push(part.text);
    else if (part.type === 'attachment') attached.push(part.name);
    else if (part.type === 'voice_memo' && part.transcript) pieces.push(part.transcript);
  }
  if (attached.length > 0) pieces.push(`(attached: ${attached.join(', ')})`);
  return pieces.join('\n').trim();
}

/**
 * Earlier messages of a conversation as the bot's history, oldest first. The human's own messages are `user`, this bot's
 * are `bot`; everything else (other bots, platform notices) is `other` with its source, which the runtime wraps as
 * untrusted data. Messages with no text (pure cards) are skipped.
 */
export function messagesToTurns(
  messages: Message[],
  context: { botId: Id; userId: Id; botNames: ReadonlyMap<Id, string> },
): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const message of messages) {
    const text = messageText(message);
    if (!text) continue;
    if (message.authorKind === 'user' && message.authorId === context.userId) {
      turns.push({ author: 'user', text: truncate(text, MAX_TURN_CHARS) });
    } else if (message.authorKind === 'bot' && message.authorId === context.botId) {
      turns.push({ author: 'bot', text: truncate(text, MAX_TURN_CHARS) });
    } else if (message.authorKind === 'bot') {
      turns.push({
        author: 'other',
        source: `bot:${context.botNames.get(message.authorId) ?? 'unknown'}`,
        text: truncate(text, MAX_TURN_CHARS),
      });
    }
    // System notices ("the run failed") are for the human, not context for the bot.
  }
  return turns;
}

import { useState, type ReactNode } from 'react';
import type { Message } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { cx } from '../../lib/cx';
import { formatClock } from '../../lib/time';
import { useActions, useSelector } from '../../store/context';
import type { PendingSend } from '../../store/state';
import { Button, Chip, IconButton } from '../../ui/controls';
import { useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';
import { Menu } from '../../ui/overlay';
import { PartView } from './parts';

export const REACTIONS: { emoji: string; label: string }[] = [
  { emoji: '👍', label: 'Thumbs up' },
  { emoji: '❤️', label: 'Heart' },
  { emoji: '😂', label: 'Laugh' },
  { emoji: '🎉', label: 'Celebrate' },
  { emoji: '👀', label: 'Looking' },
  { emoji: '🙏', label: 'Thanks' },
];

export interface MessageAuthor {
  name: string;
  avatar: ReactNode;
}

interface MessageViewProps {
  message: Message;
  author: MessageAuthor;
  /** First message of a run by the same author: show avatar, name and time. */
  showHeader: boolean;
  pending?: PendingSend;
  replyTo?: { id: string; name: string; snippet: string };
  onReply: (message: Message) => void;
  speech?: ReactNode;
  onRetry?: (messageId: string) => Promise<void>;
}

const ORIGIN_LABEL: Partial<Record<Message['origin'], string>> = {
  routine: 'Routine',
  email: 'From email',
  webhook: 'Webhook',
};

function snippetOf(message: Message): string {
  const text = message.parts.find((p) => p.type === 'text');
  if (text?.type === 'text') return text.text.replace(/\s+/g, ' ').slice(0, 90);
  return message.parts[0] ? `[${message.parts[0].type.replace('_', ' ')}]` : '';
}

export function replySnippet(message: Message): string {
  return snippetOf(message);
}

export function MessageView({ message, author, showHeader, pending, replyTo, onReply, speech, onRetry }: MessageViewProps) {
  const actions = useActions();
  const toast = useToast();
  const me = useSelector((s) => s.me?.user.id);
  const own = message.authorKind === 'user';
  const system = message.authorKind === 'system';
  const [actionsOpen, setActionsOpen] = useState(false);
  const origin = ORIGIN_LABEL[message.origin];

  const grouped = new Map<string, { count: number; mine: boolean }>();
  for (const reaction of message.reactions) {
    const entry = grouped.get(reaction.emoji) ?? { count: 0, mine: false };
    grouped.set(reaction.emoji, { count: entry.count + 1, mine: entry.mine || reaction.by === me });
  }

  const react = (emoji: string): void => {
    actions.react(message.id, emoji).catch((error: unknown) => toast.show(friendlyError(error), { tone: 'error' }));
  };

  if (system) {
    return (
      <div className="msg msg--system" id={`msg-${message.id}`}>
        <Icon name="info" size={14} />
        <span>
          {message.parts.map((p, i) => (p.type === 'text' ? <span key={i}>{p.text}</span> : null))}
        </span>
      </div>
    );
  }

  return (
    <article
      className={cx('msg', own ? 'msg--own' : 'msg--bot', !showHeader && 'msg--follow', pending && `is-${pending.state}`)}
      id={`msg-${message.id}`}
      aria-label={`${own ? 'You' : author.name}, ${formatClock(message.createdAt)}`}
      data-actions={actionsOpen ? 'open' : undefined}
      onClick={(event) => {
        // Touch devices have no hover: a tap on the message body toggles its actions.
        if (!(event.target as HTMLElement).closest('button, a, input, textarea, select, audio, summary, details, label')) setActionsOpen((open) => !open);
      }}
    >
      {!own ? <div className="msg__avatar">{showHeader ? author.avatar : null}</div> : null}
      <div className="msg__main">
        {showHeader ? (
          <header className="msg__head">
            <span className="msg__name">{own ? 'You' : author.name}</span>
            <time className="msg__time" dateTime={message.createdAt}>
              {formatClock(message.createdAt)}
            </time>
            {origin ? <Chip tone="outline">{origin}</Chip> : null}
          </header>
        ) : null}
        {replyTo ? (
          <button
            type="button"
            className="msg__quote"
            onClick={() => document.getElementById(`msg-${replyTo.id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })}
          >
            <Icon name="reply" size={13} />
            <strong>{replyTo.name}</strong>
            <span className="truncate">{replyTo.snippet}</span>
          </button>
        ) : null}
        <div className={cx('msg__parts', own && 'msg__bubble')}>
          {message.parts.map((part, i) => (
            <PartView key={i} part={part} message={message} own={own} />
          ))}
        </div>
        {speech}
        {pending?.state === 'sending' ? <p className="msg__state">Sending…</p> : null}
        {pending?.state === 'failed' ? (
          <p className="msg__state msg__state--failed" role="alert">
            Couldn’t send. {pending.error}{' '}
            <Button size="sm" variant="ghost" onClick={() => void (onRetry ?? actions.retrySend)(message.id)}>
              Retry
            </Button>
            <Button size="sm" variant="ghost" onClick={() => actions.discardFailed(message.id)}>
              Discard
            </Button>
          </p>
        ) : null}
        {grouped.size > 0 ? (
          <ul className="reactions" aria-label="Reactions">
            {Array.from(grouped.entries()).map(([emoji, info]) => (
              <li key={emoji}>
                <button
                  type="button"
                  className={cx('reaction', info.mine && 'is-mine')}
                  aria-pressed={info.mine}
                  aria-label={`${emoji} ${info.count} ${info.count === 1 ? 'reaction' : 'reactions'}${info.mine ? ', including yours' : ''}`}
                  onClick={() => react(emoji)}
                >
                  <span aria-hidden="true">{emoji}</span>
                  {info.count}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {!pending ? (
        <div className="msg__actions">
          <Menu
            label="Add reaction"
            icon="smile"
            items={REACTIONS.map((r) => ({ label: `${r.emoji}  ${r.label}`, onSelect: () => react(r.emoji) }))}
          />
          <IconButton icon="reply" label="Reply" size="sm" onClick={() => onReply(message)} />
        </div>
      ) : null}
    </article>
  );
}

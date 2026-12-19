import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { cx, gap } from '../../lib/cx';
import { mentionOptions, type MentionOption } from '../../lib/handle';
import { formatDayLabel, sameDay } from '../../lib/time';
import { useLayout } from '../../lib/useLayout';
import { useOpenComputer } from '../../lib/useOpenComputer';
import { Link, navigate } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { botKey, groupKey, type ConvKey } from '../../store/state';
import { sortBots } from '../../store/selectors';
import { BotAvatar, GroupAvatar, STATUS_LABEL, UserAvatar } from '../../ui/Avatar';
import { Button, IconButton } from '../../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';
import { Menu } from '../../ui/overlay';
import { Composer } from './Composer';
import { MessageView, replySnippet, type MessageAuthor } from './MessageView';
import { ChatControls, NativeChatControls, ChatExperienceProvider, ReadReplyButton, useChatExperience } from './ChatExperience';

type Target = { kind: 'bot'; id: string } | { kind: 'group'; id: string };

interface Row {
  message: Message;
  day?: string;
  showHeader: boolean;
}

const FIVE_MINUTES = 5 * 60_000;

/** Insert day dividers and decide which messages start a new run (avatar + name + time). */
export function buildRows(messages: Message[], now: number = Date.now()): Row[] {
  const rows: Row[] = [];
  let previous: Message | undefined;
  for (const message of messages) {
    const newDay = !previous || !sameDay(previous.createdAt, message.createdAt);
    const sameRun =
      previous !== undefined &&
      !newDay &&
      previous.authorKind === message.authorKind &&
      previous.authorId === message.authorId &&
      previous.authorKind !== 'system' &&
      Date.parse(message.createdAt) - Date.parse(previous.createdAt) < FIVE_MINUTES;
    rows.push({ message, day: newDay ? formatDayLabel(message.createdAt, now) : undefined, showHeader: !sameRun });
    previous = message;
  }
  return rows;
}

const STARTERS = ['Find the best price for a standing desk', 'Summarize what’s new on example.com', 'Draft a short thank-you note to my team'];
// Fast chat has no computer, so its ideas stay on questions and writing.
const FAST_STARTERS = ['Explain how a heat pump works in two sentences', 'Give me three ideas for a team offsite', 'Draft a short thank-you note to my team'];

export function ConversationView({ kind, id }: Target) {
  return (
    <ChatExperienceProvider key={`${kind}:${id}`} convKey={kind === 'bot' ? botKey(id) : groupKey(id)} enabled={kind === 'bot'} botId={kind === 'bot' ? id : undefined}>
      <ConversationContent kind={kind} id={id} />
    </ChatExperienceProvider>
  );
}

function ConversationContent({ kind, id }: Target) {
  const key: ConvKey = kind === 'bot' ? botKey(id) : groupKey(id);
  const actions = useActions();
  const toast = useToast();
  const layout = useLayout();
  const openComputer = useOpenComputer();
  const chat = useChatExperience();

  const bot = useSelector((s) => (kind === 'bot' ? s.bots[id] : undefined));
  const group = useSelector((s) => (kind === 'group' ? s.groups[id] : undefined));
  const bots = useSelector((s) => s.bots);
  const groups = useSelector((s) => s.groups);
  const conv = useSelector((s) => s.conversations[key]);
  const messagesById = useSelector((s) => s.messages);
  const pending = useSelector((s) => s.pending);
  const screens = useSelector((s) => s.screens);
  const panelOpen = useSelector((s) => s.ui.panelOpen);
  const replyToId = useSelector((s) => s.ui.replyTo[key] ?? null);
  const status = useSelector((s) => s.session);

  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const anchor = useRef<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  const messages = useMemo(
    () => (conv?.ids ?? []).map((messageId) => messagesById[messageId]).filter((m): m is Message => m !== undefined),
    [conv?.ids, messagesById],
  );
  const rows = useMemo(() => buildRows(messages), [messages]);

  // Load on first visit, track "viewing" for unread counts, and remember the last conversation (mobile Chat tab).
  useEffect(() => {
    if (status === 'ready' && (!conv || conv.status === 'idle')) void actions.loadConversation(key);
  }, [key, status, conv, actions]);

  useEffect(() => {
    const update = (): void => actions.setViewing(document.visibilityState === 'visible' ? key : null);
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      actions.setViewing(null);
    };
  }, [key, actions]);

  useEffect(() => {
    actions.setUi({ lastConversation: kind === 'bot' ? `/bots/${encodeURIComponent(id)}` : `/groups/${encodeURIComponent(id)}` });
  }, [kind, id, actions]);

  // Keep the newest message in view unless the reader scrolled up; keep position when older pages arrive.
  const lastStamp = messages[messages.length - 1]?.updatedAt;
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (anchor.current !== null) {
      el.scrollTop += el.scrollHeight - anchor.current;
      anchor.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, lastStamp, conv?.status]);

  // Images, cards and drafts change height after they render: stay pinned to the bottom while the reader is there.
  useEffect(() => {
    const el = listRef.current;
    const inner = el?.firstElementChild;
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  const onScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    stick.current = near;
    setAtBottom((previous) => (previous === near ? previous : near));
  };

  const jump = (): void => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const loadOlder = (): void => {
    anchor.current = listRef.current?.scrollHeight ?? null;
    void actions.loadConversation(key, { older: true });
  };

  const authorOf = (message: Message): MessageAuthor => {
    if (message.authorKind === 'user') return { name: 'You', avatar: <UserAvatar name="You" size={36} /> };
    const author = bots[message.authorId];
    if (author) return { name: author.name, avatar: <BotAvatar bot={author} size={36} /> };
    return { name: 'BotDesk', avatar: <GroupAvatar group={{ name: 'BotDesk' }} size={36} /> };
  };

  const replyTarget = replyToId ? messagesById[replyToId] : undefined;
  const replyInfo = replyTarget ? { id: replyTarget.id, name: authorOf(replyTarget).name, snippet: replySnippet(replyTarget) } : null;

  const options: MentionOption[] = useMemo(() => {
    const visible = sortBots(bots).filter((b) => !b.hidden);
    if (kind === 'group' && group) return mentionOptions(visible.filter((b) => group.botIds.includes(b.id)), [], true);
    return mentionOptions(visible.filter((b) => b.id !== id), Object.values(groups), false);
  }, [bots, groups, kind, group, id]);

  const title = bot?.name ?? group?.name ?? 'Conversation';
  const screen = bot ? Object.values(screens).find((s) => s.botId === bot.id) : undefined;
  const missing = status === 'ready' && !bot && !group;

  if (missing) {
    return (
      <div className="conv conv--empty">
        <EmptyState icon="search" title="That conversation isn’t here" action={<Button onClick={() => navigate('/')}>Back to your Bots</Button>}>
          It may have been deleted, or it belongs to another account.
        </EmptyState>
      </div>
    );
  }

  const live = bot && (bot.status === 'thinking' || bot.status === 'working');

  return (
    <div className="conv">
      <header className="conv__head">
        {layout === 'mobile' ? (
          <Link to="/" className="btn btn--icon btn--ghost" aria-label="Back to Bots">
            <Icon name="chevron-left" size={20} />
          </Link>
        ) : null}
        {bot ? <BotAvatar bot={bot} status size={42} /> : group ? <GroupAvatar group={group} size={42} /> : null}
        <div className="conv__titles">
          <h1 className="conv__title truncate">{title}</h1>
          <p className="conv__sub truncate">
            {bot ? (
              <>
                {bot.status !== 'idle' ? (
                  <span className={cx('statustext', `statustext--${bot.status}`)}>{STATUS_LABEL[bot.status]}</span>
                ) : (
                  (bot.label ?? bot.job ?? 'Ready')
                )}
              </>
            ) : group ? (
              `${group.botIds.length} ${group.botIds.length === 1 ? 'Bot' : 'Bots'} · @mention to ask one`
            ) : (
              ''
            )}
          </p>
        </div>
        <div className="conv__actions">
          {bot ? (
            <IconButton icon="monitor" label={`Open ${bot.name}’s computer`} onClick={() => openComputer(screen?.id ?? null)} />
          ) : null}
          {bot ? (
            <Menu
              label={`More for ${bot.name}`}
              items={[
                { label: 'Bot settings', icon: 'gear', onSelect: () => actions.setUi({ botSettingsId: bot.id }) },
                { label: 'What it remembers', icon: 'book', onSelect: () => navigate(`/memory/${encodeURIComponent(bot.id)}`) },
                { label: 'Teach a task', icon: 'record', onSelect: () => navigate(`/teach/${encodeURIComponent(bot.id)}`) },
              ]}
            />
          ) : group ? (
            <IconButton icon="users" label="Manage groups" onClick={() => navigate('/groups')} />
          ) : null}
          {layout !== 'mobile' ? (
            <IconButton
              icon="panel-right"
              label={panelOpen ? 'Hide computer panel' : 'Show computer panel'}
              aria-pressed={panelOpen}
              onClick={() => actions.setUi({ panelOpen: !panelOpen })}
            />
          ) : null}
        </div>
      </header>

      <div className="conv__scroll" ref={listRef} onScroll={onScroll} role="log" aria-label={`Conversation with ${title}`} aria-live="off" tabIndex={0}>
        <div className="conv__inner">
          {conv?.nextCursor ? (
            <div className="conv__older">
              <Button size="sm" busy={conv.loadingMore} onClick={loadOlder}>
                Load earlier messages
              </Button>
            </div>
          ) : null}

          {!conv || conv.status === 'loading' || conv.status === 'idle' ? <SkeletonRows count={4} label="Loading messages" /> : null}
          {conv?.status === 'error' && messages.length === 0 ? <ErrorState message={conv.error ?? 'Messages could not be loaded.'} onRetry={() => void actions.loadConversation(key)} /> : null}

          {conv?.status === 'ready' && messages.length === 0 ? (
            <div className="intro">
              {bot ? <BotAvatar bot={bot} size={72} /> : null}
              <h2 className="intro__title">{bot ? `Say hello to ${bot.name}` : 'Start the conversation'}</h2>
              <p className="muted">
                {bot?.job ?? (group ? 'Mention a Bot with @ to ask it, or @everyone to ask them all.' : 'Ask for something and it will get to work.')}
              </p>
              <ul className="intro__starters" aria-label="Ideas to start with">
                {(chat.mode === 'fast' ? FAST_STARTERS : STARTERS).map((text) => (
                  <li key={text}>
                    <button type="button" className="starter" onClick={() => actions.setComposerText(key, text)}>
                      {text}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {rows.map(({ message, day, showHeader }) => (
            <div key={message.id} className="conv__row">
              {day ? (
                <div className="daybreak" role="separator" aria-label={day}>
                  <span>{day}</span>
                </div>
              ) : null}
              <MessageView
                message={message}
                author={authorOf(message)}
                showHeader={showHeader || Boolean(day)}
                pending={pending[message.id]}
                replyTo={
                  message.replyToId && messagesById[message.replyToId]
                    ? {
                        id: message.replyToId,
                        name: authorOf(messagesById[message.replyToId] as Message).name,
                        snippet: replySnippet(messagesById[message.replyToId] as Message),
                      }
                    : undefined
                }
                onReply={(m) => actions.setReplyTo(key, m.id)}
                onRetry={chat.retry}
                speech={kind === 'bot' && message.authorKind === 'bot' && message.origin !== 'system' && message.parts.some((part) => part.type === 'text' && part.text.trim())
                  ? <ReadReplyButton messageId={message.id} /> : undefined}
              />
            </div>
          ))}
        </div>
      </div>

      {!atBottom ? (
        <button type="button" className="conv__jump" onClick={jump}>
          <Icon name="chevron-down" size={15} />
          Latest
        </button>
      ) : null}

      <div className="conv__foot">
        {live && bot ? (
          <div className="working" role="status">
            <span className="dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span>{bot.name} is {bot.status === 'thinking' ? 'thinking' : 'working'}…</span>
            <Button
              size="sm"
              variant="danger"
              icon="stop"
              onClick={() => {
                chat.playback.stop();
                void actions.stopBot(bot.id).catch((error: unknown) => toast.show(friendlyError(error), { tone: 'error' }));
              }}
            >
              Stop now
            </Button>
          </div>
        ) : null}
        {bot?.status === 'waiting' ? (
          <div className="working working--waiting" role="status" style={gap(10)}>
            <Icon name="hand" size={16} />
            <span>{bot.name} is waiting for you.</span>
            <Button size="sm" onClick={() => (layout === 'mobile' ? navigate('/inbox') : actions.setUi({ panelTab: 'inbox', panelOpen: true }))}>
              Review
            </Button>
          </div>
        ) : null}
        {kind === 'bot' ? <ChatControls /> : null}
        {kind === 'bot' ? <NativeChatControls /> : null}
        <Composer
          key={key}
          convKey={key}
          placeholder={bot ? `Message ${bot.name}` : group ? `Message ${group.name}` : 'Message'}
          mentionOptions={options}
          replyTo={replyInfo}
          attachmentsAllowed={chat.mode !== 'fast'}
          playback={chat.playback}
          nativeVoiceActive={chat.nativeActive}
          onSendAndWait={kind === 'bot' && chat.mode === 'fast' ? chat.sendAndWait : undefined}
          onCancelReply={() => actions.setReplyTo(key, null)}
          onSend={(request) => {
            stick.current = true;
            return chat.send(request);
          }}
        />
      </div>
    </div>
  );
}

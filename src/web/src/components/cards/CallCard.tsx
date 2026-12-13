import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { LIMITS, type Id, type PhoneCall, type PhoneCallOutcome, type PhoneCallQuestion, type PhoneCallState, type PhoneTranscriptEntry } from '@botdesk/shared';
import { cx } from '../../lib/cx';
import { CALL_STATE_LABEL, END_REASON_LABEL, OUTCOME_LABEL, SPEAKER_LABEL, formatDuration, formatUsd, isCallLive, phoneError, plainWords } from '../../lib/phone';
import { formatCountdown } from '../../lib/time';
import { useNow } from '../../lib/useNow';
import { useActions, useSelector } from '../../store/context';
import type { AppState } from '../../store/state';
import { Button, Chip, Field, TextArea, type ChipTone } from '../../ui/controls';
import { Icon, type IconName } from '../../ui/Icon';
import { CardShell, CardSkeleton, type CardTone } from './CardShell';

const NO_LINES: PhoneTranscriptEntry[] = [];

/** The voice model clips an answer at this length. */
const MAX_ANSWER_CHARS = 500;

const STATE_CHIP: Record<PhoneCallState, { tone: ChipTone; icon?: IconName; pulse?: boolean }> = {
  queued: { tone: 'neutral', icon: 'clock' },
  dialing: { tone: 'accent', pulse: true },
  ringing: { tone: 'accent', pulse: true },
  connected: { tone: 'ok', pulse: true },
  on_hold: { tone: 'warn', icon: 'pause' },
  ended: { tone: 'neutral', icon: 'phone-off' },
  failed: { tone: 'danger', icon: 'alert' },
};

const OUTCOME_CHIP: Record<PhoneCallOutcome, { tone: ChipTone; icon?: IconName }> = {
  achieved: { tone: 'ok', icon: 'check' },
  partly_achieved: { tone: 'warn' },
  not_achieved: { tone: 'neutral' },
  unknown: { tone: 'neutral' },
};

/** The newest message of this conversation that shows the call. Only that card stays interactive. */
function newestCardFor(state: AppState, callId: Id, messageId: Id | undefined): Id | undefined {
  const conversationId = messageId ? state.messages[messageId]?.conversationId : undefined;
  const key = conversationId ? state.convByConversationId[conversationId] : undefined;
  const ids = key ? state.conversations[key]?.ids : undefined;
  if (!ids) return undefined;
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const id = ids[i];
    if (id !== undefined && state.messages[id]?.parts.some((part) => part.type === 'call' && part.callId === callId)) return id;
  }
  return undefined;
}

function StateChip({ call }: { call: PhoneCall }) {
  const chip = STATE_CHIP[call.state];
  return (
    <span role="status">
      <Chip tone={chip.tone} icon={chip.icon}>
        {chip.pulse ? <span className="dot-live" aria-hidden="true" /> : null}
        {CALL_STATE_LABEL[call.state]}
      </Chip>
    </span>
  );
}

/** The number, with a Demo badge right next to it when the call is scripted. */
function CallTitle({ call }: { call: PhoneCall }) {
  return (
    <>
      <span className="callcard__number">{call.to}</span>
      {call.demo ? (
        <Chip tone="info" className="callcard__demo">
          Demo
        </Chip>
      ) : null}
    </>
  );
}

const labelOf = (call: PhoneCall): string => `${call.demo ? 'Demo phone call' : 'Phone call'} to ${call.to}`;

/**
 * A phone call in the conversation: state, a live transcript, and what the owner can do about it (answer the question
 * the voice model asked, hang up). Everything the model or the other party said is shown as plain text.
 */
export function CallCard({ callId, messageId }: { callId: Id; messageId?: Id }) {
  const call = useSelector((s) => s.calls[callId]);
  const stored = useSelector((s) => s.callTranscripts[callId]);
  const newest = useSelector((s) => newestCardFor(s, callId, messageId));
  const actions = useActions();
  const [failed, setFailed] = useState(false);
  const asked = useRef<Id | null>(null);

  const lines = stored ?? NO_LINES;
  // Lines said before this app connected are missing when the first one we hold is not number 1.
  const needsLoad = call === undefined || stored === undefined || (stored[0] !== undefined && stored[0].seq !== 1);

  useEffect(() => {
    if (!needsLoad || asked.current === callId) return;
    asked.current = callId;
    actions.loadCall(callId).catch(() => setFailed(true));
  }, [needsLoad, callId, actions]);

  if (!call) {
    return failed ? (
      <CardShell tone="muted" icon="phone" kicker="Phone call" title="Call details aren’t available" label="Phone call">
        <p className="xcard__meta">BotDesk keeps a call record for {LIMITS.phone.retentionDays} days, and this one can’t be loaded.</p>
      </CardShell>
    ) : (
      <CardSkeleton label="phone call" />
    );
  }
  if (messageId !== undefined && newest !== undefined && newest !== messageId) {
    return (
      <CardShell tone="muted" icon="phone" kicker="Phone call" title={<CallTitle call={call} />} status={<StateChip call={call} />} label={labelOf(call)}>
        <p className="xcard__meta">The live view of this call is in the latest message about it, further down.</p>
      </CardShell>
    );
  }
  return <CallBody call={call} lines={lines} />;
}

function cardTone(call: PhoneCall, waiting: boolean): CardTone {
  if (isCallLive(call)) return waiting ? 'human' : 'accent';
  if (call.state === 'failed') return 'danger';
  return call.outcome === 'achieved' ? 'ok' : 'muted';
}

function CallBody({ call, lines }: { call: PhoneCall; lines: PhoneTranscriptEntry[] }) {
  const actions = useActions();
  const live = isCallLive(call);
  const now = useNow(live ? 1000 : 30_000);
  const [hanging, setHanging] = useState(false);
  const [hangError, setHangError] = useState<string | null>(null);

  const question = call.question;
  const waiting = live && question?.status === 'pending' && Date.parse(question.expiresAt) > now;

  const startedAt = Date.parse(call.answeredAt ?? call.createdAt);
  const elapsed = Number.isFinite(startedAt) ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  const lasted =
    call.durationSeconds ?? (call.answeredAt && call.endedAt ? Math.max(0, Math.round((Date.parse(call.endedAt) - Date.parse(call.answeredAt)) / 1000)) : undefined);

  const hangUp = async (): Promise<void> => {
    setHanging(true);
    setHangError(null);
    try {
      await actions.hangUpCall(call.id);
    } catch (cause) {
      setHangError(phoneError(cause));
    } finally {
      setHanging(false);
    }
  };

  const reason = call.endReason ? (END_REASON_LABEL[call.endReason] ?? plainWords(call.endReason)) : undefined;
  const outcome = call.outcome ? OUTCOME_CHIP[call.outcome] : undefined;

  return (
    <CardShell
      tone={cardTone(call, waiting)}
      icon="phone"
      kicker="Phone call"
      title={<CallTitle call={call} />}
      status={<StateChip call={call} />}
      label={labelOf(call)}
      className="callcard"
    >
      <div className="xcard__stack">
        <p className="xcard__reason callcard__text">{call.purpose}</p>
        <p className="callcard__meta">
          {live ? <span>{call.answeredAt ? `Elapsed ${formatDuration(elapsed)}` : `Waiting ${formatDuration(elapsed)}`}</span> : lasted !== undefined ? <span>{`Lasted ${formatDuration(lasted)}`}</span> : null}
          <span>{`${live ? 'Estimated cost so far' : 'Estimated cost'} ${formatUsd(call.estimatedCostUsd)}`}</span>
        </p>
        {call.background ? <p className="xcard__meta">Placed by background work, to a number you allowed in Settings.</p> : null}

        {!live ? (
          <div className="callcard__result">
            <p className="xcard__meta">
              <strong>{call.state === 'failed' ? 'The call failed.' : 'The call ended.'}</strong>
              {reason ? ` ${reason}.` : ''}
            </p>
            {outcome && call.outcome ? (
              <p className="callcard__outcome">
                <Chip tone={outcome.tone} icon={outcome.icon}>
                  {OUTCOME_LABEL[call.outcome]}
                </Chip>
              </p>
            ) : null}
            {call.summary ? (
              <div className="callcard__summary">
                <span className="eyebrow">Summary from the assistant</span>
                <p className="callcard__text">{call.summary}</p>
              </div>
            ) : null}
          </div>
        ) : null}

        <TranscriptLog lines={lines} live={live} />

        {question ? <QuestionBlock key={question.id} call={call} question={question} live={live} now={now} /> : null}

        {live ? (
          <div className="xcard__actions callcard__actions">
            <Button variant="danger" icon="phone-off" busy={hanging} onClick={() => void hangUp()}>
              Hang up
            </Button>
          </div>
        ) : null}
        {hangError ? (
          <p className="field__error" role="alert">
            {hangError}
          </p>
        ) : null}
      </div>
    </CardShell>
  );
}

function TranscriptLog({ lines, live }: { lines: PhoneTranscriptEntry[]; live: boolean }) {
  const log = useRef<HTMLDivElement>(null);
  // A live call is followed to its newest line; one that is over is read from the top.
  const pinned = useRef(live);
  const [atBottom, setAtBottom] = useState(true);

  // New lines keep the log at the bottom, unless the reader scrolled up to read.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines.length]);

  const onScroll = (): void => {
    const el = log.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    pinned.current = near;
    setAtBottom(near);
  };

  const jump = (): void => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  return (
    <div className="calllog-wrap">
      <div ref={log} className={cx('calllog', live && 'calllog--live')} role="log" aria-live="polite" aria-label="Call transcript" tabIndex={0} onScroll={onScroll}>
        {lines.length === 0 ? <p className="calllog__empty">{live ? 'Nothing has been said yet. Lines show up here as the call goes.' : 'No transcript was saved for this call.'}</p> : null}
        {lines.map((line) => (
          <p key={line.seq} className={cx('calllog__line', `calllog__line--${line.speaker}`)}>
            <span className="calllog__who">{SPEAKER_LABEL[line.speaker]}</span> <span className="calllog__said">{line.text}</span>
          </p>
        ))}
      </div>
      {!atBottom ? (
        <Button size="sm" className="calllog__jump" icon="chevron-down" onClick={jump}>
          Latest
        </Button>
      ) : null}
    </div>
  );
}

function QuestionBlock({ call, question, live, now }: { call: PhoneCall; question: PhoneCallQuestion; live: boolean; now: number }) {
  const actions = useActions();
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remaining = Date.parse(question.expiresAt) - now;

  if (question.status === 'answered') {
    return (
      <p className="xcard__meta">
        <span>{`Your Bot asked: “${question.text}”`}</span> <span>You answered.</span>
      </p>
    );
  }
  if (question.status === 'expired' || !live || remaining <= 0) {
    return (
      <div className="callask callask--over">
        <p className="xcard__meta">{`Your Bot asked: “${question.text}”`}</p>
        <p className="xcard__meta">
          <strong>This question expired.</strong> Time ran out before you answered, so your Bot went on without an answer.
        </p>
      </div>
    );
  }

  const send = async (): Promise<void> => {
    const text = answer.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      await actions.answerCall(call.id, question.id, text);
      setAnswer('');
    } catch (cause) {
      setError(phoneError(cause));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void send();
  };

  return (
    <form className="callask" aria-label="Your Bot needs an answer" onSubmit={submit} noValidate>
      <p className="callask__title">
        <Icon name="hand" size={17} />
        <strong>Your Bot needs an answer</strong>
      </p>
      <p className="callcard__text">{question.text}</p>
      <Field label="Your answer" hint={`Your Bot uses this to carry on with the call. Up to ${MAX_ANSWER_CHARS} characters.`}>
        {(p) => (
          <TextArea
            {...p}
            className="callask__input"
            rows={2}
            maxLength={MAX_ANSWER_CHARS}
            value={answer}
            placeholder="Type your answer"
            onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
        )}
      </Field>
      <p className="callask__timer">{`Time left to answer: ${formatCountdown(remaining)}`}</p>
      {error ? (
        <p className="field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="xcard__actions callcard__actions">
        <Button type="submit" variant="primary" icon="send" busy={busy} disabled={!answer.trim()}>
          Send answer
        </Button>
      </div>
    </form>
  );
}

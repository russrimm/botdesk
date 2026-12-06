import { useEffect, useState } from 'react';
import type { Draft } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { formatBytes, formatClock } from '../../lib/time';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip, Field, TextArea, TextInput } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { CardShell, CardSkeleton } from './CardShell';

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const splitAddresses = (value: string): string[] => value.split(/[,;\n]/).map((a) => a.trim()).filter(Boolean);

const ORIGIN_COPY: Record<Draft['origin'], string> = {
  chat: 'Written for you in chat',
  routine: 'Written by a routine',
  incoming: 'Written in reply to an email',
};

/** Draft email/message: editable, and nothing is sent until the human presses Send. */
export function DraftCard({ draftId, compact }: { draftId: string; compact?: boolean }) {
  const draft = useSelector((s) => s.drafts[draftId]);
  const actions = useActions();

  useEffect(() => {
    if (!draft) void actions.loadLists().catch(() => undefined);
  }, [draft, actions]);

  if (!draft) return <CardSkeleton label="draft" />;
  if (draft.status !== 'pending') {
    return (
      <CardShell
        tone={draft.status === 'sent' ? 'ok' : 'muted'}
        icon="mail"
        kicker="Draft"
        title={draft.subject || 'Draft'}
        status={draft.status === 'sent' ? <Chip tone="ok" icon="check">Sent</Chip> : <Chip>Discarded</Chip>}
        label={`Draft ${draft.status}: ${draft.subject}`}
        compact={compact}
      >
        <p className="xcard__meta">
          {draft.status === 'sent' ? `Sent to ${draft.to.join(', ')}.` : 'You discarded this draft. Nothing was sent.'}
        </p>
      </CardShell>
    );
  }
  return <DraftEditor key={draft.id} draft={draft} compact={compact} />;
}

function DraftEditor({ draft, compact }: { draft: Draft; compact?: boolean }) {
  const actions = useActions();
  const botName = useSelector((s) => s.bots[draft.botId]?.name);
  const [to, setTo] = useState(draft.to.join(', '));
  const [cc, setCc] = useState(draft.cc.join(', '));
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [showCc, setShowCc] = useState(draft.cc.length > 0);
  const [busy, setBusy] = useState<'send' | 'discard' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const patch = (): { to: string[]; cc: string[]; subject: string; body: string } => ({ to: splitAddresses(to), cc: splitAddresses(cc), subject, body });
  const dirty = (): boolean => {
    const p = patch();
    return p.subject !== draft.subject || p.body !== draft.body || p.to.join() !== draft.to.join() || p.cc.join() !== draft.cc.join();
  };
  const invalid = splitAddresses(to).concat(splitAddresses(cc)).find((a) => !EMAIL.test(a));

  const save = async (): Promise<void> => {
    if (!dirty() || invalid) return;
    try {
      await actions.saveDraft(draft.id, patch());
      setSavedAt(new Date().toISOString());
    } catch (cause) {
      setError(friendlyError(cause));
    }
  };

  const send = async (): Promise<void> => {
    if (splitAddresses(to).length === 0) {
      setError('Add at least one recipient.');
      return;
    }
    if (invalid) {
      setError(`“${invalid}” doesn’t look like an email address.`);
      return;
    }
    setBusy('send');
    setError(null);
    try {
      if (dirty()) await actions.saveDraft(draft.id, patch());
      await actions.sendDraft(draft.id);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const discard = async (): Promise<void> => {
    setBusy('discard');
    setError(null);
    try {
      await actions.discardDraft(draft.id);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <CardShell
      tone="human"
      icon="mail"
      kicker="Draft"
      title={draft.subject || 'New draft'}
      status={<Chip tone="human">Needs approval</Chip>}
      label={`Draft to review: ${draft.subject}`}
      compact={compact}
    >
      <form
        className="xcard__stack"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
        noValidate
      >
        <p className="xcard__meta">
          {ORIGIN_COPY[draft.origin]}
          {botName ? ` by ${botName}` : ''}. Nothing is sent until you press Send.
        </p>
        <Field label="To">
          {(props) => <TextInput {...props} type="text" inputMode="email" value={to} placeholder="name@example.com" onChange={(e) => setTo(e.target.value)} onBlur={() => void save()} />}
        </Field>
        {showCc ? (
          <Field label="Cc">{(props) => <TextInput {...props} value={cc} onChange={(e) => setCc(e.target.value)} onBlur={() => void save()} />}</Field>
        ) : (
          <button type="button" className="linkbtn" onClick={() => setShowCc(true)}>
            Add Cc
          </button>
        )}
        <Field label="Subject">{(props) => <TextInput {...props} value={subject} onChange={(e) => setSubject(e.target.value)} onBlur={() => void save()} />}</Field>
        <Field label="Message">
          {(props) => <TextArea {...props} rows={compact ? 4 : 6} value={body} onChange={(e) => setBody(e.target.value)} onBlur={() => void save()} />}
        </Field>
        {draft.attachments.length > 0 ? (
          <ul className="chips" aria-label="Attachments">
            {draft.attachments.map((a) => (
              <li key={a.url}>
                <a className="filechip" href={a.url} download={a.name}>
                  <Icon name="paperclip" size={14} />
                  {a.name} · {formatBytes(a.size)}
                </a>
              </li>
            ))}
          </ul>
        ) : null}
        {error ? (
          <p className="field__error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="xcard__actions">
          <Button type="submit" variant="primary" size="sm" icon="send" busy={busy === 'send'} disabled={busy !== null}>
            Send
          </Button>
          <Button size="sm" variant="ghost" icon="trash" busy={busy === 'discard'} disabled={busy !== null} onClick={() => void discard()}>
            Discard
          </Button>
          {savedAt ? <span className="subtle xcard__saved">Saved {formatClock(savedAt)}</span> : null}
        </div>
      </form>
    </CardShell>
  );
}

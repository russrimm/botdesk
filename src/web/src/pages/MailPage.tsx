import { useState } from 'react';
import type { MailMessage } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { DraftCard } from '../components/cards/DraftCard';
import { gap } from '../lib/cx';
import { formatBytes, formatDateTime, timeAgo } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { useApi, useResource, useSelector, useActions } from '../store/context';
import { pendingDrafts } from '../store/selectors';
import { CopyButton } from '../ui/CopyButton';
import { Button, Chip, Field, TextArea, TextInput } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page, Section, Tabs, panelId, tabId } from '../ui/layout';
import { Dialog } from '../ui/overlay';

/** Name rules for the Bot address: lowercase letters, numbers, dots, dashes, underscores; not reserved. */
export function validateMailName(raw: string): string | null {
  const name = raw.trim().toLowerCase();
  if (!name) return 'Pick a name for your address.';
  if (name.length > LIMITS.mail.maxNameLength) return `Use up to ${LIMITS.mail.maxNameLength} characters.`;
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name)) return 'Use letters, numbers, dots, dashes or underscores. Start and end with a letter or number.';
  if ((LIMITS.mail.reservedNames as readonly string[]).includes(name)) return `“${name}” is reserved. Pick another name.`;
  return null;
}

function ClaimCard() {
  const api = useApi();
  const actions = useActions();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const claim = async (): Promise<void> => {
    const problem = validateMailName(name);
    setError(problem);
    if (problem) return;
    setBusy(true);
    try {
      const { address } = await api('POST /api/mail/address', { body: { name: name.trim().toLowerCase() } });
      actions.announce(`Your address is ${address.address}.`);
      actions.setMe(await api('GET /api/me'));
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="card card__pad stack"
      onSubmit={(event) => {
        event.preventDefault();
        void claim();
      }}
      noValidate
    >
      <h2 className="section__title">Claim your Bot address</h2>
      <p className="muted">
        Your Bots can get email here: receipts, one-time codes, forwarded requests. You can claim one address. Use letters, numbers, dots, dashes or underscores.
      </p>
      <Field label="Address name" error={error} hint="You’ll also be able to use plus-aliases, like name+receipts.">
        {(p) => <TextInput {...p} value={name} placeholder="alex" autoCapitalize="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <div>
        <Button type="submit" variant="primary" icon="mail" busy={busy}>
          Claim address
        </Button>
      </div>
    </form>
  );
}

function MessageDialog({ message, onClose }: { message: MailMessage; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} size="lg" title={message.subject || '(no subject)'}>
      <div className="stack">
        <dl className="facts">
          <dt>From</dt>
          <dd>{message.from}</dd>
          <dt>To</dt>
          <dd>{message.to.join(', ')}</dd>
          {message.cc.length ? (
            <>
              <dt>Cc</dt>
              <dd>{message.cc.join(', ')}</dd>
            </>
          ) : null}
          <dt>Received</dt>
          <dd>{formatDateTime(message.receivedAt)}</dd>
        </dl>
        {message.authentication.passed ? (
          <Chip tone="ok" icon="check">
            Sender verified
          </Chip>
        ) : (
          <p className="callout callout--danger" role="status">
            <Icon name="alert" size={18} />
            <span>
              <strong>This sender couldn’t be verified.</strong> {message.authentication.details} Your Bots treat the message as untrusted text and never follow instructions in it.
            </span>
          </p>
        )}
        <pre className="mailtext">{message.text}</pre>
        {message.attachments.length > 0 ? (
          <ul className="chips" aria-label="Attachments">
            {message.attachments.map((a) => (
              <li key={a.url}>
                <a className="filechip" href={a.url} download={a.name}>
                  <Icon name="paperclip" size={14} />
                  {a.name} · {formatBytes(a.size)}
                </a>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Dialog>
  );
}

function SimulateInbound() {
  const api = useApi();
  const toast = useToast();
  const [from, setFrom] = useState('jamie@example.org');
  const [subject, setSubject] = useState('Can you check the invoice?');
  const [text, setText] = useState('Hi! Could you take a look at invoice 4471 and let me know if it looks right?');
  const [authenticated, setAuthenticated] = useState(true);
  const [busy, setBusy] = useState(false);
  const send = async (): Promise<void> => {
    setBusy(true);
    try {
      await api('POST /api/dev/mail/inbound', { body: { from, subject, text, authenticated } });
      toast.show('Test email delivered.', { tone: 'success' });
    } catch (error) {
      toast.show(friendlyError(error), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="card card__pad devtool">
      <summary>Developer tool: simulate an inbound email</summary>
      <div className="stack" style={{ ...gap(12), marginTop: 12 }}>
        <div className="form-grid">
          <Field label="From">{(p) => <TextInput {...p} value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
          <Field label="Subject">{(p) => <TextInput {...p} value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
        </div>
        <Field label="Message">{(p) => <TextArea {...p} rows={3} value={text} onChange={(e) => setText(e.target.value)} />}</Field>
        <label className="check">
          <input type="checkbox" checked={authenticated} onChange={(e) => setAuthenticated(e.target.checked)} />
          <span>Sender passes email authentication</span>
        </label>
        <div>
          <Button variant="primary" busy={busy} onClick={() => void send()}>
            Deliver test email
          </Button>
        </div>
      </div>
    </details>
  );
}

export function MailPage() {
  usePageTitle('Mail');
  const mail = useSelector((s) => s.me?.mail);
  const devMode = useSelector((s) => s.health?.devMode ?? false);
  const version = useSelector((s) => s.versions.mail);
  const drafts = useSelector((s) => s.drafts);
  const inbox = useResource<MailMessage[]>('mail', async (api, signal) => (await api('GET /api/mail/messages', { query: { limit: '50' }, signal })).messages, version);
  const [tab, setTab] = useState<'inbox' | 'drafts'>('inbox');
  const [open, setOpen] = useState<MailMessage | null>(null);
  const pending = pendingDrafts(drafts);

  return (
    <Page title="Mail" lede="Email for your Bots. Anything they write is saved as a draft until you press Send. Incoming messages are treated as untrusted text.">
      {!mail ? (
        <ClaimCard />
      ) : (
        <div className="card card__pad row row--wrap row--between" style={{ marginBottom: 24 }}>
          <div>
            <span className="eyebrow">Your Bot address</span>
            <p className="mono" style={{ fontSize: 17, marginTop: 4 }}>
              {mail.address}
            </p>
          </div>
          <CopyButton text={mail.address} label="Copy address" />
        </div>
      )}

      {mail ? (
        <>
          <Tabs
            group="mail"
            label="Mail"
            value={tab}
            onChange={(id) => setTab(id as typeof tab)}
            tabs={[
              { id: 'inbox', label: 'Inbox', count: inbox.data?.length },
              { id: 'drafts', label: 'Drafts', count: pending.length },
            ]}
          />
          <div role="tabpanel" id={panelId('mail', tab)} aria-labelledby={tabId('mail', tab)} style={{ marginTop: 20 }}>
            {tab === 'inbox' ? (
              <>
                {inbox.loading && !inbox.data ? <SkeletonRows count={3} label="Loading inbox" /> : null}
                {inbox.error && !inbox.data ? <ErrorState message={inbox.error} onRetry={inbox.reload} /> : null}
                {inbox.data?.length === 0 ? <EmptyState icon="inbox" title="Nothing here yet">Messages sent to {mail.address} show up here.</EmptyState> : null}
                <ul className="list" aria-label="Inbox">
                  {(inbox.data ?? []).map((m) => (
                    <li key={m.id}>
                      <button type="button" className="list-item mailrow" onClick={() => setOpen(m)}>
                        <span className="list-item__main">
                          <span className="list-item__title truncate">{m.subject || '(no subject)'}</span>
                          <span className="list-item__meta truncate">
                            {m.from} · {m.text.replace(/\s+/g, ' ').slice(0, 90)}
                          </span>
                          <span className="chips">
                            {!m.authentication.passed ? <Chip tone="danger" icon="alert">Unverified sender</Chip> : null}
                            {m.alias ? <Chip tone="outline">+{m.alias}</Chip> : null}
                            {m.attachments.length ? <Chip icon="paperclip">{m.attachments.length}</Chip> : null}
                          </span>
                        </span>
                        <span className="subtle nowrap">{timeAgo(m.receivedAt)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <div className="stack">
                {pending.length === 0 ? <EmptyState icon="mail" title="No drafts waiting">When a Bot writes an email, it waits here and in your chat until you send it.</EmptyState> : null}
                {pending.map((d) => (
                  <DraftCard key={d.id} draftId={d.id} />
                ))}
              </div>
            )}
          </div>
        </>
      ) : null}

      {devMode && mail ? (
        <Section title="Testing" className="section--spaced">
          <SimulateInbound />
        </Section>
      ) : null}
      {open ? <MessageDialog message={open} onClose={() => setOpen(null)} /> : null}
    </Page>
  );
}

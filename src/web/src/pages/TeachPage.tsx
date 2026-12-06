import { useMemo, useState } from 'react';
import { ScreenViewer } from '../components/computer/ScreenViewer';
import { friendlyError } from '../api/client';
import { formatCountdown } from '../lib/time';
import { useNow } from '../lib/useNow';
import { usePageTitle } from '../lib/usePageTitle';
import { Link, useRoute } from '../router';
import { useActions, useSelector } from '../store/context';
import { sortBots } from '../store/selectors';
import { BotAvatar } from '../ui/Avatar';
import { Button, Chip, Field, SelectInput, TextArea } from '../ui/controls';
import { Spinner } from '../ui/controls';
import { useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page } from '../ui/layout';

/** Teach by demonstration: record yourself doing a task once, and the Bot drafts a skill from it. */
export function TeachPage() {
  usePageTitle('Teach a task');
  const route = useRoute();
  const bots = useSelector((s) => s.bots);
  const recordings = useSelector((s) => s.recordings);
  const computerState = useSelector((s) => s.computer?.state);
  const actions = useActions();
  const toast = useToast();
  const now = useNow(1000);
  const list = useMemo(() => sortBots(bots).filter((b) => !b.hidden), [bots]);
  const preferred = route.name === 'teach' && route.botId && bots[route.botId] ? route.botId : (list[0]?.id ?? '');
  const [botId, setBotId] = useState(preferred);
  const [description, setDescription] = useState('');
  const [startedId, setStartedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const open = Object.values(recordings).find((r) => r.status === 'recording' || r.status === 'processing');
  const current = (startedId ? recordings[startedId] : undefined) ?? open;
  const bot = current ? bots[current.botId] : bots[botId];

  const start = async (): Promise<void> => {
    if (!description.trim()) return setError('Describe the task you’re about to show.');
    setError(null);
    setBusy('start');
    try {
      const recording = await actions.startTeaching(botId, description.trim());
      setStartedId(recording.id);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const stop = async (id: string): Promise<void> => {
    setBusy('stop');
    try {
      await actions.stopTeaching(id);
    } catch (cause) {
      toast.show(friendlyError(cause), { tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const reset = (): void => {
    setStartedId(null);
    setDescription('');
    setError(null);
  };

  const remaining = current && current.status === 'recording' ? current.maxMs - (now - Date.parse(current.startedAt)) : 0;

  return (
    <Page title="Teach a task" lede="Show a Bot how, once. You do the task on the computer, and it drafts a skill from what you did. You review the draft before any Bot uses it.">
      {!current ? (
        <form
          className="card card__pad stack"
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
          noValidate
        >
          <Field label="Which Bot will learn it?">
            {(p) => (
              <SelectInput {...p} value={botId} onChange={(e) => setBotId(e.target.value)}>
                {list.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </SelectInput>
            )}
          </Field>
          <Field label="What are you going to show?" error={error} hint="For example: “File an expense report from a receipt.”">
            {(p) => <TextArea {...p} rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />}
          </Field>
          {computerState && computerState !== 'running' ? (
            <p className="callout callout--warn" role="status">
              <Icon name="info" size={18} />
              <span>The computer isn’t running. Start it from the Computer panel or Settings first.</span>
            </p>
          ) : null}
          <ul className="steps muted">
            <li>Start recording. You take control of the Bot’s screen.</li>
            <li>Do the task once, at a normal pace. Recording stops after 10 minutes.</li>
            <li>Choose “Stop &amp; create skill”. Review the draft on the Skills page.</li>
          </ul>
          <div>
            <Button type="submit" variant="primary" icon="record" busy={busy === 'start'} disabled={!botId}>
              Start recording
            </Button>
          </div>
        </form>
      ) : (
        <div className="stack" style={{ '--gap': '16px' } as React.CSSProperties}>
          <div className="card card__pad row row--wrap row--between">
            <div className="row">
              {bot ? <BotAvatar bot={bot} size={40} /> : null}
              <div>
                <span className="eyebrow">Teaching {bot?.name ?? 'your Bot'}</span>
                <p>{current.description}</p>
              </div>
            </div>
            {current.status === 'recording' ? (
              <Chip tone="danger" icon="record">
                Recording · {formatCountdown(remaining)} left
              </Chip>
            ) : current.status === 'processing' ? (
              <Chip tone="accent">Drafting…</Chip>
            ) : current.status === 'ready' ? (
              <Chip tone="ok" icon="check">
                Draft ready
              </Chip>
            ) : (
              <Chip tone="danger">Failed</Chip>
            )}
          </div>

          {current.status === 'recording' ? (
            <>
              <ScreenViewer key={current.screenId} screenId={current.screenId} teaching />
              <div>
                <Button variant="primary" icon="stop" busy={busy === 'stop'} onClick={() => void stop(current.id)}>
                  Stop &amp; create skill
                </Button>
              </div>
            </>
          ) : null}

          {current.status === 'processing' ? (
            <p className="callout callout--accent" role="status">
              <Spinner />
              <span>Your Bot is drafting a skill from what you showed. This takes a moment.</span>
            </p>
          ) : null}

          {current.status === 'ready' ? (
            <div className="card card__pad stack">
              <h2 className="section__title">Your draft skill is ready</h2>
              <p className="muted">It starts as a draft so you can check the steps first. Publish it on the Skills page when you’re happy with it.</p>
              <div className="row">
                <Link to="/skills" className="btn btn--primary">
                  Review the draft
                </Link>
                <Button onClick={reset}>Teach another task</Button>
              </div>
            </div>
          ) : null}

          {current.status === 'failed' ? (
            <div className="callout callout--danger" role="alert">
              <Icon name="alert" size={18} />
              <div className="stack" style={{ '--gap': '8px' } as React.CSSProperties}>
                <span>{current.error ?? 'The skill couldn’t be drafted.'}</span>
                <div>
                  <Button onClick={reset}>Try again</Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Page>
  );
}

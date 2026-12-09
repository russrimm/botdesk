import { useEffect, useMemo, useState } from 'react';
import type { Routine, RoutineRun } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { describeTrigger } from '../lib/describe';
import { formatDateTime, timeAgo, timeUntil } from '../lib/time';
import { useNow } from '../lib/useNow';
import { usePageTitle } from '../lib/usePageTitle';
import { useActions, useApi, useResource, useSelector } from '../store/context';
import { BotAvatar } from '../ui/Avatar';
import { CopyButton } from '../ui/CopyButton';
import { Button, Chip, IconButton } from '../ui/controls';
import { EmptyState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page } from '../ui/layout';
import { ConfirmDialog } from '../ui/overlay';
import { RoutineDialog } from './routines/RoutineDialog';

const RUN_STATUS: Record<RoutineRun['status'], { tone: 'accent' | 'ok' | 'danger' | 'human' | 'neutral'; label: string }> = {
  running: { tone: 'accent', label: 'Running' },
  succeeded: { tone: 'ok', label: 'Succeeded' },
  failed: { tone: 'danger', label: 'Failed' },
  needs_approval: { tone: 'human', label: 'Needs approval' },
  skipped: { tone: 'neutral', label: 'Skipped' },
};

function RunHistory({ routineId }: { routineId: string }) {
  const actions = useActions();
  const runs = useSelector((s) => s.runs[routineId]);
  const toast = useToast();
  useEffect(() => {
    actions.loadRuns(routineId).catch((error: unknown) => toast.show(friendlyError(error), { tone: 'error' }));
  }, [routineId, actions, toast]);
  if (!runs) return <SkeletonRows count={2} label="Loading run history" />;
  if (runs.length === 0) return <p className="muted">No runs yet. Use Test to try it now.</p>;
  return (
    <ol className="runs" aria-label="Run history">
      {runs.map((run) => {
        const status = RUN_STATUS[run.status];
        return (
          <li key={run.id} className="runs__item">
            <Chip tone={status.tone}>{status.label}</Chip>
            <div className="runs__text">
              <span>
                {run.trigger} · {formatDateTime(run.startedAt)}
                {run.test ? ' · Test' : ''}
              </span>
              {run.summary ? <span className="muted">{run.summary}</span> : null}
              {run.error ? <span className="runs__error">{run.error}</span> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function WebhookPanel({ routineId }: { routineId: string }) {
  const api = useApi();
  const toast = useToast();
  const info = useResource<{ url: string; hasKey: boolean }>(`webhook:${routineId}`, (client, signal) =>
    client('GET /api/routines/:routineId/webhook', { params: { routineId }, signal }),
  );
  const [revealed, setRevealed] = useState<{ url: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const rotate = async (): Promise<void> => {
    setBusy(true);
    try {
      setRevealed(await api('POST /api/routines/:routineId/webhook/rotate', { params: { routineId } }));
      info.reload();
    } catch (error) {
      toast.show(friendlyError(error), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const url = revealed?.url ?? info.data?.url;
  return (
    <div className="stack webhook">
      <h4 className="webhook__title">Webhook</h4>
      {url ? (
        <div className="row row--wrap">
          <code className="webhook__url">{url}</code>
          <CopyButton text={url} label="Copy URL" />
        </div>
      ) : (
        <SkeletonRows count={1} label="Loading webhook" />
      )}
      {revealed ? (
        <div className="callout callout--warn" role="status">
          <Icon name="key" size={18} />
          <div className="stack" style={{ '--gap': '8px' } as React.CSSProperties}>
            <strong>Copy this key now. You won’t see it again.</strong>
            <div className="row row--wrap">
              <code className="webhook__url">{revealed.key}</code>
              <CopyButton text={revealed.key} label="Copy key" />
            </div>
            <p className="muted">
              Send it as <code>Authorization: Bearer &lt;key&gt;</code> with a POST to the URL above.
            </p>
            <div>
              <Button size="sm" onClick={() => setRevealed(null)}>
                I’ve saved it
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <p className="muted">{info.data?.hasKey ? 'A key is set. For safety it can’t be shown again. Rotate it to get a new one.' : 'No key yet. Create one to start receiving calls.'}</p>
      )}
      {!revealed ? (
        <div>
          <Button size="sm" icon="refresh" busy={busy} onClick={() => void rotate()}>
            {info.data?.hasKey ? 'Rotate key' : 'Create key'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function RoutineCard({ routine, onEdit, onDelete }: { routine: Routine; onEdit: () => void; onDelete: () => void }) {
  const bot = useSelector((s) => s.bots[routine.botId]);
  const latest = useSelector((s) => s.runs[routine.id]?.[0]);
  const actions = useActions();
  const toast = useToast();
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'test' | 'pause' | null>(null);
  const hasWebhook = routine.triggers.some((t) => t.type === 'webhook');

  const run = async (kind: 'test' | 'pause', task: () => Promise<void>, done?: string): Promise<void> => {
    setBusy(kind);
    try {
      await task();
      if (done) toast.show(done, { tone: 'success' });
    } catch (error) {
      toast.show(friendlyError(error), { tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <li className="routine card">
      <div className="routine__main">
        {bot ? <BotAvatar bot={bot} size={40} /> : null}
        <div className="routine__text">
          <h3 className="routine__name">{routine.name}</h3>
          <p className="routine__meta">
            {bot?.name ?? 'A Bot'} · {routine.instruction}
          </p>
          <ul className="chips" aria-label="Triggers and status">
            {routine.paused ? (
              <li>
                <Chip tone="warn" icon="pause">
                  Paused
                </Chip>
              </li>
            ) : routine.nextRunAt ? (
              <li>
                <Chip tone="accent" icon="clock">
                  Next run {timeUntil(routine.nextRunAt, now)}
                </Chip>
              </li>
            ) : null}
            {routine.triggers.map((t, i) => (
              <li key={i}>
                <Chip tone="outline">{describeTrigger(t)}</Chip>
              </li>
            ))}
            {latest ? (
              <li>
                <Chip tone={RUN_STATUS[latest.status].tone}>Last: {RUN_STATUS[latest.status].label.toLowerCase()} {timeAgo(latest.startedAt, now)}</Chip>
              </li>
            ) : routine.lastRunAt ? (
              <li>
                <Chip>Last run {timeAgo(routine.lastRunAt, now)}</Chip>
              </li>
            ) : null}
          </ul>
        </div>
        <div className="routine__actions">
          <Button size="sm" icon="play" busy={busy === 'test'} onClick={() => void run('test', () => actions.testRoutine(routine.id), 'Test run started. It does real work.')}>
            Test
          </Button>
          <Button size="sm" icon={routine.paused ? 'play' : 'pause'} busy={busy === 'pause'} onClick={() => void run('pause', () => actions.setRoutinePaused(routine.id, !routine.paused))}>
            {routine.paused ? 'Resume' : 'Pause'}
          </Button>
          <IconButton icon="edit" label={`Edit ${routine.name}`} size="sm" onClick={onEdit} />
          <IconButton icon="trash" label={`Delete ${routine.name}`} size="sm" onClick={onDelete} />
        </div>
      </div>
      <div className="routine__more">
        <button type="button" className="linkbtn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name={open ? 'chevron-up' : 'chevron-down'} size={15} /> {open ? 'Hide details' : 'Run history and details'}
        </button>
        {open ? (
          <div className="stack" style={{ '--gap': '16px', marginTop: 12 } as React.CSSProperties}>
            <RunHistory routineId={routine.id} />
            {hasWebhook ? <WebhookPanel routineId={routine.id} /> : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function RoutinesPage() {
  usePageTitle('Routines');
  const routines = useSelector((s) => s.routines);
  const session = useSelector((s) => s.session);
  const actions = useActions();
  const toast = useToast();
  const [editing, setEditing] = useState<Routine | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Routine | null>(null);
  const list = useMemo(() => Object.values(routines).sort((a, b) => a.name.localeCompare(b.name)), [routines]);
  // The empty-state box carries the create button, so the header copy hides while the box shows.
  const isEmpty = session === 'ready' && list.length === 0;
  const newRoutine = (
    <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
      New routine
    </Button>
  );

  return (
    <Page
      title="Routines"
      lede={`Work that runs on its own: on a schedule, from a webhook, an email, a watched page or an app event. Each Bot can have up to ${LIMITS.routines.perBot} routines, and schedules run at most every ${LIMITS.routines.minScheduleMinutes} minutes.`}
      actions={isEmpty ? undefined : newRoutine}
    >
      <p className="callout callout--accent" style={{ marginBottom: 20 }}>
        <Icon name="shield" size={18} />
        <span>Routines run in the background. Email they write is saved as a draft, and approval requests expire after {LIMITS.autoReview.backgroundApprovalTtlMs / 60_000} minutes.</span>
      </p>
      {session === 'loading' ? <SkeletonRows count={3} label="Loading routines" /> : null}
      {isEmpty ? (
        <EmptyState icon="repeat" title="No routines yet" action={newRoutine}>
          Ask a Bot to do something every morning, or when an email arrives, and it will keep doing it.
        </EmptyState>
      ) : null}
      <ul className="list" aria-label="Routines">
        {list.map((routine) => (
          <RoutineCard key={routine.id} routine={routine} onEdit={() => setEditing(routine)} onDelete={() => setDeleting(routine)} />
        ))}
      </ul>
      {editing ? <RoutineDialog key={editing === 'new' ? 'new' : editing.id} routine={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete “${deleting?.name ?? 'this routine'}”?`}
        message="It will stop running. Past results stay in your conversations."
        confirmLabel="Delete routine"
        onConfirm={async () => {
          if (deleting) {
            await actions.deleteRoutine(deleting.id);
            toast.show('Routine deleted.', { tone: 'success' });
          }
        }}
        onClose={() => setDeleting(null)}
      />
    </Page>
  );
}

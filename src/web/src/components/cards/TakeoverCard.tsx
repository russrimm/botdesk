import { useEffect, useState } from 'react';
import { friendlyError } from '../../api/client';
import { formatClock } from '../../lib/time';
import { useOpenComputer } from '../../lib/useOpenComputer';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip } from '../../ui/controls';
import { CardShell, CardSkeleton } from './CardShell';

/** The Bot asked the human to take over (CAPTCHA, SSO, passkey...). */
export function TakeoverCard({ takeoverId, compact }: { takeoverId: string; compact?: boolean }) {
  const takeover = useSelector((s) => s.takeovers[takeoverId]);
  const botName = useSelector((s) => (takeover ? s.bots[takeover.botId]?.name : undefined));
  const actions = useActions();
  const openComputer = useOpenComputer();
  const [busy, setBusy] = useState<'accept' | 'done' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!takeover) void actions.loadLists().catch(() => undefined);
  }, [takeover, actions]);

  if (!takeover) return <CardSkeleton label="take-over request" />;

  const run = async (kind: 'accept' | 'done' | 'cancel', task: () => Promise<void>): Promise<void> => {
    setBusy(kind);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const status =
    takeover.status === 'requested' ? (
      <Chip tone="human">Needs you</Chip>
    ) : takeover.status === 'active' ? (
      <Chip tone="accent">You have control</Chip>
    ) : takeover.status === 'done' ? (
      <Chip tone="ok" icon="check">
        Handed back
      </Chip>
    ) : (
      <Chip>{takeover.status === 'cancelled' ? 'Cancelled' : 'Expired'}</Chip>
    );

  return (
    <CardShell
      tone={takeover.status === 'requested' ? 'human' : takeover.status === 'active' ? 'accent' : takeover.status === 'done' ? 'ok' : 'muted'}
      icon="pointer"
      kicker="Take-over"
      title={takeover.status === 'requested' ? `${botName ?? 'Your Bot'} needs you to take over` : takeover.status === 'active' ? 'You’re in control' : 'Take-over'}
      status={status}
      label={`Take-over request: ${takeover.reason}`}
      compact={compact}
    >
      <div className="xcard__stack">
        <p className="xcard__reason">{takeover.reason}</p>
        {takeover.background && takeover.status === 'requested' ? <p className="xcard__meta">Raised by background work.</p> : null}

        {takeover.status === 'requested' ? (
          <div className="xcard__actions">
            <Button variant="primary" size="sm" icon="pointer" busy={busy === 'accept'} disabled={busy !== null} onClick={() => void run('accept', () => actions.acceptTakeover(takeover.id))}>
              Take over
            </Button>
            <Button size="sm" icon="monitor" disabled={busy !== null} onClick={() => openComputer(takeover.screenId)}>
              Open computer
            </Button>
            <Button size="sm" variant="ghost" busy={busy === 'cancel'} disabled={busy !== null} onClick={() => void run('cancel', () => actions.cancelTakeover(takeover.id))}>
              Not now
            </Button>
          </div>
        ) : null}

        {takeover.status === 'active' ? (
          <div className="xcard__actions">
            <Button variant="primary" size="sm" icon="check" busy={busy === 'done'} disabled={busy !== null} onClick={() => void run('done', () => actions.doneTakeover(takeover.id))}>
              I’m done
            </Button>
            <Button size="sm" icon="monitor" disabled={busy !== null} onClick={() => openComputer(takeover.screenId)}>
              Open computer
            </Button>
          </div>
        ) : null}

        {takeover.status === 'done' ? (
          <p className="xcard__meta">
            You handed control back{takeover.doneAt ? ` at ${formatClock(takeover.doneAt)}` : ''}.{takeover.note ? ` Note: “${takeover.note}”` : ''}
          </p>
        ) : null}
        {error ? (
          <p className="field__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </CardShell>
  );
}

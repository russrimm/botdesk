import { useEffect, useMemo, useRef, useState } from 'react';
import type { ComputerRecord } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { BACKEND_INFO } from '../../lib/describe';
import { Link } from '../../router';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip, IconButton, SelectInput } from '../../ui/controls';
import { EmptyState, Skeleton, useToast } from '../../ui/feedback';
import { ControlBar } from './ControlBar';
import { ControllerBadge, ScreenViewer } from './ScreenViewer';

const STATE_TONE: Record<ComputerRecord['state'], 'ok' | 'warn' | 'danger' | 'neutral'> = {
  running: 'ok',
  starting: 'warn',
  stopped: 'neutral',
  suspended: 'neutral',
  error: 'danger',
};

const STATE_LABEL: Record<ComputerRecord['state'], string> = {
  running: 'Running',
  starting: 'Starting',
  stopped: 'Stopped',
  suspended: 'Suspended',
  error: 'Needs attention',
};

/** Vendor viewers (Playwright live view, Windows 365 screen share) replace the canvas with an iframe. */
function EmbedViewer({ url, screenId, title }: { url: string; screenId: string; title: string }) {
  const controller = useSelector((s) => s.screens[screenId]?.controller ?? 'idle');
  const botName = useSelector((s) => {
    const screen = s.screens[screenId];
    return screen ? s.bots[screen.botId]?.name : undefined;
  });
  return (
    <div className="viewer" data-control={controller}>
      <div className="viewer__bar">
        <ControllerBadge controller={controller} botName={botName} />
        <span className="viewer__url truncate">Embedded live view</span>
      </div>
      <div className="viewer__stage">
        <iframe
          className="viewer__embed"
          src={url}
          title={title}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-pointer-lock allow-modals"
          allow="clipboard-read; clipboard-write; fullscreen"
          referrerPolicy="no-referrer"
        />
      </div>
      <div className="viewer__controls">
        <ControlBar screenId={screenId} embedded />
      </div>
    </div>
  );
}

export function ComputerPanel() {
  const computer = useSelector((s) => s.computer);
  const screens = useSelector((s) => s.screens);
  const bots = useSelector((s) => s.bots);
  const focus = useSelector((s) => s.ui.focusScreenId);
  const lastConversation = useSelector((s) => s.ui.lastConversation);
  const actions = useActions();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const syncFullscreen = (): void => setMaximized(Boolean(panelRef.current && document.fullscreenElement === panelRef.current));
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  const list = useMemo(() => Object.values(screens).sort((a, b) => a.label.localeCompare(b.label)), [screens]);
  const preferredBot = lastConversation?.startsWith('/bots/') ? decodeURIComponent(lastConversation.slice(6)) : undefined;
  const selected = (focus && screens[focus]) || list.find((s) => s.botId === preferredBot) || list[0];

  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await task();
    } catch (error) {
      toast.show(friendlyError(error), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const toggleMaximized = async (): Promise<void> => {
    if (document.fullscreenElement === panelRef.current) {
      await document.exitFullscreen();
    } else {
      if (!panelRef.current?.requestFullscreen) throw new Error('Maximizing the computer is not supported in this browser.');
      await panelRef.current.requestFullscreen();
    }
  };

  if (!computer) {
    return (
      <div ref={panelRef} className="cpanel">
        <Skeleton height={220} radius={16} />
      </div>
    );
  }

  const backend = BACKEND_INFO[computer.backend];

  return (
    <div ref={panelRef} className="cpanel">
      <div className="cpanel__head">
        <div className="cpanel__titles">
          <span className="cpanel__backend truncate">{backend.label}</span>
          {computer.detail ? <span className="cpanel__detail truncate">{computer.detail}</span> : null}
        </div>
        <Chip tone={STATE_TONE[computer.state]}>{STATE_LABEL[computer.state]}</Chip>
        <IconButton
          icon={maximized ? 'restore' : 'maximize'}
          label={maximized ? 'Restore computer' : 'Maximize computer'}
          aria-pressed={maximized}
          disabled={busy}
          onClick={() => void run(toggleMaximized)}
        />
      </div>

      {list.length > 1 && computer.state === 'running' ? (
        <label className="cpanel__picker">
          <span className="sr-only">Screen</span>
          <SelectInput value={selected?.id ?? ''} onChange={(event) => actions.focusScreen(event.target.value || null)}>
            {list.map((screen) => (
              <option key={screen.id} value={screen.id}>
                {bots[screen.botId]?.name ?? screen.label}
                {screen.controller === 'agent' ? ' (working)' : screen.controller === 'human' ? ' (you)' : ''}
              </option>
            ))}
          </SelectInput>
        </label>
      ) : null}

      {computer.state === 'running' && selected ? (
        selected.embedUrl ?? computer.embed?.url ? (
          <EmbedViewer
            url={(selected.embedUrl ?? computer.embed?.url) as string}
            screenId={selected.id}
            title={`${selected.label} (embedded live view)`}
          />
        ) : (
          <ScreenViewer key={selected.id} screenId={selected.id} />
        )
      ) : null}

      {computer.state === 'running' && !selected ? (
        <EmptyState icon="monitor" title="No screens open yet">
          A Bot opens its own screen the first time it needs the computer.
        </EmptyState>
      ) : null}

      {computer.state === 'starting' ? (
        <EmptyState icon="monitor" title="Starting the computer…">
          This usually takes a few seconds.
        </EmptyState>
      ) : null}

      {computer.state === 'stopped' || computer.state === 'suspended' ? (
        <EmptyState
          icon="power"
          title={computer.state === 'suspended' ? 'The computer is suspended' : 'The computer is stopped'}
          action={
            <Button variant="primary" icon="play" busy={busy} onClick={() => void run(actions.startComputer)}>
              Start computer
            </Button>
          }
        >
          {computer.state === 'suspended' ? 'Everything is saved. Starting it picks up where it left off.' : 'Your Bots can’t use it until it’s running.'}
        </EmptyState>
      ) : null}

      {computer.state === 'error' ? (
        <EmptyState
          icon="alert"
          title="The computer needs attention"
          action={
            <div className="row row--wrap" style={{ justifyContent: 'center' }}>
              <Button variant="primary" icon="refresh" busy={busy} onClick={() => void run(actions.recoverComputer)}>
                Recover
              </Button>
              <Link to="/settings/computer" className="btn">
                Computer settings
              </Link>
            </div>
          }
        >
          {computer.detail ?? 'Try recovering it from the last saved copy.'}
        </EmptyState>
      ) : null}

      <p className="cpanel__foot">
        <Link to="/settings/computer">Computer settings</Link>
        {computer.state === 'running' ? (
          <Button size="sm" variant="ghost" busy={busy} onClick={() => void run(() => actions.stopComputer(true))}>
            Suspend
          </Button>
        ) : null}
      </p>
    </div>
  );
}

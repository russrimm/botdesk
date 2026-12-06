import { useState } from 'react';
import { friendlyError } from '../../api/client';
import { useActions, useSelector } from '../../store/context';
import { Button, TextInput } from '../../ui/controls';
import { useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';

interface ControlBarProps {
  screenId: string;
  teaching?: boolean;
  /** Called after "Take control" succeeds (the viewer focuses its keyboard input). */
  onTookControl?: () => void;
  /** Show the on-screen keyboard button (viewer only). */
  onShowKeyboard?: () => void;
  /** Embedded vendor viewers handle input themselves; hide the keyboard hints. */
  embedded?: boolean;
}

/** "Take control" / "I'm done" for one screen. Done goes through the active take-over when there is one. */
export function ControlBar({ screenId, teaching, onTookControl, onShowKeyboard, embedded }: ControlBarProps) {
  const actions = useActions();
  const toast = useToast();
  const controller = useSelector((s) => s.screens[screenId]?.controller ?? 'idle');
  const botName = useSelector((s) => {
    const screen = s.screens[screenId];
    return screen ? s.bots[screen.botId]?.name : undefined;
  });
  const takeovers = useSelector((s) => s.takeovers);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const activeTakeover = Object.values(takeovers).find((t) => t.screenId === screenId && t.status === 'active');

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

  if (controller === 'human') {
    return (
      <div className="donebar" role="group" aria-label="You are controlling this screen">
        <p className="donebar__text">
          <Icon name="pointer" size={16} /> You’re in control.
          {embedded ? ' Use the screen above.' : ' Keyboard and mouse go to the computer.'}
          {embedded ? null : <span className="donebar__hint"> Press Shift+Esc to leave the screen.</span>}
        </p>
        <TextInput
          className="donebar__note"
          value={note}
          maxLength={200}
              placeholder="Note for your Bot (optional)"
          aria-label="Note for your Bot"
          onChange={(event) => setNote(event.target.value)}
        />
        <Button
          variant="primary"
          icon="check"
          busy={busy}
          onClick={() =>
            void run(async () => {
              if (activeTakeover) await actions.doneTakeover(activeTakeover.id, note.trim() || undefined);
              else await actions.releaseControl(screenId);
              setNote('');
            })
          }
        >
          I’m done
        </Button>
        {onShowKeyboard ? (
          <Button icon="keyboard" className="donebar__kbd" onClick={onShowKeyboard} aria-label="Show keyboard" />
        ) : null}
      </div>
    );
  }

  return (
    <div className="donebar donebar--watch">
      <p className="donebar__text">
        {controller === 'agent' ? `${botName ?? 'Your Bot'} is using this screen. Take control to step in and it will pause.` : 'Nobody is using this screen right now.'}
        {teaching ? ' Take control, then do the task once.' : ''}
      </p>
      <Button
        variant="primary"
        icon="pointer"
        busy={busy}
        onClick={() =>
          void run(async () => {
            await actions.takeControl(screenId);
            onTookControl?.();
          })
        }
      >
        Take control
      </Button>
    </div>
  );
}

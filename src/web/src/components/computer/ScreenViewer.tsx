import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type CompositionEvent, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import type { HumanInputEvent, MouseButton, ScreenController } from '@botdesk/shared';
import type { ScreenSocket } from '../../api/screenSocket';
import type { SocketStatus } from '../../api/socket';
import { cx } from '../../lib/cx';
import { hostOf } from '../../lib/time';
import { useServices, useSelector } from '../../store/context';
import { upsertScreen } from '../../store/reducers';
import { Chip } from '../../ui/controls';
import { ControlBar } from './ControlBar';
import { toFrameCoords, sniffImageMime, type Point, type Size } from './geometry';
import { TouchGestures } from './gestures';

const BUTTONS: MouseButton[] = ['left', 'middle', 'right', 'back', 'forward'];
const MOVE_INTERVAL_MS = 24;
/** Bare modifier presses carry no meaning for the remote computer; they only matter as `modifiers` on the next key. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock']);
/** Dragging content up means scrolling down: flip the sign without producing -0. */
const invert = (n: number): number => (n === 0 ? 0 : -n);

interface Decoded {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decodeImage(blob: Blob): Promise<Decoded | null> {
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    }
    const url = URL.createObjectURL(blob);
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('decode failed'));
      image.src = url;
    });
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, release: () => URL.revokeObjectURL(url) };
  } catch {
    return null;
  }
}

export function ControllerBadge({ controller, botName }: { controller: ScreenController; botName?: string }) {
  if (controller === 'agent') {
    return (
      <Chip tone="accent">
        <span className="dot-live" aria-hidden="true" />
        {botName ?? 'Bot'} is working
      </Chip>
    );
  }
  if (controller === 'human') return <Chip tone="human" icon="pointer">You have control</Chip>;
  return <Chip>Idle</Chip>;
}

interface ScreenViewerProps {
  screenId: string;
  className?: string;
  /** Hint shown under the screen while recording a demonstration. */
  teaching?: boolean;
}

/**
 * Live computer view. Paints binary frames from `/ws/screens/:id`, shows who is in control, and — only while the
 * human holds control — forwards mouse, wheel, touch, keyboard and committed text as input events.
 * Mount with `key={screenId}` so switching screens starts from a clean state.
 */
export function ScreenViewer({ screenId, className, teaching }: ScreenViewerProps) {
  const { createScreenSocket, store } = useServices();
  const screen = useSelector((s) => s.screens[screenId]);
  const botName = useSelector((s) => (screen ? s.bots[screen.botId]?.name : undefined));

  const [frame, setFrame] = useState<Size | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [status, setStatus] = useState<SocketStatus>('connecting');
  const [ended, setEnded] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const keyboardRef = useRef<HTMLInputElement>(null);
  const socketRef = useRef<ScreenSocket | null>(null);
  const frameRef = useRef<Size | null>(null);
  const controlRef = useRef(false);
  const lastMove = useRef(-Infinity);
  const decoding = useRef(false);
  const queued = useRef<ArrayBuffer | null>(null);
  const backspaceSeen = useRef(false);

  const controller: ScreenController = screen?.controller ?? 'idle';
  const inControl = controller === 'human';
  const metaSize = screen ? { width: screen.width, height: screen.height } : null;
  const size = frame ?? metaSize;

  useEffect(() => {
    controlRef.current = inControl;
    frameRef.current = size;
  });

  const sendInput = useCallback((event: HumanInputEvent): void => {
    if (!controlRef.current) return;
    socketRef.current?.send({ type: 'input', event });
  }, []);

  const toFrame = useCallback((point: Point): Point | null => {
    const canvas = canvasRef.current;
    const target = frameRef.current;
    if (!canvas || !target) return null;
    return toFrameCoords(point, canvas.getBoundingClientRect(), target);
  }, []);

  const paint = useCallback(async (data: ArrayBuffer): Promise<void> => {
    queued.current = data;
    if (decoding.current) return;
    decoding.current = true;
    try {
      while (queued.current) {
        const next = queued.current;
        queued.current = null;
        const canvas = canvasRef.current;
        if (!canvas) break;
        const decoded = await decodeImage(new Blob([next], { type: sniffImageMime(new Uint8Array(next, 0, Math.min(4, next.byteLength))) }));
        if (!decoded) continue;
        if (canvas.width !== decoded.width || canvas.height !== decoded.height) {
          canvas.width = decoded.width;
          canvas.height = decoded.height;
          // Input mapping must use the new size immediately, not after the next render.
          frameRef.current = { width: decoded.width, height: decoded.height };
          setFrame((prev) => (prev && prev.width === decoded.width && prev.height === decoded.height ? prev : { width: decoded.width, height: decoded.height }));
        }
        canvas.getContext('2d')?.drawImage(decoded.source, 0, 0);
        decoded.release();
        setHasFrame(true);
      }
    } finally {
      decoding.current = false;
    }
  }, []);

  // Socket lifecycle.
  useEffect(() => {
    const socket = createScreenSocket(
      screenId,
      {
        onMeta: (meta) => setFrame((prev) => prev ?? { width: meta.width, height: meta.height }),
        onControl: (next) =>
          store.setState((s) => {
            const current = s.screens[screenId];
            return current && current.controller !== next ? upsertScreen(s, { ...current, controller: next }) : s;
          }),
        onEnded: () => setEnded(true),
        onError: setProblem,
        onFrame: (data) => void paint(data),
        onStatus: setStatus,
      },
      { mode: 'watch' },
    );
    socketRef.current = socket;
    return () => {
      socket.close();
      socketRef.current = null;
    };
  }, [screenId, createScreenSocket, store, paint]);

  useEffect(() => {
    socketRef.current?.setMode(inControl ? 'control' : 'watch');
  }, [inControl]);

  // Wheel and touch need non-passive listeners so the page does not scroll while controlling.
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      if (!controlRef.current) return;
      event.preventDefault();
      const at = toFrame({ x: event.clientX, y: event.clientY });
      if (!at) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
      sendInput({ type: 'mouse', action: 'wheel', ...at, deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
    };
    const gestures = new TouchGestures((gesture) => {
      const at = toFrame(gesture.at);
      if (!at) return;
      if (gesture.type === 'tap') sendInput({ type: 'mouse', action: 'click', ...at, button: 'left' });
      else if (gesture.type === 'longpress') sendInput({ type: 'mouse', action: 'contextmenu', ...at, button: 'right' });
      else sendInput({ type: 'mouse', action: 'wheel', ...at, deltaX: invert(gesture.dx), deltaY: invert(gesture.dy) });
    });
    const points = (event: TouchEvent): Point[] => Array.from(event.touches, (t) => ({ x: t.clientX, y: t.clientY }));
    const onTouchStart = (event: TouchEvent): void => {
      if (!controlRef.current) return;
      event.preventDefault();
      gestures.touchStart(points(event));
    };
    const onTouchMove = (event: TouchEvent): void => {
      if (!controlRef.current) return;
      event.preventDefault();
      gestures.touchMove(points(event));
    };
    const onTouchEnd = (event: TouchEvent): void => {
      if (!controlRef.current) return;
      event.preventDefault();
      gestures.touchEnd(event.touches.length);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: false });
    el.addEventListener('touchcancel', onTouchEnd, { passive: false });
    return () => {
      gestures.cancel();
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [toFrame, sendInput]);

  // Some mobile keyboards delete with no keydown: `beforeinput` is the only signal.
  useEffect(() => {
    const input = keyboardRef.current;
    if (!input) return;
    const onBeforeInput = (event: Event): void => {
      const { inputType } = event as InputEvent;
      if (inputType !== 'deleteContentBackward' || input.value) return;
      if (backspaceSeen.current) {
        backspaceSeen.current = false;
        return;
      }
      sendInput({ type: 'key', action: 'press', key: 'Backspace', code: 'Backspace' });
    };
    input.addEventListener('beforeinput', onBeforeInput);
    return () => input.removeEventListener('beforeinput', onBeforeInput);
  }, [sendInput]);

  const onMouseMove = (event: MouseEvent): void => {
    if (!inControl) return;
    const now = performance.now();
    if (now - lastMove.current < MOVE_INTERVAL_MS) return;
    lastMove.current = now;
    const at = toFrame({ x: event.clientX, y: event.clientY });
    if (at) sendInput({ type: 'mouse', action: 'move', ...at });
  };

  const onMouseButton = (action: 'down' | 'up', event: MouseEvent): void => {
    if (!inControl) return;
    event.preventDefault();
    const at = toFrame({ x: event.clientX, y: event.clientY });
    if (action === 'down' && globalThis.matchMedia?.('(pointer: fine)').matches) keyboardRef.current?.focus({ preventScroll: true });
    if (at) sendInput({ type: 'mouse', action, ...at, button: BUTTONS[event.button] ?? 'left' });
  };

  // Keyboard: printable characters arrive as committed text (IME, mobile, paste); everything else as key presses.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (!inControl) return;
    backspaceSeen.current = false;
    const native = event.nativeEvent;
    if (native.isComposing || event.key === 'Process' || event.key === 'Unidentified') return;
    if (event.key === 'Escape' && event.shiftKey) {
      event.preventDefault();
      event.currentTarget.blur();
      return;
    }
    if (MODIFIER_KEYS.has(event.key)) return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === 'v') return; // the paste event carries the text
    if (event.key.length === 1 && !mod) return; // typed text comes through the input event
    event.preventDefault();
    backspaceSeen.current = event.key === 'Backspace';
    const modifiers: ('Alt' | 'Control' | 'Meta' | 'Shift')[] = [];
    if (event.altKey) modifiers.push('Alt');
    if (event.ctrlKey) modifiers.push('Control');
    if (event.metaKey) modifiers.push('Meta');
    if (event.shiftKey && event.key.length > 1) modifiers.push('Shift');
    sendInput({ type: 'key', action: 'press', key: event.key, code: event.code || undefined, modifiers: modifiers.length ? modifiers : undefined });
  };

  const commitText = (target: HTMLInputElement, text: string): void => {
    target.value = '';
    if (text) sendInput({ type: 'text', text });
  };

  const onInput = (event: ChangeEvent<HTMLInputElement>): void => {
    if ((event.nativeEvent as InputEvent).isComposing) return;
    commitText(event.currentTarget, event.currentTarget.value);
  };

  const onCompositionEnd = (event: CompositionEvent<HTMLInputElement>): void => commitText(event.currentTarget, event.data);

  const onPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    if (!inControl) return;
    event.preventDefault();
    const text = event.clipboardData.getData('text');
    if (text) sendInput({ type: 'text', text });
  };

  const focusKeyboard = (): void => keyboardRef.current?.focus({ preventScroll: true });
  const focusFineKeyboard = (): void => {
    if (globalThis.matchMedia?.('(pointer: fine)').matches) focusKeyboard();
  };

  if (!screen) {
    return (
      <div className={cx('viewer', className)}>
        <div className="viewer__placeholder viewer__placeholder--solo">This screen isn’t available anymore.</div>
      </div>
    );
  }

  const aspect = size ? `${size.width} / ${size.height}` : '8 / 5';

  return (
    <div className={cx('viewer', className)} data-control={inControl ? 'human' : controller}>
      <div className="viewer__bar">
        <ControllerBadge controller={controller} botName={botName} />
        <span className="viewer__url truncate" title={screen.url}>
          {screen.title ? `${screen.title} · ` : ''}
          {screen.url ? hostOf(screen.url) : screen.label}
        </span>
        {status === 'reconnecting' || status === 'connecting' ? <Chip tone="warn">{status === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</Chip> : null}
      </div>

      <div className={cx('viewer__stage', inControl && 'is-control')}>
        <div
          ref={surfaceRef}
          className="viewer__surface"
          style={{ aspectRatio: aspect, '--screen-aspect': size ? size.width / size.height : 8 / 5, touchAction: inControl ? 'none' : 'pan-y' } as CSSProperties}
          role={inControl ? 'application' : undefined}
          aria-label={inControl ? 'Computer screen. You have control.' : undefined}
          data-testid="screen-surface"
          onMouseMove={onMouseMove}
          onMouseDown={(event) => onMouseButton('down', event)}
          onMouseUp={(event) => onMouseButton('up', event)}
          onContextMenu={(event) => {
            if (inControl) event.preventDefault();
          }}
        >
          <canvas
            ref={canvasRef}
            className="viewer__canvas"
            width={size?.width ?? 800}
            height={size?.height ?? 500}
            role="img"
            aria-label={`Live view of ${screen.label}${screen.url ? `, showing ${hostOf(screen.url)}` : ''}`}
          />
          <input
            ref={keyboardRef}
            className="viewer__kbd"
            type="text"
            aria-label="Keyboard input for the computer"
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            tabIndex={inControl ? 0 : -1}
            onKeyDown={onKeyDown}
            onChange={onInput}
            onCompositionEnd={onCompositionEnd}
            onPaste={onPaste}
          />
          {!hasFrame && !ended && !problem ? (
            <div className="viewer__placeholder" role="status">
              <span className="spinner" aria-hidden="true" /> Connecting to the screen…
            </div>
          ) : null}
          {ended ? <div className="viewer__placeholder viewer__placeholder--over">This screen has ended.</div> : null}
          {problem ? <div className="viewer__placeholder viewer__placeholder--over">{problem}</div> : null}
        </div>
      </div>

      <div className="viewer__controls">
        <ControlBar screenId={screenId} teaching={teaching} onTookControl={focusFineKeyboard} onShowKeyboard={focusKeyboard} />
      </div>
    </div>
  );
}

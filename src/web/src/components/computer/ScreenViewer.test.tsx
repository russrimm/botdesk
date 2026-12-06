// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HumanInputEvent, ScreenController } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scout, screen as screenState, takeover } from '../../../test/fixtures';
import { byId, renderApp, type AppRender, type FakeHandlers, type FakeScreenSocket } from '../../../test/helpers';
import type { AppState } from '../../store/state';
import { ScreenViewer } from './ScreenViewer';

const TAKE = 'POST /api/screens/:screenId/take-control' as const;
const RELEASE = 'POST /api/screens/:screenId/release-control' as const;
const DONE = 'POST /api/takeovers/:takeoverId/done' as const;

const RECT = { left: 100, top: 50, width: 400, height: 250, right: 500, bottom: 300, x: 100, y: 50 };

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...RECT, toJSON: () => RECT } as DOMRect);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface Harness extends AppRender {
  socket: FakeScreenSocket;
  surface: HTMLElement;
  keyboard: HTMLInputElement;
  inputs: () => HumanInputEvent[];
}

function setup(controller: ScreenController = 'human', extra: { handlers?: FakeHandlers; state?: Partial<AppState> } = {}): Harness {
  const view = renderApp(<ScreenViewer screenId="scr_scout" />, {
    state: { bots: byId([scout]), screens: byId([screenState({ controller })]), ...extra.state },
    handlers: extra.handlers,
  });
  const socket = view.screenSockets[0];
  if (!socket) throw new Error('The viewer did not open a screen socket');
  return {
    ...view,
    socket,
    surface: screen.getByTestId('screen-surface'),
    keyboard: screen.getByLabelText('Keyboard input for the computer') as HTMLInputElement,
    inputs: () => socket.sent.flatMap((m) => (m.type === 'input' ? [m.event] : [])),
  };
}

function touch(el: HTMLElement, type: 'touchstart' | 'touchmove' | 'touchend', points: { x: number; y: number }[]): boolean {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: points.map((p) => ({ clientX: p.x, clientY: p.y })) });
  return el.dispatchEvent(event);
}

describe('ScreenViewer connection', () => {
  it('opens the screen socket for its screen and starts in watch mode', () => {
    const { socket } = setup('agent');
    expect(socket.screenId).toBe('scr_scout');
    expect(socket.options?.mode).toBe('watch');
    expect(socket.modes).toEqual(['watch']);
  });

  it('closes the socket on unmount', () => {
    const { socket, unmount } = setup('agent');
    unmount();
    expect(socket.closed).toBe(true);
  });

  it('shows who is in control and the page being viewed', () => {
    setup('agent');
    expect(screen.getByText('Scout is working')).toBeTruthy();
    expect(screen.getByText(/Shop · shop\.example\.com/)).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Live view of Scout’s screen, showing shop.example.com' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/Connecting to the screen/);
  });

  it('reflects control changes pushed over the socket', () => {
    const { socket } = setup('agent');
    act(() => socket.handlers.onControl?.('human'));
    expect(screen.getByText('You have control')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'I’m done' })).toBeTruthy();
    expect(socket.modes).toEqual(['watch', 'control']);
    act(() => socket.handlers.onControl?.('idle'));
    expect(screen.getByText('Idle')).toBeTruthy();
    expect(socket.modes).toEqual(['watch', 'control', 'watch']);
  });

  it('shows reconnecting, ended and error states', () => {
    const { socket } = setup('agent');
    act(() => socket.handlers.onStatus?.('reconnecting'));
    expect(screen.getByText('Reconnecting…')).toBeTruthy();
    act(() => socket.handlers.onError?.('The screen is busy.'));
    expect(screen.getByText('The screen is busy.')).toBeTruthy();
    act(() => socket.handlers.onEnded?.());
    expect(screen.getByText('This screen has ended.')).toBeTruthy();
  });

  it('says so when the screen is gone', () => {
    renderApp(<ScreenViewer screenId="missing" />, { state: { bots: byId([scout]) } });
    expect(screen.getByText('This screen isn’t available anymore.')).toBeTruthy();
  });
});

describe('ScreenViewer frames', () => {
  it('paints frames and uses the decoded frame size as the coordinate space', async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never);
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1000, height: 625, close: vi.fn() })));
    const { socket, surface, inputs } = setup('human');
    act(() => socket.handlers.onFrame?.(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).buffer));
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText(/Connecting to the screen/)).toBeNull());
    const canvas = screen.getByRole('img', { name: /Live view/ }) as HTMLCanvasElement;
    expect([canvas.width, canvas.height]).toEqual([1000, 625]);
    fireEvent.mouseDown(surface, { clientX: 300, clientY: 175, button: 0 });
    expect(inputs()).toEqual([{ type: 'mouse', action: 'down', x: 500, y: 312, button: 'left' }]);
  });

  it('uses the size from the socket meta before the first frame arrives', () => {
    const { socket, surface, inputs } = setup('human');
    act(() => socket.handlers.onMeta?.({ type: 'meta', screenId: 'scr_scout', width: 1024, height: 768, controller: 'human', label: 'x' }));
    fireEvent.mouseDown(surface, { clientX: 300, clientY: 175, button: 0 });
    expect(inputs()).toEqual([{ type: 'mouse', action: 'down', x: 512, y: 384, button: 'left' }]);
  });
});

describe('ScreenViewer input while you have control', () => {
  it('maps mouse positions from the displayed canvas to frame coordinates', () => {
    const { surface, inputs } = setup('human');
    fireEvent.mouseDown(surface, { clientX: 300, clientY: 175, button: 0 });
    fireEvent.mouseUp(surface, { clientX: 300, clientY: 175, button: 0 });
    fireEvent.mouseDown(surface, { clientX: 100, clientY: 50, button: 0 });
    fireEvent.mouseDown(surface, { clientX: 500, clientY: 300, button: 0 });
    fireEvent.mouseDown(surface, { clientX: 9999, clientY: -40, button: 0 });
    expect(inputs()).toEqual([
      { type: 'mouse', action: 'down', x: 400, y: 250, button: 'left' },
      { type: 'mouse', action: 'up', x: 400, y: 250, button: 'left' },
      { type: 'mouse', action: 'down', x: 0, y: 0, button: 'left' },
      { type: 'mouse', action: 'down', x: 799, y: 499, button: 'left' },
      { type: 'mouse', action: 'down', x: 799, y: 0, button: 'left' },
    ]);
  });

  it('maps middle and right buttons and suppresses the browser context menu', () => {
    const { surface, inputs } = setup('human');
    fireEvent.mouseDown(surface, { clientX: 300, clientY: 175, button: 1 });
    fireEvent.mouseDown(surface, { clientX: 300, clientY: 175, button: 2 });
    expect(inputs().map((e) => (e.type === 'mouse' ? e.button : null))).toEqual(['middle', 'right']);
    expect(fireEvent.contextMenu(surface)).toBe(false);
  });

  it('throttles pointer moves', () => {
    const now = vi.spyOn(performance, 'now');
    const { surface, inputs } = setup('human');
    now.mockReturnValue(1000);
    fireEvent.mouseMove(surface, { clientX: 120, clientY: 60 });
    now.mockReturnValue(1010);
    fireEvent.mouseMove(surface, { clientX: 130, clientY: 70 });
    now.mockReturnValue(1030);
    fireEvent.mouseMove(surface, { clientX: 140, clientY: 80 });
    expect(inputs()).toEqual([
      { type: 'mouse', action: 'move', x: 40, y: 20 },
      { type: 'mouse', action: 'move', x: 80, y: 60 },
    ]);
  });

  it('forwards wheel scrolling (lines are converted to pixels) without scrolling the page', () => {
    const { surface, inputs } = setup('human');
    const notPrevented = fireEvent.wheel(surface, { clientX: 300, clientY: 175, deltaX: 5, deltaY: 120 });
    expect(notPrevented).toBe(false);
    fireEvent.wheel(surface, { clientX: 300, clientY: 175, deltaY: 3, deltaMode: 1 });
    expect(inputs()).toEqual([
      { type: 'mouse', action: 'wheel', x: 400, y: 250, deltaX: 5, deltaY: 120 },
      { type: 'mouse', action: 'wheel', x: 400, y: 250, deltaX: 0, deltaY: 48 },
    ]);
  });

  it('sends typed characters as text and named keys as key presses', async () => {
    const user = userEvent.setup();
    const { keyboard, inputs } = setup('human');
    keyboard.focus();
    await user.keyboard('hi{Enter}{Backspace}{ArrowLeft}');
    expect(inputs()).toEqual([
      { type: 'text', text: 'h' },
      { type: 'text', text: 'i' },
      { type: 'key', action: 'press', key: 'Enter', code: 'Enter' },
      { type: 'key', action: 'press', key: 'Backspace', code: 'Backspace' },
      { type: 'key', action: 'press', key: 'ArrowLeft', code: 'ArrowLeft' },
    ]);
    expect(keyboard.value).toBe('');
  });

  it('sends shortcuts with modifiers and ignores bare modifier presses', async () => {
    const user = userEvent.setup();
    const { keyboard, inputs } = setup('human');
    keyboard.focus();
    await user.keyboard('{Control>}a{/Control}{Shift>}{Tab}{/Shift}');
    expect(inputs()).toEqual([
      { type: 'key', action: 'press', key: 'a', code: 'KeyA', modifiers: ['Control'] },
      { type: 'key', action: 'press', key: 'Tab', code: 'Tab', modifiers: ['Shift'] },
    ]);
  });

  it('sends pasted text once (not as a key press) and committed IME text', () => {
    const { keyboard, inputs } = setup('human');
    keyboard.focus();
    fireEvent.keyDown(keyboard, { key: 'v', code: 'KeyV', ctrlKey: true });
    fireEvent.paste(keyboard, { clipboardData: { getData: () => 'pasted text' } });
    fireEvent.compositionEnd(keyboard, { data: 'こんにちは' });
    expect(inputs()).toEqual([
      { type: 'text', text: 'pasted text' },
      { type: 'text', text: 'こんにちは' },
    ]);
  });

  it('lets Shift+Esc leave the keyboard without sending anything', async () => {
    const user = userEvent.setup();
    const { keyboard, inputs } = setup('human');
    keyboard.focus();
    expect(document.activeElement).toBe(keyboard);
    await user.keyboard('{Shift>}{Escape}{/Shift}');
    expect(document.activeElement).not.toBe(keyboard);
    expect(inputs()).toEqual([]);
  });

  it('turns taps into clicks, long-presses into right clicks and two-finger drags into scrolling', () => {
    vi.useFakeTimers();
    try {
      const { surface, inputs } = setup('human');
      expect(touch(surface, 'touchstart', [{ x: 300, y: 175 }])).toBe(false);
      touch(surface, 'touchend', []);
      touch(surface, 'touchstart', [{ x: 300, y: 175 }]);
      vi.advanceTimersByTime(600);
      touch(surface, 'touchend', []);
      touch(surface, 'touchstart', [{ x: 250, y: 150 }, { x: 350, y: 150 }]);
      touch(surface, 'touchmove', [{ x: 250, y: 120 }, { x: 350, y: 120 }]);
      touch(surface, 'touchend', []);
      expect(inputs()).toEqual([
        { type: 'mouse', action: 'click', x: 400, y: 250, button: 'left' },
        { type: 'mouse', action: 'contextmenu', x: 400, y: 250, button: 'right' },
        { type: 'mouse', action: 'wheel', x: 400, y: 140, deltaX: 0, deltaY: 30 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ScreenViewer ignores input when you do not have control', () => {
  it.each(['agent', 'idle'] as const)('sends nothing while the controller is %s', async (controller) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { surface, keyboard, inputs } = setup(controller);
      fireEvent.mouseDown(surface, { clientX: 300, clientY: 175, button: 0 });
      fireEvent.mouseMove(surface, { clientX: 310, clientY: 180 });
      fireEvent.mouseUp(surface, { clientX: 300, clientY: 175, button: 0 });
      expect(fireEvent.wheel(surface, { clientX: 300, clientY: 175, deltaY: 100 })).toBe(true);
      fireEvent.keyDown(keyboard, { key: 'Enter', code: 'Enter' });
      fireEvent.change(keyboard, { target: { value: 'abc' } });
      fireEvent.paste(keyboard, { clipboardData: { getData: () => 'secret' } });
      fireEvent.compositionEnd(keyboard, { data: 'x' });
      expect(touch(surface, 'touchstart', [{ x: 300, y: 175 }])).toBe(true);
      touch(surface, 'touchend', []);
      vi.advanceTimersByTime(1000);
      expect(inputs()).toEqual([]);
      expect(surface.getAttribute('role')).toBeNull();
      expect(keyboard.tabIndex).toBe(-1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('describes who has the screen and offers Take control', () => {
    setup('agent');
    expect(screen.getByText(/Scout is using this screen\. Take control to step in/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Take control' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'I’m done' })).toBeNull();
  });
});

describe('Take control and I’m done', () => {
  it('takes control through the API, then forwards input; releasing stops forwarding', async () => {
    const user = userEvent.setup();
    const view = setup('idle', {
      handlers: {
        [TAKE]: () => ({ screen: screenState({ controller: 'human' }) }),
        [RELEASE]: () => ({ screen: screenState({ controller: 'idle' }) }),
      },
    });
    expect(screen.getByText(/Nobody is using this screen right now/)).toBeTruthy();
    fireEvent.mouseDown(view.surface, { clientX: 300, clientY: 175, button: 0 });
    expect(view.inputs()).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Take control' }));
    expect(view.callsTo(TAKE)).toHaveLength(1);
    expect(view.callsTo(TAKE)[0]?.params).toEqual({ screenId: 'scr_scout' });
    expect(await screen.findByRole('button', { name: 'I’m done' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'You are controlling this screen' })).toBeTruthy();
    expect(view.surface.getAttribute('role')).toBe('application');
    expect(view.socket.modes).toEqual(['watch', 'control']);

    fireEvent.mouseDown(view.surface, { clientX: 300, clientY: 175, button: 0 });
    expect(view.inputs()).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'I’m done' }));
    expect(view.callsTo(RELEASE)).toHaveLength(1);
    expect(view.callsTo(DONE)).toHaveLength(0);
    expect(await screen.findByRole('button', { name: 'Take control' })).toBeTruthy();
    fireEvent.mouseDown(view.surface, { clientX: 300, clientY: 175, button: 0 });
    expect(view.inputs()).toHaveLength(1);
    expect(view.socket.modes).toEqual(['watch', 'control', 'watch']);
  });

  it('finishes the active take-over (with the optional note) instead of just releasing', async () => {
    const user = userEvent.setup();
    const view = setup('human', {
      state: { takeovers: byId([takeover({ status: 'active' })]) },
      handlers: { [DONE]: () => ({ takeover: takeover({ status: 'done' }) }) },
    });
    await user.type(screen.getByRole('textbox', { name: 'Note for your Bot' }), 'Signed in and solved the CAPTCHA');
    await user.click(screen.getByRole('button', { name: 'I’m done' }));
    expect(view.callsTo(DONE)).toHaveLength(1);
    expect(view.callsTo(DONE)[0]?.params).toEqual({ takeoverId: 'take_1' });
    expect(view.callsTo(DONE)[0]?.body).toEqual({ note: 'Signed in and solved the CAPTCHA' });
    expect(view.callsTo(RELEASE)).toHaveLength(0);
  });

  it('keeps the I’m done bar and shows an error toast when the call fails', async () => {
    const user = userEvent.setup();
    setup('human', { handlers: { [RELEASE]: () => Promise.reject(new Error('Nope')) } });
    await user.click(screen.getByRole('button', { name: 'I’m done' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Nope');
    expect(screen.getByRole('button', { name: 'I’m done' })).toBeTruthy();
  });
});

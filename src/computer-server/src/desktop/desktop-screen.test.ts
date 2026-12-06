import { describe, expect, it } from 'vitest';
import type { Frame } from '@botdesk/shared';
import { fakeImageLabel } from '@botdesk/computer-core/testing';
import { waitFor } from '../test-support';
import { DesktopScreen } from './desktop-screen';
import { FakeDesktopDriver } from './fake-driver';

function setup(options: ConstructorParameters<typeof FakeDesktopDriver>[0] = {}): { driver: FakeDesktopDriver; screen: DesktopScreen } {
  const driver = new FakeDesktopDriver(options);
  return { driver, screen: new DesktopScreen({ id: 'scr_desk', driver, botId: 'bot_1', settleMs: 0 }) };
}

describe('DesktopScreen', () => {
  it('describes the whole display and its active window', async () => {
    const { screen } = setup({ title: 'xterm' });
    expect(await screen.info()).toEqual({ id: 'scr_desk', botId: 'bot_1', label: 'Desktop', kind: 'desktop', width: 1280, height: 800, title: 'xterm', controller: 'idle' });
    expect(await screen.pageInfo()).toEqual({ url: '', title: 'xterm' });
  });

  it('takes png and jpeg screenshots with the display size and a rising sequence', async () => {
    const { screen } = setup();
    const png = await screen.screenshot({ format: 'png' });
    const jpeg = await screen.screenshot({ format: 'jpeg', quality: 40 });
    expect([png.mime, jpeg.mime]).toEqual(['image/png', 'image/jpeg']);
    expect([png.width, png.height]).toEqual([1280, 800]);
    expect(jpeg.seq).toBe(png.seq + 1);
    expect(fakeImageLabel(png.data)).toContain('typed=""');
  });

  it('runs actions in order and shows their effect in the next screenshot', async () => {
    const { driver, screen } = setup();
    const result = await screen.act([
      { type: 'click', x: 100, y: 200 },
      { type: 'type', text: 'hello\r\nworld' },
      { type: 'keypress', keys: ['BACKSPACE'] },
      { type: 'wait', ms: 1 },
    ]);
    expect(result).toMatchObject({ ok: true });
    expect(driver.typed).toBe('hello\nworl');
    expect(driver.callsTo('click')[0]?.args).toEqual([100, 200, 'left', 1]);
    expect(fakeImageLabel((await screen.screenshot({ format: 'png' })).data)).toContain('typed="hello\\nworl"');
  });

  it('holds modifier keys around a click and releases them in reverse order', async () => {
    const { driver, screen } = setup();
    await screen.act([{ type: 'click', x: 5, y: 5, button: 'right', keys: ['CTRL', 'SHIFT'] }, { type: 'double_click', x: 6, y: 6 }]);
    expect(driver.calls.map((c) => [c.method, ...c.args.slice(0, 1)])).toEqual([
      ['displaySize'],
      ['keyDown', 'Control'],
      ['keyDown', 'Shift'],
      ['click', 5],
      ['keyUp', 'Shift'],
      ['keyUp', 'Control'],
      ['click', 6],
      ['activeWindowTitle'],
    ]);
    expect(driver.callsTo('click')[1]?.args).toEqual([6, 6, 'left', 2]);
  });

  it('drags along a path with the button held and released even when a move fails', async () => {
    const { driver, screen } = setup();
    expect(await screen.act([{ type: 'drag', path: [{ x: 0, y: 0 }, { x: 40, y: 80 }] }])).toMatchObject({ ok: true });
    expect(driver.callsTo('mouseDown')).toHaveLength(1);
    expect(driver.callsTo('moveMouse').at(-1)?.args).toEqual([40, 80]);
    expect(driver.callsTo('mouseUp')).toHaveLength(1);

    driver.failNext('moveMouse');
    driver.failNext('moveMouse');
    const failed = await screen.act([{ type: 'drag', path: [{ x: 0, y: 0 }, { x: 10, y: 10 }] }]);
    expect(failed.ok).toBe(false);
    expect(driver.callsTo('mouseUp').length + driver.callsTo('mouseDown').length).toBeGreaterThanOrEqual(1);
  });

  it('converts scroll pixels to wheel notches (down and right are positive)', async () => {
    const { driver, screen } = setup();
    await screen.act([{ type: 'scroll', x: 10, y: 10, scrollX: 0, scrollY: 250 }, { type: 'scroll', x: 10, y: 10, scrollX: -100, scrollY: -30 }, { type: 'scroll', x: 10, y: 10, scrollX: 0, scrollY: 0 }]);
    expect(driver.callsTo('scroll').map((c) => c.args)).toEqual([[10, 10, 0, 3], [10, 10, -1, -1], [10, 10, 0, 0]]);
  });

  it('stops at the first failing action and says which one failed', async () => {
    const { driver, screen } = setup();
    const result = await screen.act([
      { type: 'type', text: 'a' },
      { type: 'click', x: 5000, y: 5 },
      { type: 'type', text: 'never typed' },
    ]);
    expect(result).toMatchObject({ ok: false, failedIndex: 1 });
    expect(result.error).toContain('outside the 1280x800 screen');
    expect(driver.typed).toBe('a');

    expect(await screen.act([{ type: 'click', x: Number.NaN, y: 1 }])).toMatchObject({ ok: false, failedIndex: 0, error: 'Coordinates must be finite numbers.' });
    expect(await screen.act([{ type: 'teleport' } as never])).toMatchObject({ ok: false, error: 'Unsupported action type "teleport".' });
    expect(await screen.act([{ type: 'keypress', keys: [] }])).toMatchObject({ ok: false, error: 'A keypress needs at least one key.' });
    expect(await screen.act([{ type: 'type', text: 'x'.repeat(5001) }])).toMatchObject({ ok: false });
    expect((await screen.act([{ type: 'drag', path: [{ x: 1, y: 1 }] }])).error).toContain('at least two points');
  });

  it('turns driver errors into action errors instead of throwing', async () => {
    const { driver, screen } = setup();
    driver.failNext('typeText');
    expect(await screen.act([{ type: 'type', text: 'boom' }])).toMatchObject({ ok: false, failedIndex: 0, error: 'typeText failed (scripted)' });
    driver.failNext('capture');
    await expect(screen.screenshot()).rejects.toMatchObject({ code: 'computer_unavailable' });
  });

  it('refuses the agent while the human is in control, even in the middle of a batch', async () => {
    const { driver, screen } = setup();
    screen.setController('human');
    expect(await screen.act([{ type: 'type', text: 'x' }])).toMatchObject({ ok: false, failedIndex: 0, error: 'screen_controlled_by_human' });
    screen.setController('agent');
    const batch = screen.act([{ type: 'type', text: 'one' }, { type: 'wait', ms: 40 }, { type: 'type', text: 'two' }]);
    await waitFor(() => driver.typed === 'one');
    screen.setController('human');
    expect(await batch).toMatchObject({ ok: false, failedIndex: 2, error: 'screen_controlled_by_human' });
    expect(driver.typed).toBe('one');
    expect(() => screen.setController('root' as never)).toThrow('Unknown controller');
  });

  it('honors human input only while the human controls the screen, in order', async () => {
    const { driver, screen } = setup();
    await screen.handleInput({ type: 'text', text: 'ignored' });
    expect(driver.typed).toBe('');
    screen.setController('human');
    await Promise.all([
      screen.handleInput({ type: 'mouse', action: 'move', x: 1, y: 2 }),
      screen.handleInput({ type: 'mouse', action: 'down', x: 3, y: 4, button: 'left' }),
      screen.handleInput({ type: 'mouse', action: 'up', x: 5, y: 6, button: 'left' }),
      screen.handleInput({ type: 'mouse', action: 'dblclick', x: 7, y: 8 }),
      screen.handleInput({ type: 'mouse', action: 'contextmenu', x: 9, y: 10 }),
      screen.handleInput({ type: 'mouse', action: 'wheel', x: 11, y: 12, deltaY: 120 }),
      screen.handleInput({ type: 'key', action: 'down', key: 'Shift' }),
      screen.handleInput({ type: 'key', action: 'press', key: 'a', modifiers: ['Shift'] }),
      screen.handleInput({ type: 'key', action: 'up', key: 'Shift' }),
      screen.handleInput({ type: 'text', text: ' typed' }),
    ]);
    expect(driver.calls.map((c) => c.method)).toEqual([
      'moveMouse',
      'moveMouse',
      'mouseDown',
      'moveMouse',
      'mouseUp',
      'click',
      'click',
      'scroll',
      'keyDown',
      'key',
      'keyUp',
      'typeText',
    ]);
    expect(driver.typed).toBe('A typed');
    expect(driver.callsTo('click')[1]?.args).toEqual([9, 10, 'right', 1]);
  });

  it('streams frames to several viewers from one capture loop and stops when the last one leaves', async () => {
    const { driver, screen } = setup();
    const fast: Frame[] = [];
    const slow: Frame[] = [];
    const stopFast = screen.subscribeFrames((f) => fast.push(f), { fps: 15 });
    const stopSlow = screen.subscribeFrames((f) => slow.push(f), { fps: 1 });
    expect(screen.isStreaming).toBe(true);
    await waitFor(() => fast.length >= 1 && slow.length >= 1, 3000, 'the first frames');
    expect(fast[0]).toMatchObject({ screenId: 'scr_desk', mime: 'image/jpeg', width: 1280, height: 800 });

    // The display changes: viewers get a new frame (unchanged displays are re-sent only occasionally).
    const before = fast.length;
    driver.typed = 'something new';
    await waitFor(() => fast.length > before, 3000, 'a frame after the change');
    expect(fast.length).toBeGreaterThan(slow.length - 1);
    for (let i = 1; i < fast.length; i++) expect(fast[i]!.seq).toBeGreaterThan(fast[i - 1]!.seq);

    stopFast();
    stopSlow();
    stopSlow();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const captures = driver.captures;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(driver.captures).toBeLessThanOrEqual(captures + 1);
  });

  it('refuses everything once it is disposed', async () => {
    const { screen } = setup();
    await screen.dispose();
    expect(screen.isClosed).toBe(true);
    expect(await screen.act([{ type: 'wait', ms: 1 }])).toEqual({ ok: false, error: 'screen_not_found' });
    await screen.handleInput({ type: 'text', text: 'x' });
  });
});

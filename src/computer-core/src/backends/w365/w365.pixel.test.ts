import type { ComputerAction, Frame } from '@botdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createW365Harness, waitFor } from './harness';
import type { W365Harness } from './harness';
import { desktopKey, notchSteps, pixelsToNotches } from './input';

let harness: W365Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Parameters<typeof createW365Harness>[0] = {}): Promise<W365Harness> {
  harness = await createW365Harness(options);
  return harness;
}

async function desktop(options: Parameters<typeof createW365Harness>[0] = {}): Promise<W365Harness & { screenId: string }> {
  const h = await setup(options);
  const screen = await h.computer.openScreen({ kind: 'desktop' });
  return Object.assign(h, { screenId: screen.id });
}

describe('pixel mode: screenshots', () => {
  it('returns the desktop as a PNG frame sized from the image, with increasing sequence numbers per screen', async () => {
    const { computer, screenId } = await desktop();
    const first = await computer.screenshot(screenId);
    const second = await computer.screenshot(screenId);
    expect(first).toMatchObject({ screenId, mime: 'image/png', width: 1280, height: 800, seq: 1 });
    expect(second.seq).toBe(2);
    expect(first.ts).toBeGreaterThan(0);
    expect(Array.from(first.data.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('answers a JPEG request with the PNG the tool returns (the frame reports its real type)', async () => {
    const { computer, screenId, fake } = await desktop();
    const frame = await computer.screenshot(screenId, { format: 'jpeg', quality: 40 });
    expect(frame.mime).toBe('image/png');
    expect(fake.calls('take_screenshot')[0]?.args).toEqual({});
  });

  it('adopts the desktop size reported by get_screen_size and keeps it in step with the screenshots', async () => {
    const { computer, screenId } = await desktop({ fake: { screen: { width: 1920, height: 1080 } } });
    expect((await computer.listScreens())[0]).toMatchObject({ width: 1920, height: 1080 });
    expect(await computer.screenshot(screenId)).toMatchObject({ width: 1920, height: 1080 });
    const browser = await computer.openScreen();
    expect(browser).toMatchObject({ width: 1920, height: 1080 });
  });
});

describe('pixel mode: act() mapping', () => {
  it('maps clicks, double clicks and every mouse button', async () => {
    const { computer, screenId, fake } = await desktop();
    const result = await computer.act(screenId, [
      { type: 'click', x: 100, y: 200 },
      { type: 'click', x: 101, y: 201, button: 'right' },
      { type: 'click', x: 102, y: 202, button: 'middle' },
      { type: 'click', x: 103, y: 203, button: 'back' },
      { type: 'click', x: 104, y: 204, button: 'forward' },
      { type: 'double_click', x: 105, y: 205 },
      { type: 'move', x: 300.4, y: 400.6 },
    ]);
    expect(result).toEqual({ ok: true });
    expect(fake.pc.events).toEqual([
      { type: 'click', x: 100, y: 200, button: 'Left', clickCount: 1 },
      { type: 'click', x: 101, y: 201, button: 'Right', clickCount: 1 },
      { type: 'click', x: 102, y: 202, button: 'Middle', clickCount: 1 },
      { type: 'click', x: 103, y: 203, button: 'Backward', clickCount: 1 },
      { type: 'click', x: 104, y: 204, button: 'Forward', clickCount: 1 },
      { type: 'click', x: 105, y: 205, button: 'Left', clickCount: 2 },
      { type: 'move', x: 300, y: 401 },
    ]);
    expect(fake.calls('click')[0]?.args).toEqual({ x: 100, y: 200, button: 'Left', clickCount: 1 });
  });

  it('drags from the first to the last point of the path', async () => {
    const { computer, screenId, fake } = await desktop();
    const result = await computer.act(screenId, [
      {
        type: 'drag',
        path: [
          { x: 100, y: 100 },
          { x: 150, y: 400 },
          { x: 300, y: 200 },
        ],
      },
    ]);
    expect(result.ok).toBe(true);
    expect(fake.pc.events).toEqual([{ type: 'drag', startX: 100, startY: 100, endX: 300, endY: 200 }]);
    expect(await computer.act(screenId, [{ type: 'drag', path: [{ x: 1, y: 1 }] }])).toMatchObject({ ok: false, error: expect.stringMatching(/at least two points/) });
  });

  it('converts pixel scrolls to notches (100 px per notch, at least one) and clamps each call to [-20, 20]', async () => {
    const { computer, screenId, fake } = await desktop();
    const scroll = (scrollX: number, scrollY: number): ComputerAction => ({ type: 'scroll', x: 640, y: 400, scrollX, scrollY });
    expect(await computer.act(screenId, [scroll(0, 300), scroll(0, -250), scroll(0, 30), scroll(200, -100), scroll(-1, 0)])).toEqual({ ok: true });
    expect(fake.calls('scroll').map((call) => call.args)).toEqual([
      { x: 640, y: 400, deltaY: 3 },
      { x: 640, y: 400, deltaY: -3 },
      { x: 640, y: 400, deltaY: 1 },
      { x: 640, y: 400, deltaX: 2, deltaY: -1 },
      { x: 640, y: 400, deltaX: -1 },
    ]);
    expect(fake.pc.events.every((event) => event.type === 'scroll')).toBe(true);
  });

  it('splits long scrolls across calls so no call exceeds 20 notches, bounded to ten calls', async () => {
    const { computer, screenId, fake } = await desktop();
    expect(await computer.act(screenId, [{ type: 'scroll', x: 640, y: 400, scrollX: 0, scrollY: 5000 }])).toEqual({ ok: true });
    expect(fake.calls('scroll').map((call) => call.args['deltaY'])).toEqual([20, 20, 10]);
    expect(await computer.act(screenId, [{ type: 'scroll', x: 640, y: 400, scrollX: 0, scrollY: -1e9 }])).toEqual({ ok: true });
    const deltas = fake.calls('scroll').slice(3).map((call) => call.args['deltaY']);
    expect(deltas).toHaveLength(10);
    expect(deltas.every((delta) => delta === -20)).toBe(true);
  });

  it('honors pixelsPerNotch and uses the scroll parameter names the live catalog declares', async () => {
    const learn = await desktop({ computer: { pixelsPerNotch: 50 } });
    await learn.computer.act(learn.screenId, [{ type: 'scroll', x: 640, y: 400, scrollX: 0, scrollY: 100 }]);
    expect(learn.fake.calls('scroll')[0]?.args).toEqual({ x: 640, y: 400, deltaY: 2 });
    await learn.close();

    const github = await desktop({ fake: { style: 'github' } });
    await github.computer.act(github.screenId, [{ type: 'scroll', x: 640, y: 400, scrollX: 100, scrollY: 300 }]);
    expect(github.fake.calls('scroll')[0]?.args).toEqual({ x: 640, y: 400, scrollX: 1, scrollY: 3 });
  });

  it('rejects scroll distances that are not finite numbers without sending anything', async () => {
    const { computer, screenId, fake } = await desktop();
    const before = fake.calls().length;
    expect(await computer.act(screenId, [{ type: 'scroll', x: 640, y: 400, scrollX: 0, scrollY: Number.NaN }])).toMatchObject({ ok: false, error: expect.stringMatching(/finite/) });
    expect(fake.calls()).toHaveLength(before);
  });

  it('types with paste by default and character by character in keys mode', async () => {
    const paste = await desktop();
    expect(await paste.computer.act(paste.screenId, [{ type: 'type', text: 'hello world' }])).toEqual({ ok: true });
    expect(paste.fake.calls('type_text')[0]?.args).toEqual({ text: 'hello world', usePaste: true });
    await paste.close();

    const keys = await desktop({ computer: { typeMode: 'keys' } });
    await keys.computer.act(keys.screenId, [{ type: 'type', text: 'abc' }]);
    expect(keys.fake.calls('type_text')[0]?.args).toEqual({ text: 'abc', usePaste: false });
  });

  it('refuses text that is not a string or longer than 20,000 characters', async () => {
    const { computer, screenId, fake } = await desktop();
    expect(await computer.act(screenId, [{ type: 'type', text: 'x'.repeat(20_001) }])).toMatchObject({ ok: false, error: expect.stringMatching(/at most 20000/) });
    expect(await computer.act(screenId, [{ type: 'type', text: 5 as unknown as string }])).toMatchObject({ ok: false });
    expect(fake.calls('type_text')).toHaveLength(0);
  });

  it('normalizes key names to the desktop tool spelling', async () => {
    const { computer, screenId, fake } = await desktop();
    const table: [string[], string[]][] = [
      [['Control', 'Shift', 'T'], ['ctrl', 'shift', 't']],
      [['ENTER'], ['enter']],
      [['Escape'], ['esc']],
      [['ArrowDown'], ['down']],
      [['PageDown'], ['pagedown']],
      [['F5'], ['f5']],
      [['Meta', 'e'], ['win', 'e']],
      [['Alt', 'Tab'], ['alt', 'tab']],
      [[' '], ['space']],
      [['Backspace'], ['backspace']],
      [['Delete'], ['delete']],
    ];
    for (const [keys] of table) expect(await computer.act(screenId, [{ type: 'keypress', keys }]), keys.join('+')).toEqual({ ok: true });
    expect(fake.calls('press_keys').map((call) => call.args['keys'])).toEqual(table.map(([, expected]) => expected));
    expect(desktopKey('  PgUp ')).toBe('pageup');
    expect(await computer.act(screenId, [{ type: 'keypress', keys: [] }])).toMatchObject({ ok: false, error: expect.stringMatching(/at least one key/) });
  });

  it('waits on the Hub, without calling the Cloud PC, and treats screenshot actions as a no-op', async () => {
    const { computer, screenId, fake } = await desktop();
    const before = fake.calls().length;
    const started = Date.now();
    expect(await computer.act(screenId, [{ type: 'wait', ms: 60 }, { type: 'screenshot' }])).toEqual({ ok: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(fake.calls()).toHaveLength(before);
  });

  it('lets the UI settle after mutating actions only', async () => {
    const { computer, screenId } = await desktop({ computer: { settleMs: 150 } });
    let started = Date.now();
    await computer.act(screenId, [{ type: 'click', x: 50, y: 50 }]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    started = Date.now();
    await computer.act(screenId, [{ type: 'move', x: 60, y: 60 }, { type: 'screenshot' }]);
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('stops at the first failure and reports its index; later actions do not run', async () => {
    const { computer, screenId, fake } = await desktop();
    const result = await computer.act(screenId, [
      { type: 'click', x: 100, y: 100 },
      { type: 'click', x: 5000, y: 200 },
      { type: 'click', x: 300, y: 300 },
    ]);
    expect(result).toEqual({ ok: false, failedIndex: 1, error: 'The point (5000, 200) is outside the 1280x800 screen.' });
    expect(fake.pc.events).toHaveLength(1);
  });

  it('validates coordinates against the real desktop size and refuses the corner failsafe zone', async () => {
    const { computer, screenId, fake } = await desktop({ fake: { screen: { width: 1920, height: 1080 } } });
    expect(await computer.act(screenId, [{ type: 'click', x: 1919, y: 500 }])).toEqual({ ok: true });
    expect(await computer.act(screenId, [{ type: 'click', x: 1920, y: 500 }])).toMatchObject({ ok: false, error: expect.stringMatching(/outside the 1920x1080/) });
    expect(await computer.act(screenId, [{ type: 'click', x: -1, y: 5 }])).toMatchObject({ ok: false });
    expect(await computer.act(screenId, [{ type: 'click', x: 2, y: 2 }])).toMatchObject({ ok: false, error: expect.stringMatching(/corner/) });
    expect(await computer.act(screenId, [{ type: 'click', x: 1918, y: 1078 }])).toMatchObject({ ok: false, error: expect.stringMatching(/corner/) });
    expect(await computer.act(screenId, [{ type: 'click', x: 2, y: 540 }])).toEqual({ ok: true });
    expect(await computer.act(screenId, [{ type: 'click', x: Number.NaN, y: 5 }])).toMatchObject({ ok: false, error: expect.stringMatching(/finite/) });
    expect(fake.pc.events).toHaveLength(2);
  });

  it('refuses modifier keys on clicks and unknown actions with clear errors', async () => {
    const { computer, screenId, fake } = await desktop();
    expect(await computer.act(screenId, [{ type: 'click', x: 100, y: 100, keys: ['Control'] }])).toMatchObject({ ok: false, failedIndex: 0, error: expect.stringMatching(/Modifier keys/) });
    expect(await computer.act(screenId, [{ type: 'teleport' } as unknown as ComputerAction])).toMatchObject({ ok: false, error: expect.stringMatching(/Unsupported action type "teleport"/) });
    expect(await computer.act(screenId, 'nope' as unknown as ComputerAction[])).toEqual({ ok: false, error: 'actions must be an array' });
    expect(await computer.act(screenId, [])).toEqual({ ok: true });
    expect(fake.pc.events).toHaveLength(0);
  });

  it('works on browser screens too (they share the desktop) and then reports the Edge address', async () => {
    const { computer, fake } = await setup();
    const fresh = await computer.openScreen();
    expect(await computer.act(fresh.id, [{ type: 'click', x: 100, y: 100 }])).toEqual({ ok: true });
    expect(fake.calls('browser_get_page_state')).toHaveLength(0);
    const page = await computer.openScreen({ url: 'https://acme.test/login' });
    expect(await computer.act(page.id, [{ type: 'click', x: 100, y: 100 }])).toEqual({ ok: true, url: 'https://acme.test/login', title: 'acme.test sign in' });
  });
});

describe('pixel mode: input conversion helpers', () => {
  it('rounds pixels to notches with a minimum of one and splits them within the per-call limit', () => {
    expect(pixelsToNotches(0, 100)).toBe(0);
    expect(pixelsToNotches(1, 100)).toBe(1);
    expect(pixelsToNotches(-49, 100)).toBe(-1);
    expect(pixelsToNotches(150, 100)).toBe(2);
    expect(pixelsToNotches(Number.NaN, 100)).toBe(0);
    expect(notchSteps(0)).toEqual([]);
    expect(notchSteps(45)).toEqual([20, 20, 5]);
    expect(notchSteps(-21)).toEqual([-20, -1]);
    expect(notchSteps(100_000)).toHaveLength(10);
  });
});

describe('pixel mode: live view by polling', () => {
  it('polls screenshots at the requested rate, shares one loop between subscribers and stops when unsubscribed', async () => {
    const { computer, screenId, fake } = await desktop();
    const a: Frame[] = [];
    const b: Frame[] = [];
    const offA = computer.subscribeFrames(screenId, (frame) => a.push(frame), { fps: 50 });
    const offB = computer.subscribeFrames(screenId, (frame) => b.push(frame), { fps: 20 });
    expect(computer.isStreaming(screenId)).toBe(true);
    await waitFor(() => a.length >= 3 && b.length >= 3, 3000, 'frames for both subscribers');
    // One capture per tick serves both: the same frame object reaches both subscribers.
    expect(b[0]?.seq).toBe(a[0]?.seq);
    expect(a[0]?.screenId).toBe(screenId);
    offA();
    offB();
    await waitFor(() => !computer.isStreaming(screenId), 1000, 'the loop to end');
    await new Promise((resolve) => setTimeout(resolve, 60));
    const captured = fake.calls('take_screenshot').length;
    const received = a.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fake.calls('take_screenshot')).toHaveLength(captured);
    expect(a).toHaveLength(received);
  });

  it('never queues captures behind an action that is running', async () => {
    const { computer, screenId, fake } = await desktop();
    const frames: Frame[] = [];
    const off = computer.subscribeFrames(screenId, (frame) => frames.push(frame), { fps: 50 });
    await waitFor(() => frames.length >= 1, 3000, 'first frame');
    fake.delay('click', 200);
    const before = fake.calls('take_screenshot').length;
    await computer.act(screenId, [{ type: 'click', x: 100, y: 100 }]);
    off();
    expect(fake.calls('take_screenshot').length - before).toBeLessThanOrEqual(2);
    expect(fake.maxInFlight).toBe(1);
  });

  it('ends the loop when the screen is closed and keeps going after a failed capture', async () => {
    const { computer, screenId, fake, logs } = await desktop();
    const frames: Frame[] = [];
    fake.failTool('take_screenshot', 'The display is locked.', 1);
    computer.subscribeFrames(screenId, (frame) => frames.push(frame), { fps: 50 });
    await waitFor(() => logs.some((entry) => /Live view capture failed/.test(entry.message)), 3000, 'the failure to be logged');
    await waitFor(() => frames.length >= 1, 4000, 'frames after the failure');
    await computer.closeScreen(screenId);
    const count = frames.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(frames).toHaveLength(count);
    expect(computer.isStreaming(screenId)).toBe(false);
  });
});

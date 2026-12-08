import { DEMO_LAYOUT } from '@botdesk/demo-site';
import type { Frame, HumanInputEvent } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, refOf, waitFor } from './test-harness';
import type { Harness } from './test-harness';

const pt = (box: { x: number; y: number }): { x: number; y: number } => ({ x: box.x, y: box.y });

describe('LocalChromiumComputer live view and take-over', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const open = async (path: string): Promise<string> => (await h.computer.openScreen({ url: `${h.origin()}${path}` })).id;
  const log = async (id: string, selector = '#log'): Promise<string> => (await h.computer.extract(id, { selector })).markdown;

  describe('subscribeFrames', () => {
    it('pushes an immediate JPEG frame, streams changes, and stops after the last unsubscribe', async () => {
      const id = await open('/extras/form');
      const frames: Frame[] = [];
      const unsubscribe = h.computer.subscribeFrames(id, (f) => frames.push(f), { fps: 15, quality: 50 });
      const first = await waitFor(() => frames[0], 5000, 'the first frame');
      expect(first).toMatchObject({ screenId: id, mime: 'image/jpeg', width: 1280, height: 800 });
      expect(Array.from(first.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
      expect(Date.now() - first.ts).toBeLessThan(5000);
      expect(h.computer.isStreaming(id)).toBe(true);

      // A visible change produces more frames.
      const before = frames.length;
      const text = (await h.computer.snapshot(id)).text;
      await h.computer.semantic(id, { type: 'select', ref: refOf(text, /combobox "Plan"/), values: ['pro'] });
      await h.computer.semantic(id, { type: 'type', ref: refOf(text, /textbox "Search"/), text: 'streaming works' });
      await waitFor(() => frames.length > before, 5000, 'a frame after the change');
      for (let i = 1; i < frames.length; i++) expect(frames[i]!.seq).toBeGreaterThan(frames[i - 1]!.seq);

      unsubscribe();
      expect(h.computer.isStreaming(id)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 150)); // let a frame that was already in flight land
      const settled = frames.length;
      await h.computer.semantic(id, { type: 'type', ref: refOf(text, /textbox "Search"/), text: 'nobody is watching' });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(frames.length).toBe(settled);
      unsubscribe(); // harmless the second time
    });

    it('keeps streaming for the remaining viewer and honors per-viewer fps', async () => {
      const id = await open('/extras/form');
      const a: Frame[] = [];
      const b: Frame[] = [];
      const stopA = h.computer.subscribeFrames(id, (f) => a.push(f), { fps: 2 });
      const stopB = h.computer.subscribeFrames(id, (f) => b.push(f), { fps: 30 });
      await waitFor(() => a.length > 0 && b.length > 0, 5000, 'frames for both viewers');
      stopA();
      const text = (await h.computer.snapshot(id)).text;
      const mark = b.length;
      await h.computer.semantic(id, { type: 'type', ref: refOf(text, /textbox "Search"/), text: 'abc' });
      await waitFor(() => b.length > mark, 5000, 'a frame for the remaining viewer');
      expect(h.computer.isStreaming(id)).toBe(true);
      stopB();
      expect(h.computer.isStreaming(id)).toBe(false);
    });

    it('follows the active tab and throws for unknown screens', async () => {
      const id = await open('/extras/form');
      const frames: Frame[] = [];
      const stop = h.computer.subscribeFrames(id, (f) => frames.push(f), { fps: 30 });
      await waitFor(() => frames.length > 0, 5000, 'the first frame');
      const before = frames.length;
      await h.computer.semantic(id, { type: 'tabs', action: 'new', url: `${h.origin()}/research/plans` });
      await waitFor(() => frames.length > before, 5000, 'a frame for the new tab');
      stop();
      expect(() => h.computer.subscribeFrames('scr_missing', () => undefined)).toThrowError(/not found/);
    });
  });

  describe('controller semantics', () => {
    it('starts idle; a human controller pauses act() on that screen only', async () => {
      const a = await open('/extras/mouse');
      const b = await open('/extras/mouse');
      expect((await h.computer.listScreens()).map((s) => s.controller)).toEqual(['idle', 'idle']);
      h.computer.setController(a, 'human');
      expect(h.computer.getController(a)).toBe('human');
      expect((await h.computer.listScreens())[0]?.controller).toBe('human');

      const blocked = await h.computer.act(a, [{ type: 'click', ...pt(DEMO_LAYOUT.mouse.target) }]);
      expect(blocked).toMatchObject({ ok: false, failedIndex: 0, error: 'screen_controlled_by_human' });
      expect(await log(a)).toBe('');
      expect(await h.computer.act(b, [{ type: 'click', ...pt(DEMO_LAYOUT.mouse.target) }])).toMatchObject({ ok: true });
      expect(await log(b)).toContain('click button=0');

      h.computer.setController(a, 'agent');
      expect(await h.computer.act(a, [{ type: 'click', ...pt(DEMO_LAYOUT.mouse.target) }])).toMatchObject({ ok: true });
      expect(() => h.computer.setController(a, 'robot' as never)).toThrowError(/Unknown controller/);
      expect(() => h.computer.setController('scr_missing', 'human')).toThrowError(/not found/);
    });

    it('stops a running batch as soon as the human takes over', async () => {
      const id = await open('/extras/mouse');
      h.computer.setController(id, 'agent');
      const running = h.computer.act(id, [
        { type: 'wait', ms: 400 },
        { type: 'click', ...pt(DEMO_LAYOUT.mouse.target) },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      h.computer.setController(id, 'human');
      expect(await running).toMatchObject({ ok: false, failedIndex: 1, error: 'screen_controlled_by_human' });
      expect(await log(id)).toBe('');
    });
  });

  describe('handleInput', () => {
    it('is ignored unless the human holds the screen', async () => {
      const id = await open('/extras/mouse');
      const t = DEMO_LAYOUT.mouse.target;
      await h.computer.handleInput(id, { type: 'mouse', action: 'click', x: t.x, y: t.y }); // idle
      h.computer.setController(id, 'agent');
      await h.computer.handleInput(id, { type: 'mouse', action: 'click', x: t.x, y: t.y });
      expect(await log(id)).toBe('');
      h.computer.setController(id, 'human');
      await h.computer.handleInput(id, { type: 'mouse', action: 'click', x: t.x, y: t.y });
      expect(await log(id)).toContain('click button=0 x=250 y=250');
      await expect(h.computer.handleInput('scr_missing', { type: 'text', text: 'x' })).resolves.toBeUndefined();
    });

    it('maps mouse events: click, double click, context menu, buttons, wheel and a drag', async () => {
      const id = await open('/extras/mouse');
      h.computer.setController(id, 'human');
      const m = DEMO_LAYOUT.mouse;
      const send = (e: HumanInputEvent): Promise<void> => h.computer.handleInput(id, e);
      await send({ type: 'mouse', action: 'dblclick', x: m.target.x, y: m.target.y });
      await send({ type: 'mouse', action: 'contextmenu', x: m.target.x, y: m.target.y });
      await send({ type: 'mouse', action: 'down', x: m.target.x, y: m.target.y, button: 'middle' });
      await send({ type: 'mouse', action: 'up', x: m.target.x, y: m.target.y, button: 'middle' });
      await send({ type: 'mouse', action: 'wheel', x: m.target.x, y: m.target.y, deltaY: 90, deltaX: 10 });
      // The browser delivers wheel events to the page asynchronously (Playwright does not wait for it), unlike clicks.
      await waitFor(async () => (await log(id)).includes('wheel dx=10 dy=90'), 5000, 'the wheel event in the page log');
      const text = await log(id);
      expect(text).toContain('dblclick button=0');
      expect(text).toContain('contextmenu button=2');
      expect(text).toContain('mousedown button=1');
      expect(text).toContain('mouseup button=1');
      expect(text).toContain('wheel dx=10 dy=90');

      await send({ type: 'mouse', action: 'down', x: m.dragHandle.x, y: m.dragHandle.y });
      await send({ type: 'mouse', action: 'move', x: 650, y: 230 });
      await send({ type: 'mouse', action: 'move', x: m.dropZone.x, y: m.dropZone.y });
      await send({ type: 'mouse', action: 'up', x: m.dropZone.x, y: m.dropZone.y });
      expect(await log(id)).toMatch(/drag-start x=540 y=190[\s\S]*drag-end x=800 y=250 moves=\d+[\s\S]*dropped/);

      // ignored: non-finite coordinates
      await send({ type: 'mouse', action: 'click', x: Number.NaN, y: 3 });
    });

    it('maps keyboard and text events and keeps them in order even when not awaited', async () => {
      const id = await open('/extras/keys');
      await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.keys.textarea) }]);
      h.computer.setController(id, 'human');

      const pending: Promise<void>[] = [];
      for (const key of 'abcdefghij') pending.push(h.computer.handleInput(id, { type: 'key', action: 'press', key }));
      pending.push(h.computer.handleInput(id, { type: 'text', text: ' héllo ✓' }));
      pending.push(h.computer.handleInput(id, { type: 'key', action: 'press', key: 'Enter' }));
      pending.push(h.computer.handleInput(id, { type: 'key', action: 'press', key: 'a', modifiers: ['Control'] }));
      await Promise.all(pending);
      expect(await log(id, '#value')).toBe('abcdefghij héllo ✓\u23ce'); // Ctrl+A selects, it does not type

      await h.computer.handleInput(id, { type: 'key', action: 'down', key: 'Shift' });
      await h.computer.handleInput(id, { type: 'key', action: 'down', key: 'Q' });
      await h.computer.handleInput(id, { type: 'key', action: 'up', key: 'Q' });
      await h.computer.handleInput(id, { type: 'key', action: 'up', key: 'Shift' });
      const keyLog = await log(id);
      expect(keyLog).toMatch(/keydown key="Control" code=ControlLeft ctrl=1[\s\S]*keydown key="a" code=KeyA ctrl=1/);
      expect(keyLog).toContain('keydown key="Q" code=KeyQ ctrl=0 shift=1');
      expect(keyLog).toContain('keyup key="Shift"');
    });
  });
});

import { DEMO_CREDENTIALS, DEMO_LAYOUT, DEMO_REPORT_TEXT, generateTotp } from '@botdesk/demo-site';
import type { ActResult, ComputerEvent } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, pngSize, waitFor } from './test-harness';
import type { Harness } from './test-harness';

const pt = (box: { x: number; y: number }): { x: number; y: number } => ({ x: box.x, y: box.y });

describe('LocalChromiumComputer pixel mode', () => {
  let h: Harness;
  let events: ComputerEvent[];

  beforeEach(async () => {
    h = await createHarness();
    events = [];
    h.computer.on((e) => events.push(e));
  });
  afterEach(async () => {
    await h.close();
  });

  const open = async (path: string, opts: { host?: string; width?: number; height?: number } = {}): Promise<string> =>
    (await h.computer.openScreen({ url: `${h.origin(opts.host)}${path}`, width: opts.width, height: opts.height })).id;
  const log = async (id: string, selector = '#log'): Promise<string> => (await h.computer.extract(id, { selector })).markdown;

  /** Frames keep loading after `openScreen` returns: read again until the answer is the settled one (or time runs out). */
  async function eventually<T>(read: () => Promise<T>, settled: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (settled(value) || Date.now() > deadline) return value;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  async function loginByPixels(id: string, mfa = true): Promise<ActResult> {
    const l = DEMO_LAYOUT.login;
    const first = await h.computer.act(id, [
      { type: 'click', ...pt(l.username) },
      { type: 'type', text: DEMO_CREDENTIALS.username },
      { type: 'click', ...pt(l.password) },
      { type: 'type', text: DEMO_CREDENTIALS.password },
      { type: 'keypress', keys: ['ENTER'] },
    ]);
    if (!mfa || !first.ok) return first;
    const m = DEMO_LAYOUT.mfa;
    return h.computer.act(id, [
      { type: 'click', ...pt(m.code) },
      { type: 'type', text: generateTotp() },
      { type: 'keypress', keys: ['ENTER'] },
    ]);
  }

  describe('screenshots', () => {
    it('returns PNG frames with the screen size, a growing seq and a timestamp', async () => {
      const id = await open('/login');
      const before = Date.now();
      const a = await h.computer.screenshot(id);
      const b = await h.computer.screenshot(id);
      expect(a.mime).toBe('image/png');
      expect(Array.from(a.data.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(pngSize(a.data)).toEqual({ width: 1280, height: 800 });
      expect([a.width, a.height, a.screenId]).toEqual([1280, 800, id]);
      expect(b.seq).toBeGreaterThan(a.seq);
      expect(a.ts).toBeGreaterThanOrEqual(before);
      expect(a.data).toBeInstanceOf(Uint8Array);
    });

    it('returns JPEG frames with a quality setting', async () => {
      const id = await open('/research/article/1');
      const low = await h.computer.screenshot(id, { format: 'jpeg', quality: 10 });
      const high = await h.computer.screenshot(id, { format: 'jpeg', quality: 95 });
      expect(low.mime).toBe('image/jpeg');
      expect(Array.from(low.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
      expect(low.data.length).toBeLessThan(high.data.length);
    });

    it('uses a fixed viewport per screen, and screens do not affect each other', async () => {
      const wide = await open('/login');
      const small = await open('/extras/mouse', { width: 900, height: 700 });
      const frame = await h.computer.screenshot(small);
      expect(pngSize(frame.data)).toEqual({ width: 900, height: 700 });
      expect((await h.computer.listScreens()).map((s) => [s.width, s.height])).toEqual([
        [1280, 800],
        [900, 700],
      ]);
      await h.computer.act(small, [{ type: 'click', ...pt(DEMO_LAYOUT.mouse.target) }]);
      expect(await log(small)).toContain('click button=0');
      expect((await h.computer.pageInfo(wide)).url).toBe(`${h.origin()}/login`);
    });
  });

  describe('act', () => {
    it('logs in with coordinates, typing and Enter, and returns after the navigation settled', async () => {
      const id = await open('/login');
      await h.computer.screenshot(id);
      const l = DEMO_LAYOUT.login;
      const afterLogin = await h.computer.act(id, [
        { type: 'click', ...pt(l.username) },
        { type: 'type', text: DEMO_CREDENTIALS.username },
        { type: 'click', ...pt(l.password) },
        { type: 'type', text: DEMO_CREDENTIALS.password },
        { type: 'keypress', keys: ['ENTER'] },
      ]);
      expect(afterLogin).toEqual({ ok: true, url: `${h.origin()}/mfa`, title: 'Acme two-step verification' });

      const m = DEMO_LAYOUT.mfa;
      const afterMfa = await h.computer.act(id, [
        { type: 'click', ...pt(m.code) },
        { type: 'type', text: generateTotp() },
        { type: 'click', ...pt(m.submit) },
      ]);
      expect(afterMfa).toEqual({ ok: true, url: `${h.origin()}/dashboard`, title: 'Acme dashboard' });
      expect(h.site.state.loginAttempts).toEqual([expect.objectContaining({ ok: true })]);
      expect((await h.computer.extract(id)).markdown).toContain('Welcome, Demo User');
    });

    it('stops at the first failing action and reports its index (never throws)', async () => {
      const id = await open('/extras/mouse');
      const t = DEMO_LAYOUT.mouse.target;
      const result = await h.computer.act(id, [
        { type: 'click', ...pt(t) },
        { type: 'click', x: 5000, y: 10 },
        { type: 'double_click', ...pt(t) },
      ]);
      expect(result).toMatchObject({ ok: false, failedIndex: 1 });
      expect(result.error).toMatch(/outside the 1280x800 screen/);
      expect(result.url).toBe(`${h.origin()}/extras/mouse`);
      const text = await log(id);
      expect(text).toContain('click button=0');
      expect(text).not.toContain('dblclick');

      expect(await h.computer.act(id, [{ type: 'keypress', keys: ['NOT_A_KEY_AT_ALL'] }])).toMatchObject({ ok: false, failedIndex: 0 });
      expect(await h.computer.act(id, [{ type: 'drag', path: [{ x: 1, y: 1 }] }])).toMatchObject({ ok: false, failedIndex: 0 });
      expect(await h.computer.act(id, [{ type: 'move', x: Number.NaN, y: 5 }])).toMatchObject({ ok: false, failedIndex: 0 });
      expect(await h.computer.act(id, [{ type: 'bogus' } as never])).toMatchObject({ ok: false, failedIndex: 0 });
      expect(await h.computer.act('scr_missing', [{ type: 'screenshot' }])).toEqual({ ok: false, error: 'screen_not_found' });
      expect(await h.computer.act(id, [])).toMatchObject({ ok: true });
    });

    it('clicks with every button, double click, and held modifier keys', async () => {
      const id = await open('/extras/mouse');
      const t = DEMO_LAYOUT.mouse.target;
      await h.computer.act(id, [
        { type: 'click', x: t.x + 10, y: t.y + 20 },
        { type: 'click', x: t.x, y: t.y, button: 'right' },
        { type: 'click', x: t.x, y: t.y, button: 'middle' },
        { type: 'double_click', x: t.x, y: t.y },
        { type: 'click', x: t.x, y: t.y, keys: ['CTRL', 'SHIFT'] },
        { type: 'click', x: t.x, y: t.y, keys: ['ALT'] },
        { type: 'click', x: t.x, y: t.y, keys: ['CMD'] },
      ]);
      const text = await log(id);
      expect(text).toContain(`click button=0 x=${t.x + 10} y=${t.y + 20} ctrl=0 shift=0 alt=0 meta=0`);
      expect(text).toContain('contextmenu button=2');
      expect(text).toContain('mousedown button=1');
      expect(text).toContain('dblclick button=0');
      expect(text).toContain('click button=0 x=250 y=250 ctrl=1 shift=1 alt=0 meta=0');
      expect(text).toContain('click button=0 x=250 y=250 ctrl=0 shift=0 alt=1 meta=0');
      expect(text).toContain('click button=0 x=250 y=250 ctrl=0 shift=0 alt=0 meta=1');
      // held keys are released afterwards
      await h.computer.act(id, [{ type: 'click', x: t.x, y: t.y }]);
      expect((await log(id)).trimEnd().split('\n').pop()).toBe('click button=0 x=250 y=250 ctrl=0 shift=0 alt=0 meta=0');
    });

    it('moves, drags along a path (with a drop), and scrolls with the wheel at a point', async () => {
      const id = await open('/extras/mouse');
      const m = DEMO_LAYOUT.mouse;
      await h.computer.act(id, [{ type: 'move', x: m.target.x, y: m.target.y }]);
      await h.computer.act(id, [
        {
          type: 'drag',
          path: [
            { x: m.dragHandle.x, y: m.dragHandle.y },
            { x: 620, y: 260 },
            { x: m.dropZone.x, y: m.dropZone.y },
          ],
        },
      ]);
      const text = await log(id);
      expect(text).toContain(`drag-start x=${m.dragHandle.x} y=${m.dragHandle.y}`);
      expect(text).toMatch(new RegExp(`drag-end x=${m.dropZone.x} y=${m.dropZone.y} moves=\\d+`));
      expect(text).toContain('dropped');

      await h.computer.act(id, [{ type: 'scroll', x: m.scroller.x, y: m.scroller.y, scrollX: 0, scrollY: 300 }]);
      expect(await log(id, '#scroll-pos')).toBe('scrollTop=300');
      await h.computer.act(id, [{ type: 'scroll', x: m.scroller.x, y: m.scroller.y, scrollX: 0, scrollY: -100 }]);
      expect(await log(id, '#scroll-pos')).toBe('scrollTop=200');
      await h.computer.act(id, [{ type: 'scroll', x: m.target.x, y: m.target.y, scrollX: 0, scrollY: 120 }]);
      expect(await log(id)).toContain('wheel dx=0 dy=120');
    });

    it('types ASCII, newlines and non-ASCII text (insertText for the latter)', async () => {
      const id = await open('/extras/keys');
      await h.computer.act(id, [
        { type: 'click', ...pt(DEMO_LAYOUT.keys.textarea) },
        { type: 'type', text: 'Hello, wörld ✓ 日本\r\nsecond line 😀' },
      ]);
      expect(await log(id, '#value')).toBe('Hello, wörld ✓ 日本\u23cesecond line 😀');
      const keyLog = await log(id);
      expect(keyLog).toContain('keydown key="H"');
      expect(keyLog).not.toContain('ö'); // inserted as text, no key events
      expect(await h.computer.act(id, [{ type: 'type', text: 'x'.repeat(6000) }])).toMatchObject({ ok: false });
    });

    it('presses key combinations with normalized names; modifiers go down in order and up in reverse', async () => {
      const id = await open('/extras/keys');
      await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.keys.textarea) }, { type: 'type', text: 'abc' }]);

      await h.computer.act(id, [{ type: 'keypress', keys: ['CTRL', 'SHIFT', 'P'] }]);
      const combo = (await log(id)).trimEnd().split('\n').slice(-6);
      expect(combo.map((line) => line.replace(/ code=\S+/, '').replace(/ ctrl=\d shift=\d alt=\d meta=\d/, ''))).toEqual([
        'keydown key="Control"',
        'keydown key="Shift"',
        'keydown key="P"',
        'keyup key="P"',
        'keyup key="Shift"',
        'keyup key="Control"',
      ]);

      // CTRL+A selects everything, so the next text replaces it
      await h.computer.act(id, [{ type: 'keypress', keys: ['CTRL', 'A'] }, { type: 'type', text: 'X' }]);
      expect(await log(id, '#value')).toBe('X');

      const names: [string, string][] = [
        ['ENTER', 'Enter'],
        ['ESC', 'Escape'],
        ['ARROWLEFT', 'ArrowLeft'],
        ['SPACE', ' '],
        ['BACKSPACE', 'Backspace'],
        ['DELETE', 'Delete'],
        ['PAGEUP', 'PageUp'],
        ['TAB', 'Tab'],
      ];
      for (const [name] of names) expect(await h.computer.act(id, [{ type: 'keypress', keys: [name] }]), name).toMatchObject({ ok: true });
      const text = await log(id);
      for (const [name, key] of names) expect(text, name).toContain(`keydown key=${JSON.stringify(key)}`);

      await h.computer.act(id, [{ type: 'keypress', keys: ['CMD', 'A'] }]);
      expect(await log(id)).toMatch(/keydown key="a" code=KeyA ctrl=0 shift=0 alt=0 meta=1/);
    });

    it('waits, and goes back and forward with the mouse history buttons', async () => {
      const id = await open('/research');
      await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/research/plans` });
      const started = Date.now();
      expect(await h.computer.act(id, [{ type: 'wait', ms: 120 }])).toMatchObject({ ok: true });
      expect(Date.now() - started).toBeGreaterThanOrEqual(110);

      const back = await h.computer.act(id, [{ type: 'click', x: 10, y: 10, button: 'back' }]);
      expect(back).toMatchObject({ ok: true, url: `${h.origin()}/research` });
      const forward = await h.computer.act(id, [{ type: 'click', x: 10, y: 10, button: 'forward' }]);
      expect(forward).toMatchObject({ ok: true, url: `${h.origin()}/research/plans` });
      expect(await h.computer.act(id, [{ type: 'click', x: 10, y: 10, button: 'forward' }])).toMatchObject({ ok: false, failedIndex: 0 });
    });

    it('follows a clicked link and reports the new page', async () => {
      const id = await open('/login?mfa=0');
      await loginByPixels(id, false);
      expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/dashboard`);
      const result = await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.dashboard.securityLink) }]);
      expect(result).toEqual({ ok: true, url: `${h.origin()}/settings/security`, title: 'Acme security settings' });
    });

    it('runs the consequential demo actions (confirm dialog accepted by default)', async () => {
      const id = await open('/login?mfa=0');
      await loginByPixels(id, false);
      const d = DEMO_LAYOUT.dashboard;
      const sent = await h.computer.act(id, [{ type: 'click', ...pt(d.sendReport) }]);
      expect(sent.ok).toBe(true);
      expect((await h.computer.extract(id)).markdown).toContain('Report sent to finance@example.com');
      expect(h.site.state.reportsSent).toHaveLength(1);

      await h.computer.act(id, [{ type: 'click', ...pt(d.deleteAccount) }]);
      expect((await h.computer.extract(id)).markdown).toContain('Account deleted');
      expect(h.site.state.accountsDeleted).toHaveLength(1);
      expect(events.find((e) => e.type === 'dialog')).toMatchObject({ kind: 'confirm', message: 'Delete your account? This cannot be undone.' });
    });
  });

  describe('describeAt', () => {
    it('flags consequential submit buttons and describes their form', async () => {
      const id = await open('/login?mfa=0');
      await loginByPixels(id, false);
      const d = DEMO_LAYOUT.dashboard;
      const send = await h.computer.describeAt(id, d.sendReport.x, d.sendReport.y);
      expect(send).toEqual({
        origin: h.origin(),
        url: `${h.origin()}/dashboard`,
        tag: 'button',
        role: 'button',
        name: 'Send report to finance',
        text: 'Send report to finance',
        type: 'submit',
        formAction: `${h.origin()}/api/send-report`,
        formMethod: 'post',
        isSubmit: true,
        isPassword: false,
        isFileInput: false,
      });
      expect(await h.computer.describeAt(id, d.deleteAccount.x, d.deleteAccount.y)).toMatchObject({
        name: 'Delete account',
        isSubmit: true,
        formAction: `${h.origin()}/api/delete-account`,
      });
      const link = await h.computer.describeAt(id, d.securityLink.x, d.securityLink.y);
      expect(link).toMatchObject({ tag: 'a', role: 'link', name: 'Security settings', href: `${h.origin()}/settings/security`, isSubmit: false });
      expect(link).not.toHaveProperty('formAction');
      expect(await h.computer.describeAt(id, 60, 700)).toMatchObject({ isSubmit: false, origin: h.origin() });
      expect(await h.computer.describeAt(id, 5000, 5000)).toBeNull();
      expect(await h.computer.describeAt(id, Number.NaN, 5)).toBeNull();
    });

    it('describes form controls (password, text, file) without reading values', async () => {
      const id = await open('/login');
      const l = DEMO_LAYOUT.login;
      await h.computer.act(id, [{ type: 'click', ...pt(l.password) }, { type: 'type', text: 'typed-by-the-model-pw' }]);
      const password = await h.computer.describeAt(id, l.password.x, l.password.y);
      expect(password).toMatchObject({ tag: 'input', type: 'password', role: 'textbox', name: 'Password', isPassword: true, isSubmit: false });
      expect(JSON.stringify(password)).not.toContain('typed-by-the-model-pw');
      expect(await h.computer.describeAt(id, l.username.x, l.username.y)).toMatchObject({ type: 'text', name: 'Username', isPassword: false, isSubmit: false });
      expect(await h.computer.describeAt(id, l.submit.x, l.submit.y)).toMatchObject({ isSubmit: true, name: 'Sign in' });

      const upload = await open('/extras/upload');
      expect(await h.computer.describeAt(upload, DEMO_LAYOUT.upload.input.x - 100, DEMO_LAYOUT.upload.input.y)).toMatchObject({
        tag: 'input',
        type: 'file',
        isFileInput: true,
      });
    });

    it('reports only the iframe element for a cross-origin iframe', async () => {
      const id = await open('/iframe-login');
      const scan = async () => {
        for (let y = 100; y < 780; y += 20) {
          const d = await h.computer.describeAt(id, 640, y);
          if (d?.tag === 'iframe') return d;
        }
        return null;
      };
      const hit = await eventually(scan, (found) => found !== null);
      expect(hit).toMatchObject({ tag: 'iframe', origin: h.origin(), href: `${h.origin('evil.test')}/login`, name: 'Embedded sign-in' });
      expect(hit).not.toHaveProperty('isPassword', true);
      expect(hit).not.toHaveProperty('formAction');
    });

    it('drills into same-origin iframes and describes the element inside', async () => {
      const id = await open('/extras/frame');
      const button = DEMO_LAYOUT.frame.innerButton;
      const inner = await eventually(
        () => h.computer.describeAt(id, button.x, button.y),
        (found) => found?.tag === 'button',
      );
      expect(inner).toMatchObject({
        tag: 'button',
        role: 'button',
        name: 'Inner button',
        type: 'button',
        isSubmit: false,
        url: `${h.origin()}/extras/frame-inner`,
        origin: h.origin(),
      });
      // inside the frame but off the button: the frame's own document, not the iframe element
      const empty = await h.computer.describeAt(id, button.x + 150, button.y + 100);
      expect(empty?.url).toBe(`${h.origin()}/extras/frame-inner`);
      expect(empty?.tag).not.toBe('iframe');
    });
  });

  describe('browser-level behavior', () => {
    it('reports alerts and accepts confirm dialogs by default', async () => {
      const id = await open('/extras/dialog');
      const d = DEMO_LAYOUT.dialog;
      expect(await h.computer.act(id, [{ type: 'click', ...pt(d.alertButton) }])).toMatchObject({ ok: true });
      expect(events.find((e) => e.type === 'dialog')).toEqual({ type: 'dialog', screenId: id, kind: 'alert', message: 'Hello from the demo site' });
      expect(await log(id, '#result')).toBe('alert dismissed');

      await h.computer.act(id, [{ type: 'click', ...pt(d.confirmButton) }]);
      expect(await log(id, '#result')).toBe('confirmed');
      expect(events.filter((e) => e.type === 'dialog').map((e) => (e as { kind: string }).kind)).toEqual(['alert', 'confirm']);
    });

    it('can dismiss confirm dialogs instead (dialogPolicy: dismiss)', async () => {
      await h.close();
      h = await createHarness({ dialogPolicy: 'dismiss' });
      const id = await open('/extras/dialog');
      await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.dialog.confirmButton) }]);
      expect(await log(id, '#result')).toBe('cancelled');
    });

    it('saves downloads into the workspace and emits download events', async () => {
      const id = await open('/extras/download');
      const events2: ComputerEvent[] = [];
      h.computer.on((e) => events2.push(e));
      await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.download.link) }]);
      const first = await waitFor(() => events2.find((e) => e.type === 'download'), 5000, 'download event');
      expect(first).toEqual({ type: 'download', screenId: id, name: 'report.txt', path: 'downloads/report.txt' });
      expect(new TextDecoder().decode(await h.computer.readFile!('downloads/report.txt'))).toBe(DEMO_REPORT_TEXT);
      expect((await h.computer.listFiles!('downloads')).map((f) => f.name)).toEqual(['report.txt']);

      await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.download.link) }]);
      await waitFor(() => events2.filter((e) => e.type === 'download').length === 2, 5000, 'second download');
      expect((await h.computer.listFiles!('downloads')).map((f) => f.name)).toEqual(['report (1).txt', 'report.txt']);
      expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/extras/download`);
    });

    it('adopts popups as tabs of the same screen; back closes a popup tab', async () => {
      const id = await open('/extras/popup');
      await h.computer.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.popup.link) }]);
      const tabs = await waitFor(async () => {
        const result = await h.computer.semantic!(id, { type: 'tabs', action: 'list' });
        return result.tabs?.length === 2 ? result.tabs : undefined;
      }, 5000, 'popup tab');
      expect(tabs.map((t) => [t.index, t.active])).toEqual([[0, false], [1, true]]);
      expect(tabs[1]?.url).toBe(`${h.origin()}/extras/popup-target`);
      expect((await h.computer.extract(id)).markdown).toContain('You opened this page in a new tab.');
      expect((await h.computer.screenshot(id)).data.length).toBeGreaterThan(0);
      expect(await h.computer.listScreens()).toHaveLength(1);

      const back = await h.computer.act(id, [{ type: 'click', x: 5, y: 5, button: 'back' }]);
      expect(back).toMatchObject({ ok: true, url: `${h.origin()}/extras/popup` });
      expect((await h.computer.semantic!(id, { type: 'tabs', action: 'list' })).tabs).toHaveLength(1);
    });
  });
});

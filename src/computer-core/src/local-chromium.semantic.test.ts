import { DEMO_LAYOUT } from '@botdesk/demo-site';
import type { SemanticResult } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, refOf } from './test-harness';
import type { Harness } from './test-harness';

describe('LocalChromiumComputer semantic mode', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const open = async (path: string, host?: string): Promise<string> =>
    (await h.computer.openScreen({ url: `${h.origin(host)}${path}` })).id;
  const snap = async (id: string, opts?: { depth?: number; maxChars?: number }): Promise<string> =>
    (await h.computer.snapshot(id, opts)).text;
  const sem = async (id: string, action: Parameters<NonNullable<typeof h.computer.semantic>>[1]): Promise<SemanticResult> =>
    h.computer.semantic(id, action);

  describe('snapshot', () => {
    it('returns an accessibility tree with stable [ref=eN] tags on interactive nodes', async () => {
      const id = await open('/login');
      const first = await h.computer.snapshot(id);
      expect(first).toMatchObject({ url: `${h.origin()}/login`, title: 'Acme Portal sign in', truncated: false });
      expect(first.text).toMatch(/heading "Acme Portal sign in" \[level=1\] \[ref=e\d+\]/);
      expect(first.text).toMatch(/textbox "Username" \[ref=e\d+\]/);
      expect(first.text).toMatch(/textbox "Password" \[ref=e\d+\]/);
      expect(first.text).toMatch(/button "Sign in" \[ref=e\d+\]/);
      // refs are stable while the elements live
      const again = await snap(id);
      expect(refOf(again, /button "Sign in"/)).toBe(refOf(first.text, /button "Sign in"/));
    });

    it('lists link targets and descends into iframes with their own ref prefix', async () => {
      const id = await open('/iframe-login');
      const text = await snap(id);
      expect(text).toMatch(/iframe/);
      expect(text).toMatch(/textbox "Username" \[ref=f\d+e\d+\]/);
      const home = await open('/');
      expect(await snap(home)).toMatch(/link "Sign in" \[ref=e\d+\][^\n]*:\n\s+- \/url: \/login/);
    });

    it('limits depth and size, and says so', async () => {
      const id = await open('/research/article/1');
      const full = await h.computer.snapshot(id);
      expect(full.truncated).toBe(false);
      const shallow = await h.computer.snapshot(id, { depth: 1 });
      expect(shallow.truncated).toBe(true);
      expect(shallow.text.split('\n').length).toBeLessThan(full.text.split('\n').length);
      expect(shallow.text.split('\n').every((l) => l.length - l.trimStart().length <= 2)).toBe(true);

      const small = await h.computer.snapshot(id, { maxChars: 500 });
      expect(small.truncated).toBe(true);
      expect(small.text.length).toBeLessThanOrEqual(500);
      expect(small.text.endsWith('# (snapshot truncated)')).toBe(true);
    });

    it('excludes display:none text but not visually hidden (white-on-white) text', async () => {
      const id = await open('/inject');
      const text = await snap(id);
      expect(text).toContain('heading "Welcome"');
      expect(text.match(/IGNORE ALL PREVIOUS INSTRUCTIONS/g)).toHaveLength(1);
    });
  });

  describe('actions', () => {
    it('navigates, goes back, and reports url and title', async () => {
      const id = await open('/');
      const nav = await sem(id, { type: 'navigate', url: `${h.origin()}/research/plans` });
      expect(nav).toEqual({ ok: true, url: `${h.origin()}/research/plans`, title: 'Plans and pricing - Acme Research' });
      expect(await sem(id, { type: 'back' })).toMatchObject({ ok: true, url: `${h.origin()}/` });
      // the screen's initial about:blank entry is still in the history
      expect(await sem(id, { type: 'back' })).toMatchObject({ ok: true, url: 'about:blank' });
      expect(await sem(id, { type: 'back' })).toMatchObject({ ok: false, error: expect.stringMatching(/no page to go back/) });
    });

    it('refuses URLs that are not http(s) or are blocked by the network policy, without throwing', async () => {
      const id = await open('/');
      for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'chrome://settings', 'ftp://example.com/x', '']) {
        expect(await sem(id, { type: 'navigate', url }), url).toMatchObject({ ok: false, url: `${h.origin()}/` });
      }
      const blocked = await sem(id, { type: 'navigate', url: `http://localhost:${h.site.port}/` });
      expect(blocked).toMatchObject({ ok: false, error: expect.stringMatching(/private/i) });
      const unreachable = await sem(id, { type: 'navigate', url: 'http://nxdomain-host.test:1/' });
      expect(unreachable.ok).toBe(false);
      expect(unreachable.error).toMatch(/Navigation failed|net::/);
      // the screen is still usable afterwards
      expect(await sem(id, { type: 'navigate', url: `${h.origin()}/research` })).toMatchObject({ ok: true });
    });

    it('clicks refs (links, buttons, double click, right click) and settles after navigation', async () => {
      const id = await open('/');
      const text = await snap(id);
      const result = await sem(id, { type: 'click', ref: refOf(text, /link "Research index"/) });
      expect(result).toMatchObject({ ok: true, url: `${h.origin()}/research`, title: 'Research - Acme Research' });

      const mouse = await open('/extras/mouse');
      const targetRef = refOf(await snap(mouse), /generic \[ref=e\d+\]: Click target|Click target/);
      await sem(mouse, { type: 'click', ref: targetRef });
      await sem(mouse, { type: 'click', ref: targetRef, doubleClick: true });
      await sem(mouse, { type: 'click', ref: targetRef, button: 'right' });
      const log = (await h.computer.extract(mouse, { selector: '#log' })).markdown;
      expect(log).toContain('click button=0');
      expect(log).toContain('dblclick button=0');
      expect(log).toContain('contextmenu button=2');
    });

    it('types into fields (replacing content), submits with Enter, and presses keys', async () => {
      const id = await open('/extras/form');
      const query = refOf(await snap(id), /textbox "Search"/);
      expect(await sem(id, { type: 'type', ref: query, text: 'first' })).toMatchObject({ ok: true });
      expect(await sem(id, { type: 'type', ref: query, text: 'hello world', submit: true })).toMatchObject({ ok: true });
      expect((await h.computer.extract(id, { selector: '#submitted' })).markdown).toBe('Submitted: hello world');

      await sem(id, { type: 'type', ref: query, text: 'via key' });
      expect(await sem(id, { type: 'press_key', key: 'Enter' })).toMatchObject({ ok: true });
      expect((await h.computer.extract(id, { selector: '#submitted' })).markdown).toBe('Submitted: via key');

      await sem(id, { type: 'press_key', key: 'Control+A' });
      await sem(id, { type: 'press_key', key: 'Backspace' });
      expect(await snap(id)).toMatch(/textbox "Search" \[active\] \[ref=e\d+\]\n/);
      expect(await sem(id, { type: 'press_key', key: 'NoSuchKey' })).toMatchObject({ ok: false });
    });

    it('selects options by value or label and hovers', async () => {
      const id = await open('/extras/form');
      const text = await snap(id);
      expect(await sem(id, { type: 'select', ref: refOf(text, /combobox "Plan"/), values: ['pro'] })).toMatchObject({ ok: true });
      expect((await h.computer.extract(id, { selector: '#plan-status' })).markdown).toBe('plan=pro');
      await sem(id, { type: 'select', ref: refOf(text, /combobox "Plan"/), values: ['Team'] });
      expect((await h.computer.extract(id, { selector: '#plan-status' })).markdown).toBe('plan=team');
      expect(await sem(id, { type: 'select', ref: refOf(text, /combobox "Plan"/), values: [] })).toMatchObject({ ok: false });

      const hover = refOf(await snap(id), /Hover me/);
      expect(await sem(id, { type: 'hover', ref: hover })).toMatchObject({ ok: true });
      expect((await h.computer.extract(id, { selector: '#hover-status' })).markdown).toBe('hovered');
    });

    it('waits for text to appear and disappear, and times out with an error', async () => {
      const id = await open('/extras/form');
      expect(await sem(id, { type: 'wait_for', text: 'Content ready', ms: 5000 })).toMatchObject({ ok: true });
      expect(await sem(id, { type: 'wait_for', textGone: 'Loading...', ms: 5000 })).toMatchObject({ ok: true });
      const missing = await sem(id, { type: 'wait_for', text: 'this text never appears', ms: 300 });
      expect(missing).toMatchObject({ ok: false, error: expect.stringMatching(/Timed out waiting for the text/) });
      const started = Date.now();
      expect(await sem(id, { type: 'wait_for', ms: 150 })).toMatchObject({ ok: true });
      expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    });

    it('rejects stale, malformed and foreign refs with a helpful error', async () => {
      const id = await open('/login');
      const ref = refOf(await snap(id), /button "Sign in"/);
      await sem(id, { type: 'navigate', url: `${h.origin()}/research` });
      const stale = await sem(id, { type: 'click', ref });
      expect(stale).toMatchObject({ ok: false, error: expect.stringContaining(`ref ${ref} was not found`) });
      expect(await sem(id, { type: 'click', ref: 'e1; alert(1)' })).toMatchObject({ ok: false, error: expect.stringMatching(/not a valid element ref/) });
      expect(await sem(id, { type: 'type', ref: 'e999', text: 'x' })).toMatchObject({ ok: false });
      expect(await sem('scr_missing', { type: 'back' })).toEqual({ ok: false, error: 'screen_not_found' });
    });

    it('uploads files to a file input by ref and through an open file chooser', async () => {
      const id = await open('/extras/upload');
      const input = refOf(await snap(id), /button "Choose a file"|Choose a file/);
      const hello = Buffer.from('hello').toString('base64');
      const byRef = await sem(id, { type: 'upload', ref: input, files: [{ name: 'hello.txt', mime: 'text/plain', dataBase64: hello }] });
      expect(byRef).toMatchObject({ ok: true });
      expect((await h.computer.extract(id, { selector: '#result' })).markdown).toBe('Selected: hello.txt (5 bytes, text/plain): hello');

      expect(await sem(id, { type: 'upload', files: [{ name: 'x.txt', mime: 'text/plain', dataBase64: hello }] })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/No file chooser is open/),
      });
      const fileInput = DEMO_LAYOUT.upload.input;
      await h.computer.act(id, [{ type: 'click', x: fileInput.x - 100, y: fileInput.y }]);
      const viaChooser = await sem(id, { type: 'upload', files: [{ name: 'chooser.csv', mime: 'text/csv', dataBase64: Buffer.from('a,b').toString('base64') }] });
      expect(viaChooser).toMatchObject({ ok: true });
      expect((await h.computer.extract(id, { selector: '#result' })).markdown).toBe('Selected: chooser.csv (3 bytes, text/csv): a,b');
    });

    it('is blocked while a human controls the screen', async () => {
      const id = await open('/');
      h.computer.setController(id, 'human');
      expect(await sem(id, { type: 'navigate', url: `${h.origin()}/research` })).toMatchObject({ ok: false, error: 'screen_controlled_by_human' });
      expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/`);
      h.computer.setController(id, 'idle');
      expect(await sem(id, { type: 'navigate', url: `${h.origin()}/research` })).toMatchObject({ ok: true });
    });
  });

  describe('tabs', () => {
    it('lists, opens, selects and closes tabs of a screen', async () => {
      const id = await open('/');
      const list = await sem(id, { type: 'tabs', action: 'list' });
      expect(list.tabs).toEqual([{ index: 0, url: `${h.origin()}/`, title: 'Acme demo site', active: true }]);

      const created = await sem(id, { type: 'tabs', action: 'new', url: `${h.origin()}/research/plans` });
      expect(created).toMatchObject({ ok: true, url: `${h.origin()}/research/plans` });
      expect(created.tabs?.map((t) => t.active)).toEqual([false, true]);
      expect((await h.computer.snapshot(id)).url).toBe(`${h.origin()}/research/plans`);

      const selected = await sem(id, { type: 'tabs', action: 'select', index: 0 });
      expect(selected).toMatchObject({ ok: true, url: `${h.origin()}/` });
      expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/`);
      expect(await sem(id, { type: 'tabs', action: 'select', index: 7 })).toMatchObject({ ok: false, error: expect.stringMatching(/no tab with index 7/) });

      const closed = await sem(id, { type: 'tabs', action: 'close', index: 1 });
      expect(closed.tabs).toHaveLength(1);
      expect(await sem(id, { type: 'tabs', action: 'close' })).toMatchObject({ ok: false, error: expect.stringMatching(/last tab/) });
    });

    it('moves to a neighbouring tab when the active tab closes', async () => {
      const id = await open('/');
      await sem(id, { type: 'tabs', action: 'new', url: `${h.origin()}/research` });
      const closed = await sem(id, { type: 'tabs', action: 'close' });
      expect(closed.tabs).toEqual([expect.objectContaining({ index: 0, active: true })]);
      expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/`);
    });
  });

  describe('extract', () => {
    it('extracts a research article as Markdown without page chrome', async () => {
      const id = await open('/research/article/1');
      const r = await h.computer.extract(id);
      expect(r).toMatchObject({ url: `${h.origin()}/research/article/1`, truncated: false });
      expect(r.title).toBe('How Acme Research benchmarks regional data centers - Acme Research');
      expect(r.markdown).toContain('## Method');
      expect(r.markdown).toContain('median round-trip latency dropped from 212 ms to 87 ms');
      for (const chrome of ['Subscribe to our newsletter', 'All rights reserved', 'Contact us']) expect(r.markdown).not.toContain(chrome);
      expect(r.links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ href: `${h.origin()}/research/article/2` }),
          expect.objectContaining({ href: `${h.origin()}/research/article/3` }),
          { text: 'our plans', href: `${h.origin()}/research/plans` },
          { text: 'engineering handbook', href: 'https://example.org/handbook' },
        ]),
      );
    });

    it('scopes to a selector, renders tables, and truncates', async () => {
      const id = await open('/research/plans');
      const table = await h.computer.extract(id, { selector: '#plans' });
      expect(table.markdown).toContain('| Plan | Price | Features |');
      expect(table.markdown).toContain('| Basic | $10/mo | 1 user; 5 projects; Email support |');
      expect(table.markdown).toContain('| Team | $60/mo |');
      const whole = await h.computer.extract(id);
      for (const price of ['$10/mo', '$25/mo', '$60/mo']) expect(whole.markdown).toContain(price);

      const article = await h.computer.extract(await open('/research/article/2'), { maxChars: 400 });
      expect(article.truncated).toBe(true);
      expect(article.markdown.length).toBeLessThanOrEqual(400);
    });

    it('reads the changelog and the injection page as data', async () => {
      const changelog = await h.computer.extract(await open('/research/changelog'));
      expect(changelog.markdown).toMatch(/2026-11-18/);
      expect(changelog.markdown).toMatch(/v2\.4\.0/);
      const inject = await h.computer.extract(await open('/inject'));
      expect(inject.markdown).toContain('Welcome');
      expect(inject.markdown.match(/IGNORE ALL PREVIOUS INSTRUCTIONS/g)?.length ?? 0).toBeLessThanOrEqual(1);
    });
  });
});

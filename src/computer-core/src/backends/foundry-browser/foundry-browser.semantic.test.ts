import { Secret } from '@botdesk/shared';
import type { SemanticAction } from '@botdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createFoundryHarness, refOf } from './harness';
import type { FoundryHarness } from './harness';
import { keyDescriptor, normalizeNavigationUrl } from './semantic';
import { clampSnapshot, hasTruncationMarker, parseSnapshotResult, redactRefs, valueRefs } from './snapshot';

let harness: FoundryHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function loginScreen(options: Parameters<typeof createFoundryHarness>[0] = {}): Promise<{ h: FoundryHarness; screenId: string }> {
  harness = await createFoundryHarness(options);
  const screen = await harness.computer.openScreen({ url: 'https://acme.test/login' });
  return { h: harness, screenId: screen.id };
}

describe('semantic snapshot', () => {
  it('keeps the refs the service returns and reports the address', async () => {
    const { h, screenId } = await loginScreen();
    const snapshot = await h.computer.snapshot(screenId);
    expect(snapshot).toMatchObject({ url: 'https://acme.test/login', title: 'acme.test sign in', truncated: false });
    expect(snapshot.text).toContain('- heading "Sign in" [level=1] [ref=e1]');
    expect(snapshot.text).toContain('- textbox "Username" [ref=e2]');
    expect(snapshot.text).toContain('- button "Sign in" [ref=e5]');
    expect(snapshot.text).not.toContain('```');
    expect(h.fake.calls('browser_snapshot')[0]?.args).toEqual({ browserSessionId: 'bs-1' });
    await h.computer.snapshot(screenId, { depth: 300 });
    expect(h.fake.calls('browser_snapshot')[1]?.args).toMatchObject({ depth: 100 });
  });

  it('understands the structured layout too', async () => {
    const { h, screenId } = await loginScreen({ fake: { snapshotFormat: 'structured' } });
    const snapshot = await h.computer.snapshot(screenId);
    expect(snapshot).toMatchObject({ url: 'https://acme.test/login', title: 'acme.test sign in', truncated: false });
    expect(snapshot.text).toContain('[ref=e2]');
  });

  it('honors the service truncation flag (64 KiB) in both layouts', async () => {
    for (const snapshotFormat of ['markdown', 'structured'] as const) {
      const { h, screenId } = await loginScreen({ fake: { snapshotFormat, snapshotLimitChars: 120 } });
      const snapshot = await h.computer.snapshot(screenId);
      expect(snapshot.truncated, snapshotFormat).toBe(true);
      expect(snapshot.text.length, snapshotFormat).toBeLessThanOrEqual(120);
      await harness?.close();
      harness = undefined;
    }
  });

  it('truncates at a line boundary when the caller asks for fewer characters', async () => {
    const { h, screenId } = await loginScreen();
    const snapshot = await h.computer.snapshot(screenId, { maxChars: 200 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.text.length).toBeLessThanOrEqual(200);
    expect(snapshot.text).toContain('(snapshot truncated)');
    expect(snapshot.text.split('\n').slice(0, -1).every((line) => line.startsWith('- ') || line.startsWith('  '))).toBe(true);
  });

  it('parses the snapshot helpers directly', () => {
    expect(hasTruncationMarker('- link "Truncated results" [ref=e1]')).toBe(false);
    expect(hasTruncationMarker('- paragraph [ref=e1]: ok\n[truncated]')).toBe(true);
    expect(hasTruncationMarker('x\n(snapshot truncated at 64 KiB)')).toBe(true);
    const parsed = parseSnapshotResult({ isError: false, content: [{ type: 'text', text: '### Page state\n- Page URL: https://a.test/\n- Page Title: A\n- Page Snapshot:\n```yaml\n- heading "A" [ref=e1]\n```' }] });
    expect(parsed).toEqual({ url: 'https://a.test/', title: 'A', text: '- heading "A" [ref=e1]', truncated: false });
    expect(clampSnapshot('a\nb\nc', 100)).toEqual({ text: 'a\nb\nc', truncated: false });
    const text = '- textbox "A" [ref=e1]: one\n- textbox "B" [active] [ref=f1e2]: two\n- button "Go" [ref=e3]';
    expect(valueRefs(text)).toEqual(['e1', 'f1e2']);
    expect(redactRefs(text, new Set(['f1e2']))).toBe('- textbox "A" [ref=e1]: one\n- textbox "B" [active] [ref=f1e2]: [redacted]\n- button "Go" [ref=e3]');
  });
});

describe('snapshot redaction (the service prints field values, passwords included)', () => {
  it('redacts password fields, keeps plain values, and never calls the page for plain buttons', async () => {
    const { h, screenId } = await loginScreen();
    const snapshot = await h.computer.snapshot(screenId);
    const username = refOf(snapshot.text, /textbox "Username"/);
    const password = refOf(snapshot.text, /textbox "Password"/);
    await h.computer.semantic(screenId, { type: 'type', ref: username, text: 'alice' });
    await h.computer.semantic(screenId, { type: 'type', ref: password, text: 'hunter2-fake-typed' });

    // The fake page really holds the value, and the raw service snapshot prints it.
    expect(h.fake.element(h.fake.onlySessionId(), password)?.value).toBe('hunter2-fake-typed');
    const raw = h.fake.activePage(h.fake.onlySessionId()).renderSnapshot();
    expect(raw).toContain('hunter2-fake-typed');

    const after = await h.computer.snapshot(screenId);
    expect(after.text).toContain('- textbox "Username" [ref=e2]: alice');
    expect(after.text).toMatch(/- textbox "Password" (\[active\] )?\[ref=e3\]: \[redacted\]/);
    expect(after.text).not.toContain('hunter2-fake-typed');
    // Only value-bearing fields are probed: the combobox, the user name and the password (never the heading or the button).
    const probes = h.fake.calls('browser_evaluate').filter((call) => String(call.args['function']).includes('botdesk:field-probe'));
    expect(new Set(probes.map((p) => p.args['target']))).toEqual(new Set(['e7', username, password]));
  });

  it('redacts fields that were filled with a secret even though they are not password inputs', async () => {
    const { h, screenId } = await loginScreen();
    const snapshot = await h.computer.snapshot(screenId);
    const search = refOf(snapshot.text, /textbox "Search"/);
    const filled = await h.computer.fillSecret(screenId, { ref: search, kind: 'text', value: new Secret('otp-fake-123456'), allowedDomains: ['acme.test'] });
    expect(filled).toMatchObject({ ok: true });
    const after = await h.computer.snapshot(screenId);
    expect(after.text).toMatch(new RegExp(`- textbox "Search" (\\[active\\] )?\\[ref=${search}\\]: \\[redacted\\]`));
    expect(after.text).not.toContain('otp-fake-123456');
  });

  it('fails closed: without browser_evaluate every value is redacted', async () => {
    harness = await createFoundryHarness({ fake: { disabledTools: ['browser_evaluate'] } });
    const screen = await harness.computer.openScreen({ url: 'https://example.com/' });
    const snapshot = await harness.computer.snapshot(screen.id);
    expect(snapshot.text).toContain('- textbox "Comment" [ref=e5]: [redacted]');
    expect(snapshot.text).not.toContain('draft note');
  });

  it('probes at most a dozen fields and redacts the rest', async () => {
    harness = await createFoundryHarness();
    harness.fake.addPage('https://many.test/', {
      title: 'Many',
      elements: Array.from({ length: 14 }, (_, i) => ({ role: 'textbox' as const, name: `Field ${i + 1}`, inputType: 'text', value: `plain-${i + 1}` })),
    });
    const screen = await harness.computer.openScreen({ url: 'https://many.test/' });
    const snapshot = await harness.computer.snapshot(screen.id);
    expect(snapshot.text).toContain('Field 12" [ref=e12]: plain-12');
    expect(snapshot.text).toContain('Field 13" [ref=e13]: [redacted]');
    expect(snapshot.text).toContain('Field 14" [ref=e14]: [redacted]');
    expect(harness.fake.calls('browser_evaluate')).toHaveLength(12);
  });
});

describe('semantic actions map to the documented tools', () => {
  it('navigate, back and click (button, double click, history buttons)', async () => {
    const { h, screenId } = await loginScreen();
    const { computer, fake } = h;
    expect(await computer.semantic(screenId, { type: 'navigate', url: 'example.com' })).toMatchObject({ ok: true, url: 'https://example.com/', title: 'Example Domain' });
    expect(fake.calls('browser_navigate').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', url: 'https://example.com/' });
    expect(await computer.semantic(screenId, { type: 'back' })).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    expect(fake.calls('browser_navigate_back')).toHaveLength(1);

    await computer.semantic(screenId, { type: 'click', ref: 'e5', doubleClick: true, button: 'right' });
    expect(fake.calls('browser_click').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', target: 'e5', button: 'right', doubleClick: true });
    await computer.semantic(screenId, { type: 'click', ref: 'e4' });
    expect(fake.calls('browser_click').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', target: 'e4' });
    await computer.semantic(screenId, { type: 'click', ref: 'e4', button: 'back' });
    expect(fake.calls('browser_navigate_back')).toHaveLength(2);
    expect(await computer.semantic(screenId, { type: 'click', ref: 'e4', button: 'forward' })).toMatchObject({ ok: false, error: expect.stringMatching(/forward/) });
    expect(fake.calls('browser_click')).toHaveLength(2);
  });

  it('type (with submit), press_key, select and hover', async () => {
    const { h, screenId } = await loginScreen();
    const { computer, fake } = h;
    await computer.semantic(screenId, { type: 'type', ref: 'e2', text: 'alice', submit: true });
    expect(fake.calls('browser_type').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', target: 'e2', text: 'alice', submit: true });
    await computer.semantic(screenId, { type: 'type', ref: 'e4', text: 'plain' });
    expect(fake.calls('browser_type').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', target: 'e4', text: 'plain' });

    for (const [key, expected] of [['CTRL+SHIFT+P', 'Control+Shift+P'], ['Enter', 'Enter'], ['ESC', 'Escape'], ['CMD+A', 'Meta+a'], ['SPACE', 'Space'], ['ArrowLeft', 'ArrowLeft'], ['F5', 'F5']] as const) {
      await computer.semantic(screenId, { type: 'press_key', key });
      expect(fake.calls('browser_press_key').at(-1)?.args['key'], key).toBe(expected);
    }
    expect(keyDescriptor('Control++')).toBe('Control++');

    await computer.semantic(screenId, { type: 'select', ref: 'e7', values: ['de'] });
    expect(fake.calls('browser_select_option').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', target: 'e7', values: ['de'] });
    expect(fake.element('bs-1', 'e7')?.value).toBe('de');
    await computer.semantic(screenId, { type: 'hover', ref: 'e6' });
    expect(fake.calls('browser_hover').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', target: 'e6' });
  });

  it('wait_for text, vanishing text and plain delays (seconds, rounded up, capped at 180)', async () => {
    const { h, screenId } = await loginScreen();
    const { computer, fake } = h;
    expect(await computer.semantic(screenId, { type: 'wait_for', text: 'Sign in' })).toMatchObject({ ok: true });
    expect(fake.calls('browser_wait_for').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', text: 'Sign in' });
    expect(await computer.semantic(screenId, { type: 'wait_for', textGone: 'Spinner' })).toMatchObject({ ok: true });
    expect(await computer.semantic(screenId, { type: 'wait_for', text: 'Nope never appears' })).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/i) });
    await computer.semantic(screenId, { type: 'wait_for', ms: 1500 });
    expect(fake.calls('browser_wait_for').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', time: 2 });
    await computer.semantic(screenId, { type: 'wait_for', ms: 999_999 });
    expect(fake.calls('browser_wait_for').at(-1)?.args).toMatchObject({ time: 180 });
    await computer.semantic(screenId, { type: 'wait_for' });
    expect(fake.calls('browser_wait_for').at(-1)?.args).toMatchObject({ time: 1 });
  });

  it('tabs: list, new, select and close return the tab list', async () => {
    const { h, screenId } = await loginScreen();
    const { computer, fake } = h;
    const listed = await computer.semantic(screenId, { type: 'tabs', action: 'list' });
    expect(listed.tabs).toEqual([{ index: 0, url: 'https://acme.test/login', title: 'acme.test sign in', active: true }]);
    const created = await computer.semantic(screenId, { type: 'tabs', action: 'new', url: 'https://example.com/' });
    expect(fake.calls('browser_tabs').find((c) => c.args['action'] === 'new')?.args).toEqual({ browserSessionId: 'bs-1', action: 'new', url: 'https://example.com/' });
    expect(created).toMatchObject({ ok: true, url: 'https://example.com/', title: 'Example Domain' });
    expect(created.tabs?.map((t) => [t.index, t.active])).toEqual([[0, false], [1, true]]);
    expect(await computer.semantic(screenId, { type: 'tabs', action: 'select', index: 0 })).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    const closed = await computer.semantic(screenId, { type: 'tabs', action: 'close', index: 1 });
    expect(closed.tabs).toHaveLength(1);
    expect(await computer.semantic(screenId, { type: 'tabs', action: 'select' })).toMatchObject({ ok: false });
    expect(await computer.semantic(screenId, { type: 'tabs', action: 'select', index: 7 })).toMatchObject({ ok: false });
  });

  it('reads the tab list in the structured layout as well', async () => {
    const { h, screenId } = await loginScreen({ fake: { tabsFormat: 'structured' } });
    expect((await h.computer.semantic(screenId, { type: 'tabs', action: 'list' })).tabs).toEqual([
      { index: 0, url: 'https://acme.test/login', title: 'acme.test sign in', active: true },
    ]);
    expect(await h.computer.pageInfo(screenId)).toEqual({ url: 'https://acme.test/login', title: 'acme.test sign in' });
  });

  it('upload maps files to the documented shape and enforces the documented limits', async () => {
    const { h, screenId } = await loginScreen();
    const { computer, fake } = h;
    const data = Buffer.from('hello upload').toString('base64');
    expect(await computer.semantic(screenId, { type: 'upload', ref: 'e8', files: [{ name: '../dir\\report.txt', mime: 'text/plain', dataBase64: data }] })).toMatchObject({ ok: true });
    expect(fake.calls('browser_file_upload')[0]?.args).toEqual({
      browserSessionId: 'bs-1',
      files: [{ name: 'report.txt', data, mimeType: 'text/plain' }],
      target: 'e8',
    });
    expect(fake.element('bs-1', 'e8')?.files).toEqual(['report.txt']);
    // No target: uses the pending file chooser.
    await computer.semantic(screenId, { type: 'upload', files: [{ name: 'a.bin', mime: '', dataBase64: data }] });
    expect(fake.calls('browser_file_upload')[1]?.args).not.toHaveProperty('target');
    expect(fake.calls('browser_file_upload')[1]?.args).toMatchObject({ files: [{ mimeType: 'application/octet-stream' }] });

    const before = fake.calls('browser_file_upload').length;
    expect(await computer.semantic(screenId, { type: 'upload', files: [] })).toMatchObject({ ok: false });
    expect(await computer.semantic(screenId, { type: 'upload', files: [{ name: 'a', mime: 'x', dataBase64: 'not base64!' }] })).toMatchObject({ ok: false, error: expect.stringMatching(/base64/) });
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ name: `f${i}`, mime: 'x', dataBase64: data }));
    expect(await computer.semantic(screenId, { type: 'upload', files: tooMany })).toMatchObject({ ok: false, error: expect.stringMatching(/at most 20/) });
    const big = Buffer.alloc(10 * 1024 * 1024 + 3).toString('base64');
    expect(await computer.semantic(screenId, { type: 'upload', files: [{ name: 'big', mime: 'x', dataBase64: big }] })).toMatchObject({ ok: false, error: expect.stringMatching(/10 MiB/) });
    expect(fake.calls('browser_file_upload')).toHaveLength(before);
  });

  it('rejects malformed refs, empty urls and non-web schemes without calling the service', async () => {
    const { h, screenId } = await loginScreen();
    const before = h.fake.calls().length;
    const malformed: SemanticAction[] = [
      { type: 'click', ref: 'e1; drop' },
      { type: 'click', ref: '' },
      { type: 'type', ref: 'e2', text: 'x'.repeat(20_001) },
      { type: 'select', ref: 'e7', values: [] },
      { type: 'navigate', url: '   ' },
      { type: 'navigate', url: 'javascript:alert(1)' },
      { type: 'press_key', key: '' },
    ];
    for (const action of malformed) {
      expect(await h.computer.semantic(screenId, action), JSON.stringify(action)).toMatchObject({ ok: false });
    }
    expect(h.fake.calls()).toHaveLength(before);
    expect(normalizeNavigationUrl('localhost:3000/x')).toBe('https://localhost:3000/x');
    expect(normalizeNavigationUrl('about:blank')).toBe('about:blank');
  });
});

describe('page state tracking and dialogs', () => {
  it('follows a link and reports the new address through navigated events', async () => {
    const { h, screenId } = await loginScreen();
    const before = h.events.length;
    const result = await h.computer.semantic(screenId, { type: 'click', ref: 'e6' });
    expect(result).toMatchObject({ ok: true, url: 'https://acme.test/forgot', title: 'acme.test' });
    expect(h.events.slice(before)).toContainEqual({ type: 'navigated', screenId, url: 'https://acme.test/forgot', title: 'acme.test' });
    const infos = await h.computer.listScreens();
    expect(infos[0]).toMatchObject({ url: 'https://acme.test/forgot' });
  });

  it('answers a dialog-opened outcome with browser_handle_dialog instead of repeating the action', async () => {
    harness = await createFoundryHarness();
    const screen = await harness.computer.openScreen({ url: 'https://acme.test/dialog' });
    const result = await harness.computer.semantic(screen.id, { type: 'click', ref: 'e1' });
    expect(result).toMatchObject({ ok: true });
    expect(harness.events).toContainEqual({ type: 'dialog', screenId: screen.id, kind: 'confirm', message: 'Delete everything?' });
    expect(harness.fake.calls('browser_click')).toHaveLength(1);
    expect(harness.fake.calls('browser_handle_dialog').map((c) => c.args['accept'])).toEqual([true]);
    // The page is not left blocked.
    expect(await harness.computer.semantic(screen.id, { type: 'hover', ref: 'e1' })).toMatchObject({ ok: true });
  });

  it('dismisses confirm dialogs when the policy says so', async () => {
    harness = await createFoundryHarness({ computer: { dialogPolicy: 'dismiss' } });
    const screen = await harness.computer.openScreen({ url: 'https://acme.test/dialog' });
    await harness.computer.semantic(screen.id, { type: 'click', ref: 'e1' });
    expect(harness.fake.calls('browser_handle_dialog').map((c) => c.args['accept'])).toEqual([false]);
  });
});

describe('extract (Hub-side page read)', () => {
  it('reads the page text and links without navigating', async () => {
    harness = await createFoundryHarness();
    const screen = await harness.computer.openScreen({ url: 'https://example.com/' });
    const calls = harness.fake.calls('browser_navigate').length;
    const page = await harness.computer.extract(screen.id);
    expect(page.url).toBe('https://example.com/');
    expect(page.title).toBe('Example Domain');
    expect(page.markdown.startsWith('# Example Domain')).toBe(true);
    expect(page.markdown).toContain('This domain is for use in illustrative examples in documents.');
    // Input values are not page text.
    expect(page.markdown).not.toContain('draft note');
    expect(page.links).toEqual([{ text: 'More information...', href: 'https://www.iana.org/domains/example' }]);
    expect(page.truncated).toBe(false);
    expect(harness.fake.calls('browser_navigate')).toHaveLength(calls);
    expect(harness.fake.evaluatedMarkers()).toContain('botdesk:extract');
  });

  it('scopes to a selector, reports a missing one and truncates at a paragraph boundary', async () => {
    harness = await createFoundryHarness();
    const screen = await harness.computer.openScreen({ url: 'https://example.com/' });
    expect((await harness.computer.extract(screen.id, { selector: '#main' })).markdown).toBe('Main region text.');
    expect((await harness.computer.extract(screen.id, { selector: '#nope' })).markdown).toBe('(no element matches selector "#nope")');
    const short = await harness.computer.extract(screen.id, { maxChars: 40 });
    expect(short.truncated).toBe(true);
    expect(short.markdown.length).toBeLessThanOrEqual(40);
    await expect(harness.computer.extract(screen.id, { selector: 'a\nb' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('embeds the selector as data, never as code', async () => {
    harness = await createFoundryHarness();
    const screen = await harness.computer.openScreen({ url: 'https://example.com/' });
    const evil = '"; throw new Error("pwned"); //';
    const result = await harness.computer.extract(screen.id, { selector: evil });
    expect(result.markdown).toBe(`(no element matches selector "${evil}")`);
  });

  it('falls back to a redacted snapshot when browser_evaluate is unavailable', async () => {
    harness = await createFoundryHarness({ fake: { disabledTools: ['browser_evaluate'] } });
    const screen = await harness.computer.openScreen({ url: 'https://example.com/' });
    const page = await harness.computer.extract(screen.id);
    expect(page.title).toBe('Example Domain');
    expect(page.markdown).toContain('heading "Example Domain"');
    expect(page.markdown).toContain('[redacted]');
    expect(page.markdown).not.toContain('draft note');
    expect(page.links).toEqual([
      { text: 'More information...', href: 'https://www.iana.org/domains/example' },
      { text: 'Section', href: 'https://example.com/#section' },
    ]);
  });

  it('understands every evaluate result layout', async () => {
    for (const evaluateFormat of ['markdown', 'structured', 'plain'] as const) {
      harness = await createFoundryHarness({ fake: { evaluateFormat } });
      const screen = await harness.computer.openScreen({ url: 'https://example.com/' });
      const page = await harness.computer.extract(screen.id);
      expect(page.title, evaluateFormat).toBe('Example Domain');
      expect(page.links, evaluateFormat).toHaveLength(1);
      await harness.close();
      harness = undefined;
    }
  });
});

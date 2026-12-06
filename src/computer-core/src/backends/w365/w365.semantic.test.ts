import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ComputerEvent, SemanticAction } from '@botdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createW365Harness } from './harness';
import type { W365Harness } from './harness';
import { scriptMarker } from './page-scripts';
import { clampSnapshot, parseSnapshot, renderSnapshot } from './snapshot';
import { normalizeNavigationUrl } from './edge';

let harness: W365Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Parameters<typeof createW365Harness>[0] = {}): Promise<W365Harness> {
  harness = await createW365Harness(options);
  return harness;
}

async function loginScreen(options: Parameters<typeof createW365Harness>[0] = {}): Promise<{ h: W365Harness; screenId: string; text: string }> {
  const h = await setup(options);
  const screen = await h.computer.openScreen({ url: 'https://acme.test/login' });
  const snapshot = await h.computer.snapshot(screen.id);
  return { h, screenId: screen.id, text: snapshot.text };
}

describe('semantic mode: snapshots', () => {
  it('renders the Edge accessibility snapshot with refs and redacts the value of every editable control', async () => {
    const { h, screenId, text } = await loginScreen();
    expect(text).toContain('- heading "Sign in" [ref=e1]');
    expect(text).toContain('- textbox "Username" [ref=e2]');
    expect(text).toContain('- button "Sign in" [ref=e5]');
    expect(text).toContain('- link "Forgot password" [ref=e6]');
    expect(text).toContain('- combobox "Country" [ref=e7]: [redacted]');
    expect(h.fake.calls('browser_snapshot')[0]?.args).toEqual({ includeIframes: true });
    expect(await h.computer.semantic(screenId, { type: 'type', ref: 'e2', text: 'alice' })).toMatchObject({ ok: true });
    const after = await h.computer.snapshot(screenId);
    expect(after.text).toContain('- textbox "Username" [ref=e2] [focused]: [redacted]');
    expect(after.text).not.toContain('alice');
    expect(after).toMatchObject({ url: 'https://acme.test/login', title: 'acme.test sign in', truncated: false });
  });

  it('asks a service that supports it to redact values, and still hides sensitive fields itself', async () => {
    const { h, screenId } = await loginScreen({ fake: { style: 'github' } });
    expect(h.fake.calls('browser_snapshot')[0]?.args).toEqual({ includeIframes: true, redactValues: true });
    await h.computer.semantic(screenId, { type: 'type', ref: 'e2', text: 'alice' });
    await h.computer.semantic(screenId, { type: 'type', ref: 'e3', text: 'hunter2-fake' });
    const text = (await h.computer.snapshot(screenId)).text;
    expect(text).toMatch(/- textbox "Username" \[ref=e2\]: •{5}/);
    expect(text).toContain('- textbox "Password" [ref=e3] [focused]: [redacted]');
    expect(text).not.toContain('hunter2-fake');
  });

  it('passes the depth limit and marks a cut-off node list as truncated', async () => {
    const { h, screenId } = await loginScreen({ fake: { maxSnapshotNodes: 5 } });
    const snapshot = await h.computer.snapshot(screenId, { depth: 3 });
    expect(h.fake.calls('browser_snapshot').at(-1)?.args).toMatchObject({ maxDepth: 3 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.text.split('\n')).toHaveLength(5);
  });

  it('cuts the text at a line boundary within maxChars and says so', async () => {
    const { h, screenId } = await loginScreen();
    const snapshot = await h.computer.snapshot(screenId, { maxChars: 200 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.text.length).toBeLessThanOrEqual(200);
    expect(snapshot.text.endsWith('# (snapshot truncated)')).toBe(true);
    expect(clampSnapshot('short', 100)).toEqual({ text: 'short', truncated: false });
  });

  it('accepts a nested tree as well as a flat node list', () => {
    const parsed = parseSnapshot({
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ snapshotId: 7, tree: { role: 'document', name: 'Doc', children: [{ ref: 'e1', role: 'button', name: 'Go', focused: true }] } }),
        },
      ],
    });
    expect(parsed.snapshotId).toBe('7');
    expect(renderSnapshot(parsed.nodes, { redactAllValues: true })).toBe('- button "Go" [ref=e1] [focused]');
  });

  it('is only available on browser screens', async () => {
    const h = await setup();
    const desktop = await h.computer.openScreen({ kind: 'desktop' });
    await expect(h.computer.snapshot(desktop.id)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(h.computer.extract(desktop.id)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await h.computer.semantic(desktop.id, { type: 'back' })).toMatchObject({ ok: false, error: expect.stringMatching(/browser screen/) });
    expect(await h.computer.pageInfo(desktop.id)).toEqual({ url: '', title: '' });
  });
});

describe('semantic mode: actions', () => {
  it('navigates to normalized http(s) URLs and refuses other schemes without calling the Cloud PC', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'navigate', url: 'acme.test/home' })).toEqual({ ok: true, url: 'https://acme.test/home', title: 'Acme home' });
    expect(h.fake.calls('browser_navigate').at(-1)?.args).toEqual({ url: 'https://acme.test/home' });
    const before = h.fake.calls().length;
    for (const url of ['javascript:alert(1)', 'file:///c:/secrets.txt', '   ', 'data:text/html,<b>x</b>', `https://x.test/${'a'.repeat(17_000)}`]) {
      expect(await h.computer.semantic(screenId, { type: 'navigate', url }), url.slice(0, 30)).toMatchObject({ ok: false });
    }
    expect(h.fake.calls()).toHaveLength(before);
    expect(normalizeNavigationUrl('localhost:3000/x')).toBe('https://localhost:3000/x');
    expect(normalizeNavigationUrl('//acme.test/a')).toBe('https://acme.test/a');
  });

  it('goes back and clears the snapshot (refs belong to the page that was left)', async () => {
    const { h, screenId } = await loginScreen();
    await h.computer.semantic(screenId, { type: 'navigate', url: 'https://acme.test/home' });
    expect(await h.computer.semantic(screenId, { type: 'back' })).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    expect(await h.computer.semantic(screenId, { type: 'click', ref: 'e6' })).toMatchObject({ ok: false, error: expect.stringMatching(/Take a snapshot first/) });
  });

  it('clicks by ref with button and click count, and maps back/forward buttons to history navigation', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'click', ref: 'e2', button: 'right' })).toMatchObject({ ok: true });
    expect(await h.computer.semantic(screenId, { type: 'click', ref: 'e2', doubleClick: true })).toMatchObject({ ok: true });
    expect(h.fake.calls('browser_click_ref').map((call) => call.args)).toEqual([
      { snapshotId: 's1', ref: 'e2', button: 'Right', clickCount: 1 },
      { snapshotId: 's1', ref: 'e2', button: 'Left', clickCount: 2 },
    ]);
    await h.computer.semantic(screenId, { type: 'navigate', url: 'https://acme.test/home' });
    // History buttons need no snapshot: they map to the browser's own navigation.
    expect(await h.computer.semantic(screenId, { type: 'click', ref: 'e1', button: 'back' })).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    expect(h.fake.calls('browser_click_ref')).toHaveLength(2);
    expect(h.fake.calls('browser_back')).toHaveLength(1);
    expect(await h.computer.semantic(screenId, { type: 'click', ref: 'e1', button: 'forward' })).toMatchObject({ ok: true, url: 'https://acme.test/home' });
    expect(h.fake.calls('browser_forward')).toHaveLength(1);
  });

  it('follows a link and reports the new page through the result, ScreenInfo and a navigated event', async () => {
    const { h, screenId } = await loginScreen();
    const before = h.events.length;
    const result = await h.computer.semantic(screenId, { type: 'click', ref: 'e6' });
    expect(result).toMatchObject({ ok: true, url: 'https://acme.test/forgot', title: 'acme.test' });
    expect(h.events.slice(before)).toContainEqual({ type: 'navigated', screenId, url: 'https://acme.test/forgot', title: 'acme.test' });
    expect((await h.computer.listScreens())[0]).toMatchObject({ url: 'https://acme.test/forgot', title: 'acme.test' });
    // The same address again is not announced twice.
    const events: ComputerEvent[] = [];
    h.computer.on((event) => events.push(event));
    await h.computer.pageInfo(screenId);
    expect(events).toEqual([]);
  });

  it('turns an expired snapshot into a clear instruction to take a new one', async () => {
    const { h, screenId } = await loginScreen();
    await h.computer.semantic(screenId, { type: 'click', ref: 'e6' });
    expect(await h.computer.semantic(screenId, { type: 'click', ref: 'e1' })).toMatchObject({
      ok: false,
      error: 'The element ref expired. Take a new snapshot and use a ref from it.',
    });
  });

  it('rejects malformed refs, bad input and actions without a snapshot, calling nothing', async () => {
    const h = await setup();
    const screen = await h.computer.openScreen({ url: 'https://acme.test/login' });
    const before = h.fake.calls().length;
    const malformed: SemanticAction[] = [
      { type: 'click', ref: 'e1' },
      { type: 'type', ref: 'e2', text: 'x' },
      { type: 'hover', ref: 'e1' },
    ];
    for (const action of malformed) expect(await h.computer.semantic(screen.id, action), action.type).toMatchObject({ ok: false, error: expect.stringMatching(/Take a snapshot first/) });
    await h.computer.snapshot(screen.id);
    const after = h.fake.calls().length;
    const bad: SemanticAction[] = [
      { type: 'click', ref: 'e1; drop' },
      { type: 'click', ref: '' },
      { type: 'type', ref: 'e2', text: 'x'.repeat(20_001) },
      { type: 'select', ref: 'e7', values: [] },
      { type: 'press_key', key: '' },
      { type: 'tabs', action: 'select' },
      { type: 'tabs', action: 'close', index: -1 },
    ];
    for (const action of bad) expect(await h.computer.semantic(screen.id, action), JSON.stringify(action)).toMatchObject({ ok: false });
    expect(h.fake.calls().slice(before, after).map((call) => call.tool)).toEqual(['browser_snapshot', 'browser_get_page_state']);
    expect(h.fake.calls().length).toBe(after);
  });

  it('types into a field by ref (replacing its content) and submits with Enter on request', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'type', ref: 'e2', text: 'alice' })).toMatchObject({ ok: true });
    expect(await h.computer.semantic(screenId, { type: 'type', ref: 'e3', text: 'fake-pw-1-DO-NOT-LEAK', submit: true })).toMatchObject({
      ok: true,
      url: 'https://acme.test/home',
    });
    expect(h.fake.calls('browser_type_ref')[0]?.args).toEqual({ snapshotId: 's1', ref: 'e2', text: 'alice', clear: true });
    expect(h.fake.calls('browser_keypress_ref')[0]?.args).toEqual({ snapshotId: 's1', ref: 'e3', key: 'Enter' });
  });

  it('presses keys in the page when the catalog has the tool and on the desktop with Edge in front otherwise', async () => {
    const learn = await loginScreen();
    await learn.h.computer.semantic(learn.screenId, { type: 'type', ref: 'e2', text: 'alice' });
    await learn.h.computer.semantic(learn.screenId, { type: 'type', ref: 'e3', text: 'fake-pw-1-DO-NOT-LEAK' });
    expect(await learn.h.computer.semantic(learn.screenId, { type: 'press_key', key: 'Enter' })).toMatchObject({ ok: true, url: 'https://acme.test/home' });
    expect(learn.h.fake.calls('focus_browser')).toHaveLength(1);
    expect(learn.h.fake.calls('press_keys')[0]?.args).toEqual({ keys: ['enter'] });
    await learn.h.computer.semantic(learn.screenId, { type: 'press_key', key: 'Control+a' });
    expect(learn.h.fake.calls('press_keys').at(-1)?.args).toEqual({ keys: ['ctrl', 'a'] });
    await learn.h.close();

    const github = await loginScreen({ fake: { style: 'github' } });
    await github.h.computer.semantic(github.screenId, { type: 'press_key', key: 'Enter' });
    expect(github.h.fake.calls('browser_press_keys')[0]?.args).toEqual({ keys: ['Enter'] });
    expect(github.h.fake.calls('press_keys')).toHaveLength(0);
  });

  it('selects options by CSS selector and explains that refs cannot be used for selects', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'select', ref: 'select[name="Country"]', values: ['de'] })).toMatchObject({ ok: true });
    expect(h.fake.element('e7')?.value).toBe('de');
    expect(h.fake.calls('browser_select_option')[0]?.args).toEqual({ selector: 'select[name="Country"]', values: ['de'] });
    expect(await h.computer.semantic(screenId, { type: 'select', ref: 'e7', values: ['us'] })).toMatchObject({ ok: false, error: expect.stringMatching(/by ref is not supported/) });
    expect(h.fake.calls('browser_select_option')).toHaveLength(1);
  });

  it('hovers by ref', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'hover', ref: 'e5' })).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    expect(h.fake.calls('browser_hover_ref')[0]?.args).toEqual({ snapshotId: 's1', ref: 'e5' });
  });

  it('waits for text to appear or disappear with a Hub-authored check, and times out clearly', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'wait_for', text: 'Sign in', ms: 500 })).toMatchObject({ ok: true });
    expect(await h.computer.semantic(screenId, { type: 'wait_for', textGone: 'Spinner', ms: 500 })).toMatchObject({ ok: true });
    const started = Date.now();
    const timedOut = await h.computer.semantic(screenId, { type: 'wait_for', text: 'never appears', ms: 150 });
    expect(timedOut).toMatchObject({ ok: false, error: 'Timed out waiting for the text "never appears" to appear.' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await h.computer.semantic(screenId, { type: 'wait_for', textGone: 'Sign in', ms: 100 })).toMatchObject({ ok: false, error: expect.stringMatching(/to disappear/) });
    const plain = Date.now();
    expect(await h.computer.semantic(screenId, { type: 'wait_for', ms: 50 })).toMatchObject({ ok: true });
    expect(Date.now() - plain).toBeGreaterThanOrEqual(40);
  });

  it('only ever evaluates Hub-authored expressions in the page', async () => {
    const { h, screenId } = await loginScreen();
    await h.computer.semantic(screenId, { type: 'wait_for', text: 'Sign in', ms: 200 });
    await h.computer.extract(screenId);
    expect(h.fake.evaluated().length).toBeGreaterThan(0);
    for (const source of h.fake.evaluated()) expect(scriptMarker(source), source.slice(0, 60)).toMatch(/^botdesk:w365-/);
  });

  it('lists, opens, selects and closes tabs by index (Learn catalog: tabIndex)', async () => {
    const { h, screenId } = await loginScreen();
    expect(await h.computer.semantic(screenId, { type: 'tabs', action: 'list' })).toMatchObject({
      ok: true,
      tabs: [{ index: 0, url: 'https://acme.test/login', title: 'acme.test sign in', active: true }],
    });
    const opened = await h.computer.semantic(screenId, { type: 'tabs', action: 'new', url: 'example.com/' });
    expect(opened).toMatchObject({ ok: true, url: 'https://example.com/', title: 'Example Domain' });
    expect(opened.tabs?.map((tab) => [tab.index, tab.active])).toEqual([[0, false], [1, true]]);
    expect(await h.computer.semantic(screenId, { type: 'tabs', action: 'select', index: 0 })).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    expect(h.fake.calls('browser_switch_tab')[0]?.args).toEqual({ tabIndex: 0 });
    const closed = await h.computer.semantic(screenId, { type: 'tabs', action: 'close', index: 1 });
    expect(closed.tabs).toHaveLength(1);
    expect(h.fake.calls('browser_close_tab')[0]?.args).toEqual({ tabIndex: 1 });
    expect(await h.computer.semantic(screenId, { type: 'tabs', action: 'select', index: 5 })).toMatchObject({ ok: false });
    // Closing without an index closes the active tab; the last tab cannot be closed.
    expect(await h.computer.semantic(screenId, { type: 'tabs', action: 'close' })).toMatchObject({ ok: false });
  });

  it('addresses tabs by id when the live catalog uses tabId (GitHub catalog)', async () => {
    const { h, screenId } = await loginScreen({ fake: { style: 'github' } });
    await h.computer.semantic(screenId, { type: 'tabs', action: 'new', url: 'https://example.com/' });
    const selected = await h.computer.semantic(screenId, { type: 'tabs', action: 'select', index: 0 });
    expect(selected).toMatchObject({ ok: true, url: 'https://acme.test/login' });
    expect(h.fake.calls('browser_switch_tab')[0]?.args).toEqual({ tabId: 't1' });
    expect((await h.computer.semantic(screenId, { type: 'tabs', action: 'close', index: 1 })).tabs).toHaveLength(1);
    expect(h.fake.calls('browser_close_tab')[0]?.args).toEqual({ tabId: 't2' });
  });
});

describe('semantic mode: uploads', () => {
  const data = Buffer.from('PNG-BYTES-1').toString('base64');

  it('writes the payload to %TEMP% on the Cloud PC and hands the path to the file input', async () => {
    const { h, screenId } = await loginScreen();
    const result = await h.computer.semantic(screenId, { type: 'upload', ref: 'e8', files: [{ name: 'photo.png', mime: 'image/png', dataBase64: data }] });
    expect(result).toMatchObject({ ok: true });
    const [upload] = h.fake.pc.uploads;
    expect(upload?.ref).toBe('e8');
    expect(upload?.paths).toHaveLength(1);
    expect(upload?.paths[0]).toMatch(/^C:\/Users\/agent\/AppData\/Local\/Temp\/botdesk-upload\/[0-9a-f]{32}\/photo\.png$/);
    expect(Buffer.from(h.fake.pc.files.get(upload?.paths[0] ?? '') ?? new Uint8Array()).toString()).toBe('PNG-BYTES-1');
    expect(h.fake.element('e8')?.files).toEqual(['photo.png']);
  });

  it('strips folders and unsafe characters from the file name', async () => {
    const { h, screenId } = await loginScreen();
    await h.computer.semantic(screenId, { type: 'upload', ref: 'e8', files: [{ name: '..\\..\\evil:name?.txt', mime: 'text/plain', dataBase64: data }] });
    expect(h.fake.pc.uploads[0]?.paths[0]).toMatch(/\/evil_name_\.txt$/);
  });

  it('refuses uploads without a ref, files, valid data or within the size limit, and non-file targets', async () => {
    const { h, screenId } = await loginScreen({ computer: { maxFileBytes: 10 } });
    const file = { name: 'a.txt', mime: 'text/plain', dataBase64: data };
    expect(await h.computer.semantic(screenId, { type: 'upload', files: [file] })).toMatchObject({ ok: false, error: expect.stringMatching(/ref of a file input/) });
    expect(await h.computer.semantic(screenId, { type: 'upload', ref: 'e8', files: [] })).toMatchObject({ ok: false, error: expect.stringMatching(/at least one file/) });
    expect(await h.computer.semantic(screenId, { type: 'upload', ref: 'e8', files: [{ ...file, dataBase64: '!!!!' }] })).toMatchObject({ ok: false, error: expect.stringMatching(/base64/) });
    expect(
      await h.computer.semantic(screenId, { type: 'upload', ref: 'e8', files: [{ ...file, dataBase64: Buffer.alloc(11).toString('base64') }] }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/limited to 10 bytes/) });
    expect(await h.computer.semantic(screenId, { type: 'upload', ref: 'e2', files: [{ ...file, dataBase64: Buffer.from('tiny').toString('base64') }] })).toMatchObject({
      ok: false,
      error: 'The element is not a file input.',
    });
    expect(h.fake.pc.uploads).toHaveLength(0);
  });
});

describe('semantic mode: extract and page info', () => {
  async function exampleScreen(options: Parameters<typeof createW365Harness>[0] = {}): Promise<{ h: W365Harness; screenId: string }> {
    const h = await setup(options);
    const screen = await h.computer.openScreen({ url: 'https://example.com/' });
    return { h, screenId: screen.id };
  }

  it('reads the visible text as Markdown with the page links, skipping same-page anchors', async () => {
    const { h, screenId } = await exampleScreen();
    const result = await h.computer.extract(screenId);
    expect(result).toMatchObject({ url: 'https://example.com/', title: 'Example Domain', truncated: false });
    expect(result.markdown.startsWith('# Example Domain\n\nExample Domain\n\nThis domain is for use in illustrative examples')).toBe(true);
    expect(result.links).toEqual([{ text: 'More information...', href: 'https://www.iana.org/domains/example' }]);
  });

  it('scopes to a selector (no links) and says so when nothing matches', async () => {
    const { h, screenId } = await exampleScreen();
    expect(await h.computer.extract(screenId, { selector: '#main' })).toMatchObject({ markdown: 'Main region text.', links: [], truncated: false });
    expect(h.fake.calls('browser_query_text')[0]?.args).toEqual({ selector: '#main' });
    expect((await h.computer.extract(screenId, { selector: '#nope' })).markdown).toBe('(no element matches selector "#nope")');
    await expect(h.computer.extract(screenId, { selector: 'a\nb' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(h.computer.extract(screenId, { selector: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('uses the query parameter name the live catalog declares', async () => {
    const { h, screenId } = await exampleScreen({ fake: { style: 'github' } });
    await h.computer.extract(screenId, { selector: '#main' });
    expect(h.fake.calls('browser_query_text')[0]?.args).toEqual({ query: '#main' });
  });

  it('truncates to maxChars and reports it', async () => {
    const { h, screenId } = await exampleScreen();
    const result = await h.computer.extract(screenId, { maxChars: 40 });
    expect(result.truncated).toBe(true);
    expect(result.markdown.length).toBeLessThanOrEqual(40);
  });

  it('reads the address with browser_get_page_state, or with the plain getters when that tool is missing', async () => {
    const { h, screenId } = await exampleScreen();
    expect(await h.computer.pageInfo(screenId)).toEqual({ url: 'https://example.com/', title: 'Example Domain' });
    await h.close();
    harness = undefined;

    const plain = await exampleScreen({ fake: { disabledTools: ['browser_get_page_state'] } });
    expect(await plain.h.computer.pageInfo(plain.screenId)).toEqual({ url: 'https://example.com/', title: 'Example Domain' });
    expect(plain.h.fake.calls('browser_get_page_state')).toHaveLength(0);
    expect(plain.h.fake.calls('browser_get_url').length).toBeGreaterThan(0);
    expect(plain.h.fake.calls('browser_get_title').length).toBeGreaterThan(0);
  });
});

describe('semantic mode: no caller-supplied code reaches the page', () => {
  it('evaluates JavaScript only from the Hub-authored expression builders', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const quoted = /['"`]browser_eval_js['"`]/;
    const offenders: string[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts') || /\.test\.ts$|^fake-|^harness\.ts$|^testing\.ts$/.test(name)) continue;
      if (quoted.test(strip(readFileSync(join(dir, name), 'utf8'))) && !['edge.ts', 'tool-catalog.ts'].includes(name)) offenders.push(name);
    }
    expect(offenders).toEqual([]);
    const edge = strip(readFileSync(join(dir, 'edge.ts'), 'utf8'));
    // The only call site takes an expression string produced by page-scripts.ts, and nothing exports a way to pass code.
    expect(edge.match(/call\('browser_eval_js'/g)).toHaveLength(1);
    expect(edge).toMatch(/export async function evalScript\(ctx: EdgeContext, source: string\)/);
    const computer = strip(readFileSync(join(dir, 'w365-computer.ts'), 'utf8'));
    expect(computer).not.toMatch(/browser_eval_js|evalScript\(/);
  });
});

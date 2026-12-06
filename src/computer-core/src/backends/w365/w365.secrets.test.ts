import { Secret } from '@botdesk/shared';
import type { SecretFillRequest, SecretFillResult } from '@botdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { loginPage } from '../foundry-browser/fake-pages';
import { FAKE_PASSWORD, FAKE_SECRET, FAKE_USER, createW365Harness } from './harness';
import type { W365Harness } from './harness';
import { scriptMarker } from './page-scripts';

let harness: W365Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Parameters<typeof createW365Harness>[0] = {}): Promise<W365Harness> {
  harness = await createW365Harness(options);
  return harness;
}

async function pageScreen(url: string, options: Parameters<typeof createW365Harness>[0] = {}): Promise<{ h: W365Harness; screenId: string }> {
  const h = await setup(options);
  const screen = await h.computer.openScreen({ url });
  await h.computer.snapshot(screen.id);
  return { h, screenId: screen.id };
}

const request = (overrides: Partial<SecretFillRequest> = {}): SecretFillRequest => ({
  value: FAKE_SECRET,
  kind: 'password',
  allowedDomains: ['acme.test'],
  ...overrides,
});

/** Tool names called after `index` calls had been recorded. */
const toolsSince = (h: W365Harness, index: number): string[] => h.fake.calls().slice(index).map((call) => call.tool);
const typedValues = (h: W365Harness): string[] => h.fake.calls('browser_type').map((call) => String(call.args['text']));

describe('fillSecret: domain binding comes first', () => {
  it('refuses a page on another registrable domain and sends nothing but the address read', async () => {
    const { h, screenId } = await pageScreen('https://evil.test/login');
    const before = h.fake.calls().length;
    const result = await h.computer.fillSecret(screenId, request({ ref: 'e3' }));
    expect(result).toEqual({ ok: false, reason: 'domain_mismatch', origin: 'https://evil.test', message: 'The page is not on a domain this secret may be used on.' });
    expect(toolsSince(h, before)).toEqual(['browser_get_url']);
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(h.fake.calls('type_text')).toHaveLength(0);
    expect(h.fake.calls('browser_click_ref')).toHaveLength(0);
    expect(h.fake.element('e3')?.value).toBe('');
    expect(h.fake.rawBodies.some((body) => body.includes(FAKE_PASSWORD))).toBe(false);
  });

  it('judges the registrable domain: subdomains pass, look-alike hosts do not', async () => {
    const h = await setup();
    h.fake.addPage('https://sso.acme.test/signin', loginPage('sso.acme.test'));
    h.fake.addPage('https://acme.test.evil.test/login', loginPage('acme.test.evil.test'));
    const sso = await h.computer.openScreen({ url: 'https://sso.acme.test/signin' });
    await h.computer.snapshot(sso.id);
    expect(await h.computer.fillSecret(sso.id, request({ ref: 'e3' }))).toEqual({ ok: true, origin: 'https://sso.acme.test' });
    const lookalike = await h.computer.openScreen({ url: 'https://acme.test.evil.test/login' });
    await h.computer.snapshot(lookalike.id);
    expect(await h.computer.fillSecret(lookalike.id, request({ ref: 'e3' }))).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: 'https://acme.test.evil.test' });
    expect(typedValues(h)).toHaveLength(1);
  });

  it('refuses when the address cannot be read: it fails closed', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    h.fake.failTool('browser_get_url', 'The browser is busy.', 5);
    const result = await h.computer.fillSecret(screenId, request({ ref: 'e3' }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
  });

  it('refuses a focused element inside a frame: its document cannot be inspected from the page', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/embed');
    const result = await h.computer.fillSecret(screenId, request({ ref: 'f1e3', allowedDomains: ['acme.test', 'evil.test'] }));
    expect(result).toMatchObject({ ok: false, reason: 'no_focused_input', message: 'The focused element is inside a frame, which cannot be inspected.' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    // The tab itself is on acme.test, so allowing only the frame's domain refuses before anything is touched.
    const before = h.fake.calls().length;
    expect(await h.computer.fillSecret(screenId, request({ ref: 'f1e3', allowedDomains: ['evil.test'] }))).toMatchObject({ ok: false, reason: 'domain_mismatch' });
    expect(toolsSince(h, before)).toEqual(['browser_get_url']);
  });
});

describe('fillSecret: entering a value', () => {
  it('types into the field behind a ref with the DOM tool, never with type_text, and removes its temporary tag', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    expect(await h.computer.fillSecret(screenId, request({ kind: 'username', value: new Secret(FAKE_USER), ref: 'e2' }))).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e3' }))).toEqual({ ok: true, origin: 'https://acme.test' });
    const typed = h.fake.calls('browser_type');
    expect(typed).toHaveLength(2);
    expect(typed[0]?.args['text']).toBe(FAKE_USER);
    expect(typed[1]?.args['text']).toBe(FAKE_PASSWORD);
    for (const call of typed) expect(call.args['selector']).toMatch(/^\[data-botdesk-fill="[0-9a-f]{32}"\]$/);
    expect(h.fake.calls('type_text')).toHaveLength(0);
    expect(h.fake.element('e2')?.value).toBe(FAKE_USER);
    expect(h.fake.element('e3')?.value).toBe(FAKE_PASSWORD);
    expect(h.fake.element('e2')?.fillTag).toBeUndefined();
    expect(h.fake.element('e3')?.fillTag).toBeUndefined();
    for (const source of h.fake.evaluated()) expect(scriptMarker(source)).toMatch(/^botdesk:w365-(active-tag|clear|untag)$/);
  });

  it('fills the focused element when no ref is given, and refuses when nothing is focused', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    expect(await h.computer.fillSecret(screenId, request())).toEqual({
      ok: false,
      reason: 'no_focused_input',
      message: 'No input field is focused.',
    });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    await h.computer.semantic(screenId, { type: 'click', ref: 'e3' });
    expect(await h.computer.fillSecret(screenId, request())).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(typedValues(h)).toEqual([FAKE_PASSWORD]);
  });

  it('submits with Enter on request, which signs the fake account in', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    await h.computer.fillSecret(screenId, request({ kind: 'username', value: new Secret(FAKE_USER), ref: 'e2' }));
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e3', submit: true }))).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(await h.computer.pageInfo(screenId)).toEqual({ url: 'https://acme.test/home', title: 'Acme home' });
    expect(h.fake.calls('press_keys').at(-1)?.args).toEqual({ keys: ['enter'] });
  });

  it('presses Enter inside the page when the catalog offers browser_press_keys', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login', { fake: { style: 'github' } });
    await h.computer.fillSecret(screenId, request({ ref: 'e3', submit: true }));
    expect(h.fake.calls('browser_press_keys')[0]?.args).toEqual({ keys: ['Enter'] });
    expect(h.fake.calls('press_keys')).toHaveLength(0);
  });

  it('appends instead of replacing only when the tool declares a clear parameter', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login', { fake: { style: 'github' } });
    await h.computer.semantic(screenId, { type: 'type', ref: 'e4', text: 'keep-' });
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e4', kind: 'text', clearFirst: false }))).toMatchObject({ ok: true });
    expect(h.fake.calls('browser_type')[0]?.args['clear']).toBe(false);
    expect(h.fake.element('e4')?.value).toBe(`keep-${FAKE_PASSWORD}`);
    expect(h.fake.evaluated().some((source) => scriptMarker(source) === 'botdesk:w365-clear')).toBe(false);
    await h.close();
    harness = undefined;

    // The Learn catalog declares no clear parameter for browser_type: appending is refused rather than guessed.
    for (const options of [{}, { fake: { toolsListFails: true } }]) {
      const unsupported = await pageScreen('https://acme.test/login', options);
      expect(await unsupported.h.computer.fillSecret(unsupported.screenId, request({ ref: 'e4', kind: 'text', clearFirst: false }))).toMatchObject({
        ok: false,
        reason: 'unsupported',
        message: 'Appending to a field is not supported by this backend.',
      });
      expect(unsupported.h.fake.calls('browser_type')).toHaveLength(0);
      await unsupported.h.close();
      harness = undefined;
    }
  });

  it('starts from an empty field because the typing tool may append (stale text never joins the secret)', async () => {
    for (const style of ['learn', 'github'] as const) {
      const { h, screenId } = await pageScreen('https://acme.test/login', { fake: { style } });
      await h.computer.semantic(screenId, { type: 'type', ref: 'e3', text: 'stale-text' });
      expect(h.fake.element('e3')?.value).toBe('stale-text');
      expect(await h.computer.fillSecret(screenId, request({ ref: 'e3' }))).toEqual({ ok: true, origin: 'https://acme.test' });
      expect(h.fake.element('e3')?.value, style).toBe(FAKE_PASSWORD);
      const markers = h.fake.evaluated().map((source) => scriptMarker(source));
      expect(markers.indexOf('botdesk:w365-clear')).toBeGreaterThan(markers.indexOf('botdesk:w365-active-tag'));
      for (const source of h.fake.evaluated()) expect(source).not.toContain(FAKE_PASSWORD);
      await h.close();
      harness = undefined;
    }
  });

  it('does not send the value when the field cannot be emptied', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    h.fake.failTool('browser_eval_js', 'Script blocked by policy.', 100);
    const first = await h.computer.fillSecret(screenId, request({ ref: 'e3' }));
    expect(first).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(h.fake.rawBodies.some((body) => body.includes(FAKE_PASSWORD))).toBe(false);
  });
});

describe('fillSecret: target checks', () => {
  it('types a password only into a password field', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    const result = await h.computer.fillSecret(screenId, request({ ref: 'e2' }));
    expect(result).toEqual({ ok: false, reason: 'not_password_field', origin: 'https://acme.test', message: 'The target is not a password field.' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(h.fake.element('e2')?.value).toBe('');
    expect(h.fake.element('e2')?.fillTag).toBeUndefined();
  });

  it('refuses targets that are not editable fields', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    for (const ref of ['e5', 'e8']) {
      expect(await h.computer.fillSecret(screenId, request({ ref, kind: 'text' })), ref).toMatchObject({
        ok: false,
        reason: 'target_not_found',
        message: 'The target element is not an editable field.',
      });
    }
    expect(h.fake.calls('browser_type')).toHaveLength(0);
  });

  it('reports a missing ref, a missing snapshot and a malformed ref without typing', async () => {
    const h = await setup();
    const screen = await h.computer.openScreen({ url: 'https://acme.test/login' });
    expect(await h.computer.fillSecret(screen.id, request({ ref: 'e3' }))).toMatchObject({ ok: false, reason: 'target_not_found', message: 'Take a snapshot first and use a ref from it.' });
    await h.computer.snapshot(screen.id);
    expect(await h.computer.fillSecret(screen.id, request({ ref: 'e99' }))).toMatchObject({ ok: false, reason: 'target_not_found' });
    expect(await h.computer.fillSecret(screen.id, request({ ref: 'e3"]; drop' }))).toMatchObject({ ok: false, reason: 'target_not_found', message: 'The element reference is not valid.' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
  });

  it('needs a Secret, a browser screen and a screen that exists', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    const notSecret = { ...request({ ref: 'e3' }), value: 'plain text' as unknown as Secret };
    expect(await h.computer.fillSecret(screenId, notSecret)).toMatchObject({ ok: false, reason: 'unsupported' });
    const desktop = await h.computer.openScreen({ kind: 'desktop' });
    expect(await h.computer.fillSecret(desktop.id, request())).toMatchObject({ ok: false, reason: 'unsupported', message: 'Secrets are entered into browser screens only.' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
  });
});

describe('fillSecret: the value never leaks', () => {
  it('appears in exactly one request (the typing call) and nowhere in results, events, logs, snapshots or extracts', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    const result = await h.computer.fillSecret(screenId, request({ ref: 'e3', secretName: 'acme-password' }));
    expect(result).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(h.fake.rawBodies.filter((body) => body.includes(FAKE_PASSWORD))).toHaveLength(1);
    const typing = h.fake.rawBodies.find((body) => body.includes(FAKE_PASSWORD)) ?? '';
    expect(JSON.parse(typing)).toMatchObject({ method: 'tools/call', params: { name: 'browser_type' } });
    // The secret name is a server-side-store concept this backend does not have: it is not forwarded either.
    expect(h.fake.rawBodies.some((body) => body.includes('acme-password'))).toBe(false);
    const snapshot = await h.computer.snapshot(screenId);
    const extract = await h.computer.extract(screenId);
    const everything = JSON.stringify([result, snapshot, extract, h.events, h.logs, await h.computer.status(), await h.computer.listScreens()]);
    expect(everything).not.toContain(FAKE_PASSWORD);
    expect(snapshot.text).toContain('- textbox "Password" [ref=e3] [focused]: [redacted]');
  });

  it('maps every service failure to a fixed message that cannot echo the value', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    h.fake.failTool('browser_type', `Cannot type ${FAKE_PASSWORD} into the field`, 3);
    const result = await h.computer.fillSecret(screenId, request({ ref: 'e3' }));
    expect(result).toEqual({ ok: false, reason: 'unsupported', origin: 'https://acme.test', message: 'The value could not be entered into the field.' });
    expect(JSON.stringify([result, h.logs, h.events])).not.toContain(FAKE_PASSWORD);
    // The temporary tag is removed even though typing failed.
    expect(h.fake.element('e3')?.fillTag).toBeUndefined();
  });

  it('fails closed when the page cannot be inspected', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    h.fake.failTool('browser_eval_js', 'Script blocked by policy.', 5);
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e3' }))).toMatchObject({
      ok: false,
      reason: 'unsupported',
      message: 'The page could not be inspected, so the secret was not entered.',
    });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
  });

  it('never throws: an unexpected failure becomes a fixed, secret-free result', async () => {
    const { h, screenId } = await pageScreen('https://acme.test/login');
    h.fake.evict();
    h.fake.failMcp(500, { times: 100 });
    const result: SecretFillResult = await h.computer.fillSecret(screenId, request({ ref: 'e3' }));
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, h.logs])).not.toContain(FAKE_PASSWORD);
  });
});

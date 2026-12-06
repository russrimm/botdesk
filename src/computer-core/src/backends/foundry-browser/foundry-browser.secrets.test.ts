import { Secret } from '@botdesk/shared';
import type { SecretFillRequest } from '@botdesk/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAKE_PASSWORD, FAKE_USER, createFoundryHarness, refOf } from './harness';
import type { FoundryHarness } from './harness';

let harness: FoundryHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const MUTATING = ['browser_type', 'browser_press_key', 'browser_click', 'browser_fill_form', 'browser_select_option', 'browser_file_upload', 'browser_navigate'];

const request = (over: Partial<SecretFillRequest> = {}): SecretFillRequest => ({
  value: new Secret('unused-fake-value'),
  kind: 'text',
  allowedDomains: ['acme.test'],
  ...over,
});

async function openLogin(
  url = 'https://acme.test/login',
  options: Parameters<typeof createFoundryHarness>[0] = {},
): Promise<{ h: FoundryHarness; screenId: string; user: string; pass: string; search: string }> {
  harness = await createFoundryHarness(options);
  const screen = await harness.computer.openScreen({ url });
  const snapshot = await harness.computer.snapshot(screen.id);
  const find = (pattern: RegExp): string => {
    try {
      return refOf(snapshot.text, pattern);
    } catch {
      return ''; // not a login page
    }
  };
  return { h: harness, screenId: screen.id, user: find(/textbox "Username"/), pass: find(/textbox "Password"/), search: find(/textbox "Search"/) };
}

/** Everything the harness could have recorded, serialized, for leak checks. */
function everything(h: FoundryHarness): string {
  return JSON.stringify([h.events, h.logs]);
}

function leaked(h: FoundryHarness, needle: string): boolean {
  return h.fake.rawBodies.some((body) => body.includes(needle)) || everything(h).includes(needle);
}

describe('fillSecret through the workspace secret store (server-side)', () => {
  it('types only the secret NAME; the store enters the value; the Hub never reveals or sees it', async () => {
    const { h, screenId, user, pass } = await openLogin();
    const placeholder = new Secret('hub-side-placeholder-never-typed');
    const reveal = vi.spyOn(placeholder, 'reveal');
    const sessionId = h.fake.onlySessionId();

    const markersBefore = h.fake.evaluatedMarkers().length;
    const username = await h.computer.fillSecret(screenId, request({ ref: user, kind: 'username', secretName: 'acme-username', value: placeholder }));
    const password = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', secretName: 'acme-password', value: placeholder }));
    expect(username).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(password).toEqual({ ok: true, origin: 'https://acme.test' });

    // The browser holds the real values (injected server-side) ...
    expect(h.fake.element(sessionId, user)?.value).toBe(FAKE_USER);
    expect(h.fake.element(sessionId, pass)?.value).toBe(FAKE_PASSWORD);
    // ... but no request, result, event or log ever carried the password, and the Hub never revealed anything.
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);
    expect(reveal).not.toHaveBeenCalled();
    expect(h.fake.calls('browser_type').map((c) => c.args['text'])).toEqual(['acme-username', 'acme-password']);
    // Probe, literal-echo check, and (for the password only) the secret marker.
    expect(h.fake.evaluatedMarkers().slice(markersBefore)).toEqual([
      'botdesk:field-probe',
      'botdesk:literal-echo',
      'botdesk:field-probe',
      'botdesk:literal-echo',
      'botdesk:mark-secret',
    ]);

    // The next snapshot shows the username (not secret) but never the password.
    const after = await h.computer.snapshot(screenId);
    expect(after.text).toMatch(new RegExp(`- textbox "Username" (\\[active\\] )?\\[ref=${user}\\]: ${FAKE_USER}`));
    expect(after.text).toMatch(new RegExp(`- textbox "Password" (\\[active\\] )?\\[ref=${pass}\\]: \\[redacted\\]`));
    expect(JSON.stringify(after)).not.toContain(FAKE_PASSWORD);
  });

  it('signs in end to end: the name is typed, the literal-echo check passes, Enter submits', async () => {
    const { h, screenId, user, pass } = await openLogin();
    await h.computer.fillSecret(screenId, request({ ref: user, kind: 'username', secretName: 'acme-username' }));
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', secretName: 'acme-password', submit: true }));
    expect(result).toMatchObject({ ok: true });
    expect(h.fake.calls('browser_press_key').at(-1)?.args).toEqual({ browserSessionId: 'bs-1', key: 'Enter' });
    expect(await h.computer.pageInfo(screenId)).toEqual({ url: 'https://acme.test/home', title: 'Acme home' });
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);
  });

  it('detects a store that did not substitute the name, clears the field and reports it', async () => {
    const { h, screenId, pass } = await openLogin();
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', secretName: 'acme-not-registered' }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported', origin: 'https://acme.test' });
    expect(result.message).toMatch(/did not enter the named secret/);
    expect(h.fake.element(h.fake.onlySessionId(), pass)?.value).toBe('');
    expect(h.fake.calls('browser_type').map((c) => c.args['text'])).toEqual(['acme-not-registered', '']);
  });

  it('does not press Enter when the name was not substituted', async () => {
    const { h, screenId, pass } = await openLogin();
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', secretName: 'acme-not-registered', submit: true }));
    expect(result).toMatchObject({ ok: false });
    expect(h.fake.calls('browser_press_key')).toHaveLength(0);
  });

  it('is not fooled by a name registered for another domain (the store enforces its own allow list)', async () => {
    const { h, screenId } = await openLogin('https://example.com/');
    const snapshot = await h.computer.snapshot(screenId);
    const comment = refOf(snapshot.text, /textbox "Comment"/);
    const result = await h.computer.fillSecret(screenId, request({ ref: comment, kind: 'text', secretName: 'acme-username', allowedDomains: ['example.com'] }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(h.fake.element(h.fake.onlySessionId(), comment)?.value).toBe('');
  });

  it('refuses secret names when no secret store is configured', async () => {
    const { h, screenId, pass } = await openLogin('https://acme.test/login', { computer: { secretStoreId: undefined } });
    const before = h.fake.calls().length;
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', secretName: 'acme-password' }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(result.message).toMatch(/secret store/i);
    expect(h.fake.calls()).toHaveLength(before);
  });

  it('reserves secret names: a model cannot type them with the ordinary type action', async () => {
    const { h, screenId, user, search } = await openLogin('https://acme.test/login', { computer: { secretNames: ['acme-extra'] } });
    await h.computer.fillSecret(screenId, request({ ref: user, kind: 'username', secretName: 'acme-username' }));
    const typed = h.fake.calls('browser_type').length;
    for (const text of ['acme-username', ' acme-extra ']) {
      expect(await h.computer.semantic(screenId, { type: 'type', ref: search, text }), text).toMatchObject({ ok: false, error: expect.stringMatching(/reserved/) });
    }
    expect(h.fake.calls('browser_type')).toHaveLength(typed);
    expect(await h.computer.semantic(screenId, { type: 'type', ref: search, text: 'harmless' })).toMatchObject({ ok: true });
  });
});

describe('fillSecret with a value (no secret store)', () => {
  it('types the revealed value with browser_type; the value is only in that request and nowhere else', async () => {
    const { h, screenId, user, pass } = await openLogin();
    const sessionId = h.fake.onlySessionId();
    await h.computer.fillSecret(screenId, request({ ref: user, kind: 'username', value: new Secret(FAKE_USER) }));
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', value: new Secret(FAKE_PASSWORD) }));
    expect(result).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(h.fake.element(sessionId, pass)?.value).toBe(FAKE_PASSWORD);

    const carrying = h.fake.rawBodies.filter((body) => body.includes(FAKE_PASSWORD)).map((body) => (JSON.parse(body) as { params: { name: string } }).params.name);
    expect(carrying).toEqual(['browser_type']);
    expect(everything(h)).not.toContain(FAKE_PASSWORD);
    expect(JSON.stringify(result)).not.toContain(FAKE_PASSWORD);
    // Hub-side functions never carry values either.
    for (const call of h.fake.calls('browser_evaluate')) expect(JSON.stringify(call)).not.toContain(FAKE_PASSWORD);
  });

  it('works without a configured secret store and can submit in the same call', async () => {
    const { h, screenId, user, pass } = await openLogin('https://acme.test/login', { computer: { secretStoreId: undefined } });
    await h.computer.fillSecret(screenId, request({ ref: user, kind: 'username', value: new Secret(FAKE_USER) }));
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', value: new Secret(FAKE_PASSWORD), submit: true }));
    expect(result).toMatchObject({ ok: true });
    expect(h.fake.calls('browser_type').at(-1)?.args).toMatchObject({ target: pass, submit: true });
    expect(await h.computer.pageInfo(screenId)).toMatchObject({ url: 'https://acme.test/home' });
  });

  it('never lets service error text reach the result, the events or the logs', async () => {
    const { h, screenId, pass } = await openLogin();
    h.fake.failNext('browser_type', { code: 'ActionFailed', message: `could not type ${FAKE_PASSWORD} into the field` });
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', value: new Secret(FAKE_PASSWORD) }));
    expect(result).toEqual({ ok: false, reason: 'unsupported', origin: 'https://acme.test', message: 'The value could not be entered into the field.' });
    expect(everything(h)).not.toContain(FAKE_PASSWORD);
    expect(JSON.stringify(result)).not.toContain(FAKE_PASSWORD);

    h.fake.failNext('browser_type', { code: 'ElementNotFound', message: `lost ${FAKE_PASSWORD}` });
    expect(await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', value: new Secret(FAKE_PASSWORD) }))).toMatchObject({ ok: false, reason: 'target_not_found' });
    expect(everything(h)).not.toContain(FAKE_PASSWORD);
  });

  it('refuses unsupported requests before touching the page', async () => {
    const { h, screenId, user } = await openLogin();
    const before = h.fake.calls().length;
    expect(await h.computer.fillSecret(screenId, request({ ref: user, clearFirst: false }))).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await h.computer.fillSecret(screenId, { kind: 'text', allowedDomains: ['acme.test'], ref: user } as unknown as SecretFillRequest)).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e1; drop table' }))).toMatchObject({ ok: false, reason: 'target_not_found' });
    expect(h.fake.calls()).toHaveLength(before);
  });
});

describe('fillSecret domain binding and field checks', () => {
  it('refuses on a page outside allowedDomains before anything is typed, for both paths', async () => {
    const { h, screenId, user, pass } = await openLogin('https://evil.test/login');
    const mark = h.fake.calls().length;
    const named = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', secretName: 'acme-password' }));
    const valued = await h.computer.fillSecret(screenId, request({ ref: user, kind: 'username', value: new Secret(FAKE_PASSWORD) }));
    for (const result of [named, valued]) {
      expect(result).toEqual({ ok: false, reason: 'domain_mismatch', origin: 'https://evil.test', message: 'The page is not on a domain this secret may be used on.' });
    }
    // Only the address was read: no probe, no typing, nothing that could carry a name or a value.
    expect(h.fake.calls().slice(mark)).toEqual([
      { tool: 'browser_tabs', args: { browserSessionId: 'bs-1', action: 'list' } },
      { tool: 'browser_tabs', args: { browserSessionId: 'bs-1', action: 'list' } },
    ]);
    for (const tool of MUTATING) expect(h.fake.calls(tool).filter((c) => JSON.stringify(c).includes('acme-password') || JSON.stringify(c).includes(FAKE_PASSWORD))).toEqual([]);
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);
    expect(h.fake.rawBodies.some((body) => body.includes('acme-password'))).toBe(false);
    expect(h.fake.element(h.fake.onlySessionId(), pass)?.value).toBe('');
  });

  it('judges registrable domains, so subdomains match and look-alikes do not', async () => {
    harness = await createFoundryHarness();
    harness.fake.addPage('https://login.acme.test/signin', { title: 'Sub', elements: [{ role: 'textbox', name: 'Username', inputType: 'text' }] });
    harness.fake.addPage('https://acme.test.evil.test/signin', { title: 'Lookalike', elements: [{ role: 'textbox', name: 'Username', inputType: 'text' }] });
    const sub = await harness.computer.openScreen({ url: 'https://login.acme.test/signin' });
    expect(await harness.computer.fillSecret(sub.id, request({ ref: 'e1', kind: 'username', value: new Secret(FAKE_USER) }))).toMatchObject({ ok: true, origin: 'https://login.acme.test' });
    const fake = await harness.computer.openScreen({ url: 'https://acme.test.evil.test/signin' });
    expect(await harness.computer.fillSecret(fake.id, request({ ref: 'e1', kind: 'username', value: new Secret(FAKE_USER) }))).toMatchObject({ ok: false, reason: 'domain_mismatch' });
    // An empty allow list never matches.
    expect(await harness.computer.fillSecret(sub.id, request({ ref: 'e1', allowedDomains: [] }))).toMatchObject({ ok: false, reason: 'domain_mismatch' });
  });

  it('judges the document that owns the element: a foreign iframe on an allowed page is refused', async () => {
    const { h, screenId } = await openLogin('https://acme.test/embed');
    const snapshot = await h.computer.snapshot(screenId);
    const card = refOf(snapshot.text, /textbox "Card password"/);
    expect(card).toMatch(/^f1e/);
    const mark = h.fake.calls().length;
    const result = await h.computer.fillSecret(screenId, request({ ref: card, kind: 'password', value: new Secret(FAKE_PASSWORD) }));
    expect(result).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: 'https://evil.test' });
    expect(h.fake.calls('browser_type').slice(0)).toHaveLength(0);
    expect(h.fake.calls().slice(mark).map((c) => c.tool)).toEqual(['browser_tabs', 'browser_evaluate']);
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);
  });

  it('types passwords only into password fields', async () => {
    const { h, screenId, user, search } = await openLogin();
    for (const ref of [user, search]) {
      const result = await h.computer.fillSecret(screenId, request({ ref, kind: 'password', value: new Secret(FAKE_PASSWORD) }));
      expect(result).toMatchObject({ ok: false, reason: 'not_password_field', origin: 'https://acme.test' });
    }
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);
  });

  it('reports missing and non-editable targets', async () => {
    const { h, screenId } = await openLogin();
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e404' }))).toMatchObject({ ok: false, reason: 'target_not_found' });
    expect(await h.computer.fillSecret(screenId, request({ ref: 'e1' }))).toMatchObject({ ok: false, reason: 'target_not_found', message: 'The target element is not an editable field.' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
  });

  it('fails closed when the page cannot be inspected', async () => {
    const { h, screenId, pass } = await openLogin('https://acme.test/login', { fake: { disabledTools: ['browser_evaluate'] } });
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', value: new Secret(FAKE_PASSWORD) }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);
  });

  it('refuses when the address cannot be read or the session is gone', async () => {
    const { h, screenId, pass } = await openLogin();
    h.fake.expireSession('bs-1');
    const result = await h.computer.fillSecret(screenId, request({ ref: pass, kind: 'password', value: new Secret(FAKE_PASSWORD) }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(h.events).toContainEqual({ type: 'screen-closed', screenId });
  });
});

describe('fillSecret into the focused element', () => {
  it('tags the focused element for the duration of the fill and removes the tag', async () => {
    const { h, screenId, user } = await openLogin();
    await h.computer.semantic(screenId, { type: 'click', ref: user });
    const markersBefore = h.fake.evaluatedMarkers().length;
    const result = await h.computer.fillSecret(screenId, request({ kind: 'username', value: new Secret(FAKE_USER) }));
    expect(result).toEqual({ ok: true, origin: 'https://acme.test' });
    const typed = h.fake.calls('browser_type').at(-1)?.args;
    expect(typed?.['target']).toMatch(/^\[data-botdesk-fill="[0-9a-f]{32}"\]$/);
    expect(typed?.['text']).toBe(FAKE_USER);
    const element = h.fake.element(h.fake.onlySessionId(), user);
    expect(element?.value).toBe(FAKE_USER);
    expect(element?.fillTag).toBeUndefined();
    expect(h.fake.evaluatedMarkers().slice(markersBefore)).toEqual(['botdesk:active-tag', 'botdesk:untag']);
  });

  it('marks a focused non-username fill as secret so later snapshots redact it', async () => {
    const { h, screenId, pass } = await openLogin();
    await h.computer.semantic(screenId, { type: 'click', ref: pass });
    expect(await h.computer.fillSecret(screenId, request({ kind: 'password', value: new Secret(FAKE_PASSWORD) }))).toMatchObject({ ok: true });
    const element = h.fake.element(h.fake.onlySessionId(), pass);
    expect(element?.secretMark).toBe(true);
    expect(element?.fillTag).toBeUndefined();
  });

  it('reports no focus, a focused frame, and wrong field kinds (always cleaning up the tag)', async () => {
    const { h, screenId, user } = await openLogin();
    expect(await h.computer.fillSecret(screenId, request({ value: new Secret(FAKE_USER) }))).toMatchObject({ ok: false, reason: 'no_focused_input' });
    await h.computer.semantic(screenId, { type: 'click', ref: user });
    expect(await h.computer.fillSecret(screenId, request({ kind: 'password', value: new Secret(FAKE_PASSWORD) }))).toMatchObject({ ok: false, reason: 'not_password_field' });
    expect(h.fake.element(h.fake.onlySessionId(), user)?.fillTag).toBeUndefined();
    expect(h.fake.calls('browser_type')).toHaveLength(0);
    expect(leaked(h, FAKE_PASSWORD)).toBe(false);

    const embed = await h.computer.openScreen({ url: 'https://acme.test/embed' });
    const snapshot = await h.computer.snapshot(embed.id);
    await h.computer.semantic(embed.id, { type: 'click', ref: refOf(snapshot.text, /textbox "Card password"/) });
    const framed = await h.computer.fillSecret(embed.id, request({ value: new Secret(FAKE_PASSWORD) }));
    expect(framed).toMatchObject({ ok: false, reason: 'no_focused_input' });
    expect(framed.message).toMatch(/frame/);
  });
});

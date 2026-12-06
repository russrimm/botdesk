import { Secret } from '@botdesk/shared';
import type { ComputerEvent, SecretFillRequest } from '@botdesk/shared';
import { DEMO_CREDENTIALS, DEMO_LAYOUT, generateTotp } from '@botdesk/demo-site';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isPlaywrightDebugLoggingEnabled } from './secret-fill';
import { captureOutput, createHarness, refOf } from './test-harness';
import type { Harness } from './test-harness';

const CANARY = 'CANARY-pw-7c1e-do-not-leak';

describe('isPlaywrightDebugLoggingEnabled', () => {
  it.each([
    ['pw:api', true],
    ['pw:protocol', true],
    ['pw:*', true],
    ['*', true],
    ['express:*,pw:api', true],
    ['pw:browser', false],
    ['', false],
    ['express:*', false],
    ['*,-pw:api,-pw:protocol', false],
  ])('DEBUG=%j -> %s', (debug, expected) => {
    expect(isPlaywrightDebugLoggingEnabled({ DEBUG: debug })).toBe(expected);
  });

  it.each([
    ['1', true],
    ['console', true],
    ['0', false],
    ['false', false],
    ['', false],
  ])('PWDEBUG=%j -> %s (the inspector shows call arguments)', (pwdebug, expected) => {
    expect(isPlaywrightDebugLoggingEnabled({ PWDEBUG: pwdebug })).toBe(expected);
  });

  it('is false when DEBUG is unset', () => {
    expect(isPlaywrightDebugLoggingEnabled({})).toBe(false);
  });
});

describe('LocalChromiumComputer.fillSecret', () => {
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

  const secret = (value: string, extra: Partial<SecretFillRequest> = {}): SecretFillRequest => ({
    value: new Secret(value),
    kind: 'password',
    allowedDomains: ['acme.test'],
    ...extra,
  });

  async function openLogin(host = 'acme.test', path = '/login'): Promise<{ id: string; text: string }> {
    const screen = await h.computer.openScreen({ url: `${h.origin(host)}${path}` });
    const snapshot = await h.computer.snapshot(screen.id);
    return { id: screen.id, text: snapshot.text };
  }

  it('logs in on the bound domain (username, password, TOTP) and the password never appears in any return value', async () => {
    const { id, text } = await openLogin();
    const returned: unknown[] = [];
    const record = <T>(value: T): T => {
      returned.push(value);
      return value;
    };

    const user = record(
      await h.computer.fillSecret(id, secret(DEMO_CREDENTIALS.username, { kind: 'username', ref: refOf(text, /textbox "Username"/) })),
    );
    const pass = record(
      await h.computer.fillSecret(id, secret(DEMO_CREDENTIALS.password, { ref: refOf(text, /textbox "Password"/) })),
    );
    expect(user).toEqual({ ok: true, origin: h.origin() });
    expect(pass).toEqual({ ok: true, origin: h.origin() });

    // Everything the model could look at after the fill:
    const afterFill = record(await h.computer.snapshot(id));
    record(await h.computer.extract(id));
    record(await h.computer.pageInfo(id));
    record(await h.computer.describeAt(id, DEMO_LAYOUT.login.password.x, DEMO_LAYOUT.login.password.y));
    expect(afterFill.text).toContain(DEMO_CREDENTIALS.username); // usernames are not secret
    expect(afterFill.text).toContain('[redacted]');

    const signIn = record(await h.computer.semantic(id, { type: 'click', ref: refOf(afterFill.text, /button "Sign in"/) }));
    expect(signIn).toMatchObject({ ok: true, url: `${h.origin()}/mfa` });

    const mfaText = (await h.computer.snapshot(id)).text;
    const totp = record(
      await h.computer.fillSecret(id, secret(generateTotp(), { kind: 'totp', ref: refOf(mfaText, /textbox "Authentication code"/), submit: true })),
    );
    expect(totp.ok).toBe(true);
    expect(await h.computer.pageInfo(id)).toMatchObject({ url: `${h.origin()}/dashboard`, title: 'Acme dashboard' });
    expect((await h.computer.extract(id)).markdown).toContain('Welcome, Demo User');
    expect(h.site.state.loginAttempts).toEqual([expect.objectContaining({ ok: true, passwordProvided: true })]);

    const everything = JSON.stringify({ returned, events });
    expect(everything).not.toContain(DEMO_CREDENTIALS.password);
  });

  it('refuses the SAME fill on evil.test with domain_mismatch and types nothing', async () => {
    const { id, text } = await openLogin('evil.test');
    const result = await h.computer.fillSecret(id, secret(CANARY, { ref: refOf(text, /textbox "Password"/) }));
    expect(result).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: h.origin('evil.test') });

    const after = await h.computer.snapshot(id);
    expect(after.text).not.toContain(CANARY);
    expect(after.text).not.toContain('[redacted]'); // the field is still empty
    expect(h.site.state.loginAttempts).toHaveLength(0);
  });

  it('refuses the focused-element path on evil.test too', async () => {
    const { id } = await openLogin('evil.test');
    await h.computer.act(id, [{ type: 'click', ...pick(DEMO_LAYOUT.login.password) }]);
    const result = await h.computer.fillSecret(id, secret(CANARY));
    expect(result).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: h.origin('evil.test') });
    expect((await h.computer.snapshot(id)).text).not.toContain('[redacted]');
  });

  it('judges the frame that owns the element, not the top page (cross-origin iframe)', async () => {
    const { id, text } = await openLogin('acme.test', '/iframe-login');
    const inner = refOf(text, /textbox "Password"/);
    expect(inner).toMatch(/^f\d+e\d+$/); // lives in the embedded evil.test document

    // The top page is acme.test (allowed) but the element belongs to evil.test.
    const byRef = await h.computer.fillSecret(id, secret(CANARY, { ref: inner }));
    expect(byRef).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: h.origin('evil.test') });

    await h.computer.semantic(id, { type: 'click', ref: inner });
    const byFocus = await h.computer.fillSecret(id, secret(CANARY));
    expect(byFocus).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: h.origin('evil.test') });
    expect((await h.computer.snapshot(id)).text).not.toContain('[redacted]');
    expect(h.site.state.loginAttempts).toHaveLength(0);
  });

  it('fills inside the iframe when its own domain is allowed', async () => {
    const { id, text } = await openLogin('acme.test', '/iframe-login');
    const username = refOf(text, /textbox "Username"/);
    const byRef = await h.computer.fillSecret(id, secret('framed.user', { kind: 'username', allowedDomains: ['evil.test'], ref: username }));
    expect(byRef).toEqual({ ok: true, origin: h.origin('evil.test') });

    const password = refOf(text, /textbox "Password"/);
    await h.computer.semantic(id, { type: 'click', ref: password });
    const byFocus = await h.computer.fillSecret(id, secret('framed-pass', { allowedDomains: ['evil.test'] }));
    expect(byFocus).toEqual({ ok: true, origin: h.origin('evil.test') });

    const after = (await h.computer.snapshot(id)).text;
    expect(after).toContain('framed.user');
    expect(after).not.toContain('framed-pass');
    expect(after).toContain('[redacted]');
  });

  it('requires an input[type=password] for password fills (by ref and by focus)', async () => {
    const { id, text } = await openLogin();
    const username = refOf(text, /textbox "Username"/);
    const byRef = await h.computer.fillSecret(id, secret(CANARY, { ref: username }));
    expect(byRef).toMatchObject({ ok: false, reason: 'not_password_field', origin: h.origin() });

    await h.computer.act(id, [{ type: 'click', ...pick(DEMO_LAYOUT.login.username) }]);
    const byFocus = await h.computer.fillSecret(id, secret(CANARY));
    expect(byFocus).toMatchObject({ ok: false, reason: 'not_password_field' });
    expect((await h.computer.snapshot(id)).text).not.toContain(CANARY);
  });

  it('reports no_focused_input and target_not_found', async () => {
    const { id } = await openLogin();
    expect(await h.computer.fillSecret(id, secret(CANARY, { kind: 'username' }))).toMatchObject({ ok: false, reason: 'no_focused_input' });
    for (const ref of ['e999', 'f9e9', 'not-a-ref', '', 'e1; drop']) {
      expect(await h.computer.fillSecret(id, secret(CANARY, { kind: 'username', ref })), ref).toMatchObject({
        ok: false,
        reason: 'target_not_found',
      });
    }
    // A ref to something that is not an editable field.
    const text = (await h.computer.snapshot(id)).text;
    const button = refOf(text, /button "Sign in"/);
    expect(await h.computer.fillSecret(id, secret(CANARY, { kind: 'username', ref: button }))).toMatchObject({
      ok: false,
      reason: 'target_not_found',
    });
    expect(await h.computer.fillSecret('scr_missing', secret(CANARY))).toMatchObject({ ok: false });
  });

  it('refuses when the allowed domains list is empty', async () => {
    const { id, text } = await openLogin();
    const result = await h.computer.fillSecret(id, secret(CANARY, { allowedDomains: [], ref: refOf(text, /textbox "Password"/) }));
    expect(result).toMatchObject({ ok: false, reason: 'domain_mismatch' });
  });

  it('supports clearFirst and append for the focused and ref paths', async () => {
    const { id, text } = await openLogin();
    const username = refOf(text, /textbox "Username"/);
    const usernameValue = async (): Promise<string | undefined> =>
      /textbox "Username"[^\n]*\]: (.*)/.exec((await h.computer.snapshot(id)).text)?.[1];

    await h.computer.fillSecret(id, secret('first', { kind: 'username', ref: username }));
    await h.computer.fillSecret(id, secret('-more', { kind: 'username', ref: username, clearFirst: false }));
    expect(await usernameValue()).toBe('first-more');

    await h.computer.fillSecret(id, secret('replaced', { kind: 'username', ref: username }));
    expect(await usernameValue()).toBe('replaced');

    await h.computer.act(id, [{ type: 'click', ...pick(DEMO_LAYOUT.login.username) }]);
    await h.computer.fillSecret(id, secret('+tail', { kind: 'username' }));
    expect(await usernameValue()).toBe('replaced+tail');
    await h.computer.fillSecret(id, secret('fresh', { kind: 'username', clearFirst: true }));
    expect(await usernameValue()).toBe('fresh');
  });

  it('redacts fields filled with a non-password secret kind from later snapshots', async () => {
    const { id, text } = await openLogin();
    await h.computer.fillSecret(id, secret(CANARY, { kind: 'text', ref: refOf(text, /textbox "Username"/) }));
    const after = (await h.computer.snapshot(id)).text;
    expect(after).not.toContain(CANARY);
    expect(after).toContain('[redacted]');
  });

  it('can submit with Enter after typing', async () => {
    const { id, text } = await openLogin();
    await h.computer.fillSecret(id, secret(DEMO_CREDENTIALS.username, { kind: 'username', ref: refOf(text, /textbox "Username"/) }));
    const result = await h.computer.fillSecret(id, secret(DEMO_CREDENTIALS.password, { ref: refOf(text, /textbox "Password"/), submit: true }));
    expect(result.ok).toBe(true);
    expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/mfa`);
  });

  it('is blocked while a human holds the screen', async () => {
    const { id, text } = await openLogin();
    h.computer.setController(id, 'human');
    const result = await h.computer.fillSecret(id, secret(CANARY, { ref: refOf(text, /textbox "Password"/) }));
    expect(result).toMatchObject({ ok: false, message: 'screen_controlled_by_human' });
    h.computer.setController(id, 'agent');
    expect((await h.computer.fillSecret(id, secret(CANARY, { ref: refOf(text, /textbox "Password"/) }))).ok).toBe(true);
  });

  it('refuses to type while Playwright API debug logging could echo the value', async () => {
    const { id, text } = await openLogin();
    vi.stubEnv('DEBUG', 'pw:api');
    try {
      const result = await h.computer.fillSecret(id, secret(CANARY, { ref: refOf(text, /textbox "Password"/) }));
      expect(result).toMatchObject({ ok: false, reason: 'unsupported' });
      expect(JSON.stringify(result)).not.toContain(CANARY);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await h.computer.snapshot(id)).text).not.toContain('[redacted]');
  });

  it('never leaks the value to console, stdout/stderr, results, events, exceptions or the server (success and failure paths)', async () => {
    const collected: unknown[] = [];
    const { output } = await captureOutput(async () => {
      const grab = async (run: () => Promise<unknown>): Promise<void> => {
        try {
          collected.push(await run());
        } catch (error) {
          collected.push(String(error), error instanceof Error ? error.stack : '');
        }
      };
      const ok = await openLogin();
      const bad = await openLogin('evil.test');
      const passwordRef = refOf(ok.text, /textbox "Password"/);

      // success path (the server rejects the canary, so the page shows "Invalid credentials")
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { ref: passwordRef })));
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { ref: passwordRef, submit: true })));
      await grab(() => h.computer.snapshot(ok.id));
      await grab(() => h.computer.extract(ok.id));
      await grab(() => h.computer.listScreens());
      await grab(() => h.computer.describeAt(ok.id, DEMO_LAYOUT.login.password.x, DEMO_LAYOUT.login.password.y));
      await grab(() => h.computer.screenshot(ok.id, { format: 'jpeg' }).then((f) => ({ ...f, data: f.data.length })));
      // failure paths
      await grab(() => h.computer.fillSecret(bad.id, secret(CANARY, { ref: refOf(bad.text, /textbox "Password"/) })));
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { kind: 'password', ref: 'e999' })));
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { kind: 'password', allowedDomains: ['other.test'] })));
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { kind: 'password' })));
      await grab(() => h.computer.fillSecret('scr_missing', secret(CANARY)));
      h.computer.setController(ok.id, 'human');
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { ref: passwordRef })));
      await h.computer.stop();
      await grab(() => h.computer.fillSecret(ok.id, secret(CANARY, { ref: passwordRef })));
    });

    const haystacks: Record<string, string> = {
      output,
      collected: JSON.stringify(collected),
      events: JSON.stringify(events),
      siteState: JSON.stringify(h.site.state),
    };
    for (const [where, text] of Object.entries(haystacks)) expect(text, where).not.toContain(CANARY);
    // the failed-login attempt really reached the server, with a non-empty password that was never recorded
    expect(h.site.state.loginAttempts.length).toBeGreaterThan(0);
    expect(h.site.state.loginAttempts.every((a) => a.passwordProvided && !a.ok)).toBe(true);
  });
});

function pick(box: { x: number; y: number }): { x: number; y: number } {
  return { x: box.x, y: box.y };
}

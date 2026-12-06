import { BotdeskError, Secret } from '@botdesk/shared';
import type { ComputerAction } from '@botdesk/shared';
import type { TokenCredential } from '@azure/identity';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEndpoint } from './endpoint';
import { resolveFps } from './frame-feed';
import { FoundryBrowserComputer } from './foundry-browser-computer';
import { API_KEY, createFoundryHarness, refOf, waitFor } from './harness';
import type { FoundryHarness } from './harness';

let harness: FoundryHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Parameters<typeof createFoundryHarness>[0] = {}): Promise<FoundryHarness> {
  harness = await createFoundryHarness(options);
  return harness;
}

describe('FoundryBrowserComputer: identity, options and authentication', () => {
  it('advertises the semantic-only, embed-takeover, ephemeral capability set', async () => {
    const { computer } = await setup();
    expect(computer.backend).toBe('foundry-browser');
    expect(computer.capabilities).toEqual({
      pixel: false,
      semantic: true,
      shell: false,
      files: false,
      desktopApps: false,
      multiScreen: true,
      frameStreaming: 'poll',
      takeover: 'embed',
      state: 'ephemeral',
      serverSideSecrets: true,
    });
  });

  it('builds the documented endpoint and refuses unsafe ones', () => {
    expect(buildEndpoint({ workspaceId: '00000000-0000-0000-0000-000000000000', region: 'eastus' }).href).toBe(
      'https://eastus.mcp.playwright.microsoft.com/playwrightworkspaces/00000000-0000-0000-0000-000000000000/mcp',
    );
    expect(() => buildEndpoint({ workspaceId: 'ws', region: 'East US/../x' })).toThrow(BotdeskError);
    expect(() => buildEndpoint({ workspaceId: 'ws/../x', region: 'eastus' })).toThrow(BotdeskError);
    expect(() => buildEndpoint({ workspaceId: 'ws', region: 'eastus', endpoint: 'http://example.com/mcp' })).toThrow(/https/);
    expect(buildEndpoint({ workspaceId: 'ws', region: 'eastus', endpoint: 'http://127.0.0.1:9/mcp' }).port).toBe('9');
    expect(
      () => new FoundryBrowserComputer({ id: '', workspaceId: 'ws', region: 'eastus', auth: { kind: 'token', token: new Secret('x') } }),
    ).toThrow(/computer id/);
  });

  it('sends a workspace access token raw in x-api-key (no Bearer) and the secret store id header', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    const initialize = fake.messages.find((m) => m.method === 'initialize');
    expect(initialize?.headers['x-api-key']).toBe(API_KEY);
    expect(initialize?.headers['authorization']).toBeUndefined();
    expect(initialize?.headers['x-ms-secret-store-id']).toBe('store-test-0001');
    expect(fake.messages.map((m) => m.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  });

  it('asks the Entra credential for a token on every request and sends it as a bearer token', async () => {
    const getToken = vi.fn(async (_scopes: string | string[]) => ({ token: 'entra-token-fake-1', expiresOnTimestamp: Date.now() + 3_600_000 }));
    const credential = { getToken } as unknown as TokenCredential;
    const { computer, fake } = await setup({
      fake: { apiKey: undefined as unknown as string, bearerToken: 'entra-token-fake-1' },
      computer: { auth: { kind: 'entra', credential } },
    });
    await computer.openScreen();
    expect(getToken).toHaveBeenCalled();
    expect(getToken.mock.calls[0]?.[0]).toBe('https://mcp.playwright.microsoft.com/.default');
    expect(getToken.mock.calls.length).toBeGreaterThanOrEqual(fake.messages.length);
    for (const message of fake.messages) {
      expect(message.headers['authorization']).toBe('Bearer entra-token-fake-1');
      expect(message.headers['x-api-key']).toBeUndefined();
    }
  });

  it('requests the delegated scope when asked to', async () => {
    const getToken = vi.fn(async (_scopes: string | string[]) => ({ token: 'entra-token-fake-2', expiresOnTimestamp: Date.now() + 3_600_000 }));
    const { computer } = await setup({
      fake: { apiKey: undefined as unknown as string, bearerToken: 'entra-token-fake-2' },
      computer: { auth: { kind: 'entra', credential: { getToken } as unknown as TokenCredential, scope: 'https://mcp.playwright.microsoft.com/Playwright.Mcp.Tools' } },
    });
    await computer.start();
    expect(getToken.mock.calls[0]?.[0]).toBe('https://mcp.playwright.microsoft.com/Playwright.Mcp.Tools');
  });

  it('reports bad credentials as unauthorized and leaves the computer in an error state', async () => {
    const { computer, events } = await setup({ computer: { auth: { kind: 'token', token: new Secret('wrong-token') } } });
    await expect(computer.start()).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    expect((await computer.status()).state).toBe('error');
    expect(events.at(-1)).toMatchObject({ type: 'state', state: 'error' });
  });

  it('turns a failing credential into unauthorized without echoing the credential library message', async () => {
    const credential = {
      getToken: async () => {
        throw new Error('AADSTS70011 tenant contoso-secret-tenant account alice@contoso.test');
      },
    } as unknown as TokenCredential;
    const { computer } = await setup({ computer: { auth: { kind: 'entra', credential } } });
    const failure = await computer.start().then(
      () => undefined,
      (error: unknown) => error as BotdeskError,
    );
    expect(failure).toMatchObject({ code: 'unauthorized' });
    expect(failure?.message).not.toMatch(/contoso|AADSTS/);
  });
});

describe('FoundryBrowserComputer: sessions and screens', () => {
  it('maps every screen to its own browser session and closes it with the screen', async () => {
    const { computer, fake, events } = await setup();
    const a = await computer.openScreen({ botId: 'bot_a', label: 'Research' });
    const b = await computer.openScreen();
    expect(a).toMatchObject({ botId: 'bot_a', label: 'Research', kind: 'browser', controller: 'idle', width: 1280, height: 800 });
    expect(b.id).not.toBe(a.id);
    expect(b.label).toBe('Screen 2');
    expect(fake.calls('create_browser_session')).toHaveLength(2);
    expect(fake.calls('create_browser_session')[0]?.args).toEqual({});
    expect(fake.sessions.size).toBe(2);
    expect(await computer.listScreens()).toEqual([a, b]);
    expect(events.filter((e) => e.type === 'screen-opened')).toHaveLength(2);

    await computer.closeScreen(a.id);
    await computer.closeScreen(a.id);
    expect(fake.calls('close_browser_session')).toEqual([{ tool: 'close_browser_session', args: { browserSessionId: 'bs-1' } }]);
    expect(events.filter((e) => e.type === 'screen-closed')).toEqual([{ type: 'screen-closed', screenId: a.id }]);
    expect(await computer.listScreens()).toEqual([b]);

    await computer.stop();
    expect(fake.calls('close_browser_session').map((c) => c.args['browserSessionId'])).toEqual(['bs-1', 'bs-2']);
    expect((await computer.status()).state).toBe('stopped');
    expect(events.filter((e) => e.type === 'state').map((e) => (e as { state: string }).state)).toEqual(['starting', 'running', 'stopped']);
  });

  it('starts lazily on openScreen and shows the vendor live view as the iframe embed', async () => {
    const { computer } = await setup();
    expect((await computer.status()).state).toBe('stopped');
    const screen = await computer.openScreen();
    const status = await computer.status();
    expect(status).toMatchObject({ state: 'running', backend: 'foundry-browser', screens: 1, embed: { kind: 'iframe', url: 'https://live.fake.test/view/bs-1' } });
    expect(status.startedAt).toBeDefined();
    expect(computer.liveViewUrl(screen.id)).toBe('https://live.fake.test/view/bs-1');
  });

  it('gives every screen the live view of its own session, so several bots do not share one iframe', async () => {
    const { computer } = await setup();
    const a = await computer.openScreen({ botId: 'bot_a' });
    const b = await computer.openScreen({ botId: 'bot_b' });
    expect(a.embedUrl).toBe('https://live.fake.test/view/bs-1');
    expect(b.embedUrl).toBe('https://live.fake.test/view/bs-2');
    expect((await computer.listScreens()).map((s) => s.embedUrl)).toEqual([a.embedUrl, b.embedUrl]);
  });

  it('omits the embed when the service sends no live view', async () => {
    const { computer } = await setup({ fake: { liveView: false } });
    const screen = await computer.openScreen();
    expect((await computer.status()).embed).toBeUndefined();
    expect(screen.embedUrl).toBeUndefined();
    expect(computer.liveViewUrl(screen.id)).toBeUndefined();
  });

  it('refuses desktop screens and enforces the screen limit', async () => {
    const { computer, fake } = await setup({ computer: { maxScreens: 1 } });
    await expect(computer.openScreen({ kind: 'desktop' })).rejects.toMatchObject({ code: 'bad_request' });
    await computer.openScreen();
    await expect(computer.openScreen()).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(fake.calls('create_browser_session')).toHaveLength(1);
  });

  it('maps a workspace quota error to limit_exceeded', async () => {
    const { computer } = await setup({ fake: { maxSessions: 1 } });
    await computer.openScreen();
    await expect(computer.openScreen()).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('navigates to the url given to openScreen and reports navigated events', async () => {
    const { computer, events } = await setup();
    const screen = await computer.openScreen({ url: 'https://example.com/' });
    expect(screen).toMatchObject({ url: 'https://example.com/', title: 'Example Domain' });
    expect(await computer.pageInfo(screen.id)).toEqual({ url: 'https://example.com/', title: 'Example Domain' });
    expect(events).toContainEqual({ type: 'navigated', screenId: screen.id, url: 'https://example.com/', title: 'Example Domain' });
  });

  it('retries session creation after a transient service failure', async () => {
    const { computer, fake } = await setup();
    fake.failNext('create_browser_session', { code: 'BrowserUnavailable', message: 'No capacity', retryable: true });
    const screen = await computer.openScreen();
    expect(screen.id).toMatch(/^scr_/);
    expect(fake.calls('create_browser_session')).toHaveLength(2);
  });
});

describe('FoundryBrowserComputer: pixel methods are unsupported', () => {
  it('act() never throws and never calls the service', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    const before = fake.messages.length;
    const actions: ComputerAction[] = [{ type: 'click', x: 1, y: 2 }, { type: 'type', text: 'x' }];
    expect(await computer.act(screen.id, actions)).toEqual({ ok: false, error: 'pixel_mode_unsupported' });
    expect(await computer.act('scr_missing', actions)).toEqual({ ok: false, error: 'screen_not_found' });
    expect(await computer.describeAt(screen.id, 3, 4)).toBeNull();
    await expect(computer.handleInput(screen.id, { type: 'text', text: 'hello' })).resolves.toBeUndefined();
    expect(fake.messages.length).toBe(before);
  });
});

describe('FoundryBrowserComputer: controller gating', () => {
  it('refuses mutating calls while a human holds the screen, without calling the service', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    const calls = fake.calls().length;
    computer.setController(screen.id, 'human');
    expect(computer.getController(screen.id)).toBe('human');
    expect(await computer.semantic(screen.id, { type: 'click', ref: 'e1' })).toMatchObject({ ok: false, error: 'screen_controlled_by_human' });
    expect(
      await computer.fillSecret(screen.id, { value: new Secret('x'), kind: 'text', allowedDomains: ['acme.test'] }),
    ).toEqual({ ok: false, reason: 'unsupported', message: 'screen_controlled_by_human' });
    await computer.handleInput(screen.id, { type: 'text', text: 'typed by the human in the live view' });
    expect(fake.calls()).toHaveLength(calls);

    computer.setController(screen.id, 'agent');
    expect(await computer.semantic(screen.id, { type: 'hover', ref: 'e1' })).toMatchObject({ ok: true });
  });

  it('validates controllers and screens like the other back-ends', async () => {
    const { computer } = await setup();
    const screen = await computer.openScreen();
    expect(() => computer.setController(screen.id, 'robot' as never)).toThrow(/Unknown controller/);
    expect(() => computer.setController('scr_missing', 'agent')).toThrow(/not found/);
    expect(await computer.semantic('scr_missing', { type: 'back' })).toEqual({ ok: false, error: 'screen_not_found' });
    expect(await computer.fillSecret('scr_missing', { value: new Secret('x'), kind: 'text', allowedDomains: [] })).toMatchObject({ ok: false, reason: 'target_not_found' });
  });
});

describe('FoundryBrowserComputer: screenshots and the polled live view', () => {
  it('captures a Frame from browser_take_screenshot with the real size', async () => {
    const { computer, fake } = await setup({ fake: { screenshotSize: { width: 1024, height: 640 } } });
    const screen = await computer.openScreen({ url: 'https://example.com/' });
    const frame = await computer.screenshot(screen.id);
    expect(frame).toMatchObject({ screenId: screen.id, mime: 'image/png', width: 1024, height: 640, seq: 1 });
    expect(Array.from(frame.data.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(fake.calls('browser_take_screenshot')[0]?.args).toMatchObject({ type: 'png', fullPage: false, scale: 'css' });
    expect((await computer.listScreens())[0]).toMatchObject({ width: 1024, height: 640 });
    const jpeg = await computer.screenshot(screen.id, { format: 'jpeg' });
    expect(jpeg).toMatchObject({ mime: 'image/jpeg', seq: 2 });
    expect(fake.calls('browser_take_screenshot')[1]?.args).toMatchObject({ type: 'jpeg' });
  });

  it('falls back to JPEG when the service says the PNG is too large', async () => {
    const { computer, fake } = await setup({ fake: { pngLimitBytes: 10 } });
    const screen = await computer.openScreen();
    const frame = await computer.screenshot(screen.id);
    expect(frame.mime).toBe('image/jpeg');
    expect(fake.calls('browser_take_screenshot').map((c) => c.args['type'])).toEqual(['png', 'jpeg']);
  });

  it('bounds and defaults the polling rate', () => {
    expect(resolveFps(undefined, 1, 2)).toBe(1);
    expect(resolveFps(0, 1, 2)).toBe(1);
    expect(resolveFps(Number.NaN, 1, 2)).toBe(1);
    expect(resolveFps(30, 1, 2)).toBe(2);
    expect(resolveFps(0.01, 1, 2)).toBe(0.1);
    expect(resolveFps(1.5, 1, 2)).toBe(1.5);
  });

  it('polls screenshots for subscribers and stops when the last one leaves', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://example.com/' });
    const frames: number[] = [];
    const stop = computer.subscribeFrames(screen.id, (frame) => frames.push(frame.seq), { fps: 50 });
    await waitFor(() => frames.length >= 3, 3000, 'three frames');
    expect(computer.isStreaming(screen.id)).toBe(true);
    expect(frames).toEqual(frames.map((_, i) => i + 1));
    expect(fake.calls('browser_take_screenshot')[0]?.args).toMatchObject({ type: 'jpeg' });
    stop();
    await waitFor(() => !computer.isStreaming(screen.id), 1000, 'the loop to stop');
    const settled = fake.calls('browser_take_screenshot').length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fake.calls('browser_take_screenshot').length).toBe(settled);
  });

  it('never overlaps captures: a slow service lowers the rate instead of piling up requests', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    fake.delay('browser_take_screenshot', 80);
    const frames: number[] = [];
    const stop = computer.subscribeFrames(screen.id, (frame) => frames.push(frame.seq), { fps: 50 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    stop();
    const captured = fake.calls('browser_take_screenshot').length;
    expect(captured).toBeGreaterThanOrEqual(2);
    expect(captured).toBeLessThanOrEqual(7);
  });

  it('stops delivering frames when the screen closes', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    const frames: number[] = [];
    computer.subscribeFrames(screen.id, (frame) => frames.push(frame.seq), { fps: 50 });
    await waitFor(() => frames.length >= 1);
    await computer.closeScreen(screen.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const settled = fake.calls('browser_take_screenshot').length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.calls('browser_take_screenshot').length).toBe(settled);
  });
});

describe('FoundryBrowserComputer: reliability', () => {
  it('drops a screen whose session the service reports as gone and emits screen-closed', async () => {
    const { computer, fake, events } = await setup();
    const screen = await computer.openScreen({ url: 'https://example.com/' });
    fake.expireSession('bs-1');
    const result = await computer.semantic(screen.id, { type: 'hover', ref: 'e1' });
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/expired|closed/i);
    expect(events).toContainEqual({ type: 'screen-closed', screenId: screen.id });
    expect(await computer.listScreens()).toEqual([]);
    expect(await computer.semantic(screen.id, { type: 'back' })).toEqual({ ok: false, error: 'screen_not_found' });
    await expect(computer.snapshot(screen.id)).rejects.toMatchObject({ code: 'not_found' });
    // The session is not reopened behind the caller's back.
    expect(fake.calls('create_browser_session')).toHaveLength(1);
  });

  it('surfaces an expired session found by an observation as computer_unavailable', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    fake.expireSession('bs-1');
    await expect(computer.snapshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(await computer.listScreens()).toEqual([]);
  });

  it('retries observations after transient errors and honors the retryable flag', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://example.com/' });
    fake.failNext('browser_snapshot', { code: 'DependencyUnavailable', retryable: true });
    await expect(computer.snapshot(screen.id)).resolves.toMatchObject({ title: 'Example Domain' });
    expect(fake.calls('browser_snapshot')).toHaveLength(2);

    fake.failNext('browser_snapshot', { code: 'DependencyUnavailable', retryable: false });
    await expect(computer.snapshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(fake.calls('browser_snapshot')).toHaveLength(3);
  });

  it('retries actions only when the service rejected them before running', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    const snapshot = await computer.snapshot(screen.id);
    const button = refOf(snapshot.text, /button "Sign in"/);

    fake.failNext('browser_click', { code: 'RateLimited', retryable: true });
    expect(await computer.semantic(screen.id, { type: 'click', ref: button })).toMatchObject({ ok: true });
    expect(fake.calls('browser_click')).toHaveLength(2);

    // A timed-out click may have had an effect: never retried blindly.
    fake.failNext('browser_click', { code: 'ToolTimeout', message: 'Deadline exceeded' });
    const timedOut = await computer.semantic(screen.id, { type: 'click', ref: button });
    expect(timedOut).toMatchObject({ ok: false });
    expect(timedOut.error).toMatch(/timed out.*may still have had an effect/i);
    expect(fake.calls('browser_click')).toHaveLength(3);

    // An ambiguous service failure of an action is not repeated either.
    fake.failNext('browser_click', { code: 'DependencyUnavailable', retryable: true });
    expect(await computer.semantic(screen.id, { type: 'click', ref: button })).toMatchObject({ ok: false });
    expect(fake.calls('browser_click')).toHaveLength(4);
  });

  it('retries HTTP 503 and 429 but not 500 for actions', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    const only = (status: number): void => {
      fake.failHttp(status, { when: (body) => (body as { params?: { name?: string } }).params?.name === 'browser_hover' });
    };
    only(503);
    expect(await computer.semantic(screen.id, { type: 'hover', ref: 'e2' })).toMatchObject({ ok: true });
    expect(fake.calls('browser_hover')).toHaveLength(2); // the rejected request and its retry
    only(429);
    expect(await computer.semantic(screen.id, { type: 'hover', ref: 'e2' })).toMatchObject({ ok: true });
    expect(fake.calls('browser_hover')).toHaveLength(4);
    only(500);
    expect(await computer.semantic(screen.id, { type: 'hover', ref: 'e2' })).toMatchObject({ ok: false });
    expect(fake.calls('browser_hover')).toHaveLength(5); // an ambiguous 500 is not repeated
  });

  it('reconnects when the MCP session is lost (404) and repeats the rejected call', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://example.com/' });
    const initializes = (): number => fake.messages.filter((m) => m.method === 'initialize').length;
    expect(initializes()).toBe(1);
    fake.failHttp(404, { when: (body) => (body as { params?: { name?: string } }).params?.name === 'browser_snapshot' });
    await expect(computer.snapshot(screen.id)).resolves.toMatchObject({ title: 'Example Domain' });
    expect(initializes()).toBe(2);
  });

  it('understands the error layouts it cannot rule out (JSON, text, structured)', async () => {
    for (const errorFormat of ['json', 'text', 'structured'] as const) {
      const { computer, fake } = await setup({ fake: { errorFormat } });
      const screen = await computer.openScreen({ url: 'https://example.com/' });
      fake.failNext('browser_hover', { code: 'ElementNotFound', message: 'No such element', correlationId: 'corr-9' });
      const result = await computer.semantic(screen.id, { type: 'hover', ref: 'e404' });
      expect(result, errorFormat).toMatchObject({ ok: false });
      expect(result.error, errorFormat).toMatch(/Take a new snapshot/);
      await harness?.close();
      harness = undefined;
    }
  });

  it('maps authorization failures of tool calls', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    fake.failNext('browser_snapshot', { code: 'Forbidden', message: 'Not your session' });
    await expect(computer.snapshot(screen.id)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    fake.failNext('browser_snapshot', { code: 'RateLimited', retryable: true }, { times: 3 });
    await expect(computer.snapshot(screen.id)).rejects.toMatchObject({ code: 'rate_limited' });
  });
});

describe('FoundryBrowserComputer: network gate', () => {
  it('refuses private and metadata addresses before anything reaches the browser', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    for (const url of ['http://127.0.0.1:8080/', 'http://169.254.169.254/latest/meta-data/', 'http://localhost/admin']) {
      const result = await computer.semantic(screen.id, { type: 'navigate', url });
      expect(result, url).toMatchObject({ ok: false });
      expect(result.error, url).toMatch(/network policy/i);
    }
    expect(fake.calls('browser_navigate')).toHaveLength(0);
    expect(await computer.semantic(screen.id, { type: 'navigate', url: 'file:///etc/passwd' })).toMatchObject({ ok: false });
    expect(fake.calls('browser_navigate')).toHaveLength(0);
  });

  it('honors a replaced policy, also for new tabs', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen();
    await computer.setNetworkPolicy({ mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true });
    expect(await computer.semantic(screen.id, { type: 'navigate', url: 'https://acme.test/login' })).toMatchObject({ ok: false });
    expect(await computer.semantic(screen.id, { type: 'tabs', action: 'new', url: 'https://acme.test/login' })).toMatchObject({ ok: false });
    expect(await computer.semantic(screen.id, { type: 'navigate', url: 'https://www.example.com/' })).toMatchObject({ ok: true });
    expect(fake.calls('browser_navigate')).toHaveLength(1);
    expect(fake.calls('browser_tabs').filter((call) => call.args['action'] === 'new')).toHaveLength(0);
  });
});

describe('FoundryBrowserComputer: no code execution through the adapter', () => {
  it('never calls browser_run_code and only evaluates Hub-authored functions', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    const snapshot = await computer.snapshot(screen.id);
    await computer.semantic(screen.id, { type: 'click', ref: refOf(snapshot.text, /textbox "Username"/) });
    await computer.extract(screen.id);
    await computer.pageInfo(screen.id);
    await computer.fillSecret(screen.id, { value: new Secret('x'), kind: 'username', allowedDomains: ['acme.test'] });
    expect(fake.calls('browser_run_code')).toHaveLength(0);
    const markers = fake.evaluatedMarkers();
    expect(markers.length).toBeGreaterThan(0);
    for (const marker of markers) expect(marker).toMatch(/^botdesk:/);
  });
});

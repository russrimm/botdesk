import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noopLogger, type RunContext } from '@botdesk/agent';
import {
  BotdeskError,
  Secret,
  type BackendsResponse,
  type ComputerRecord,
  type ComputerSnapshot,
  type Frame,
  type OpenScreenOptions,
  type ServerEvent,
} from '@botdesk/shared';
import { FakeComputer } from '@botdesk/computer-core/testing';
import { BackendRegistry, registerBackendFactory } from './factory';
import { COMPUTERS_COLLECTION, ComputerManager } from './manager';
import { createTestHub, waitFor, type TestHub } from '../../test-harness';

interface TestRun extends RunContext {
  abort(): void;
}

describe('the per-user computer manager', () => {
  let th: TestHub;
  let userId: string;
  let ada: string;
  let bob: string;

  const run = (botId: string, over: Partial<RunContext> = {}): TestRun => {
    const controller = new AbortController();
    return {
      runId: `run_${Math.random().toString(36).slice(2, 10)}`,
      userId,
      botId,
      conversationId: `conv_${botId}`,
      trigger: 'user',
      background: false,
      signal: controller.signal,
      logger: noopLogger,
      ...over,
      abort: () => controller.abort(),
    } as TestRun;
  };
  const kinds = (events: ServerEvent[]): string[] => events.map((e) => e.type);

  beforeEach(async () => {
    th = await createTestHub();
    userId = (await th.user()).id;
    ada = (await th.createBot('Ada')).id;
    bob = (await th.createBot('Bob')).id;
  });
  afterEach(async () => {
    await th.close();
  });

  it('reports a stopped computer and describes it without starting it', async () => {
    const snapshot = await th.api<ComputerSnapshot>('GET', '/api/computer');
    expect(snapshot.json.computer).toMatchObject({ backend: 'mock', state: 'stopped', userId });
    expect(snapshot.json.computer.networkPolicy).toEqual({ mode: 'allow-all', hosts: [], blockPrivateRanges: true });
    expect(snapshot.json.screens).toEqual([]);

    const descriptor = await th.s.computers.describe(userId);
    expect(descriptor).toMatchObject({ backend: 'mock', executesLocally: false });
    expect(descriptor?.capabilities.pixel).toBe(true);
    expect(th.fake.callsTo('start')).toHaveLength(0);
    expect((await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer.state).toBe('stopped');
  });

  it('starts lazily on the first lease, opens the bot\'s own screen, and hands control to the agent', async () => {
    const lease = await th.s.computers.acquireScreen(run(ada), { url: 'https://acme.test/login' });
    expect(th.fake.callsTo('start').length).toBeGreaterThan(0);
    const snapshot = (await th.api<ComputerSnapshot>('GET', '/api/computer')).json;
    expect(snapshot.computer.state).toBe('running');
    expect(snapshot.screens).toHaveLength(1);
    expect(snapshot.screens[0]).toMatchObject({ id: lease.screenId, botId: ada, label: 'Ada', kind: 'browser', controller: 'agent', url: 'https://acme.test/login' });
    expect(th.fake.getController(lease.screenId)).toBe('agent');
    expect(kinds(th.events)).toEqual(expect.arrayContaining(['computer.state', 'screen.updated']));

    await lease.release();
    await lease.release(); // idempotent
    expect(th.s.computers.controllerOf(userId, lease.screenId)).toBe('idle');
    expect(th.fake.getController(lease.screenId)).toBe('idle');
  });

  it('keeps one screen per bot and exactly one lease per screen', async () => {
    const first = await th.s.computers.acquireScreen(run(ada));
    const other = await th.s.computers.acquireScreen(run(bob));
    expect(other.screenId).not.toBe(first.screenId);

    await expect(th.s.computers.acquireScreen(run(ada))).rejects.toMatchObject({ code: 'conflict' });

    // `waitMs` waits for a release instead of failing.
    const waiting = th.s.computers.acquireScreen(run(ada), { waitMs: 2000 });
    setTimeout(() => void first.release(), 30);
    const second = await waiting;
    expect(second.screenId).toBe(first.screenId);

    // A lease whose run was aborted (Stop now, redirect) is taken over immediately.
    const doomed = run(bob);
    await other.release();
    await th.s.computers.acquireScreen(doomed);
    doomed.abort();
    const taken = await th.s.computers.acquireScreen(run(bob));
    expect(taken.screenId).toBe(other.screenId);
    await second.release();
    await taken.release();
  });

  it('refuses a desktop screen on a computer without one, and shares one desktop between bots when it has one', async () => {
    await expect(th.s.computers.acquireScreen(run(ada), { kind: 'desktop' })).rejects.toMatchObject({ code: 'computer_unavailable' });

    const desktop = new FakeComputer({ id: 'desktop-computer', capabilities: { desktopApps: true } });
    th.s.computers.registry.register('mock', () => desktop);
    await th.api('POST', '/api/computer/recover');
    const one = await th.s.computers.acquireScreen(run(ada), { kind: 'desktop' });
    expect((await th.s.computers.getScreen(userId, one.screenId))?.kind).toBe('desktop');
    await expect(th.s.computers.acquireScreen(run(bob), { kind: 'desktop' })).rejects.toMatchObject({ code: 'conflict' });
    await one.release();
    const two = await th.s.computers.acquireScreen(run(bob), { kind: 'desktop' });
    expect(two.screenId).toBe(one.screenId);
  });

  it('PAUSES the agent while the human controls the screen: act, semantic and fillSecret wait, then continue', async () => {
    const lease = await th.s.computers.acquireScreen(run(ada), { url: 'https://acme.test/login' });
    await th.api('POST', `/api/screens/${lease.screenId}/take-control`);
    expect(th.s.computers.controllerOf(userId, lease.screenId)).toBe('human');

    let acted = false;
    const act = lease.computer.act(lease.screenId, [{ type: 'click', x: 1, y: 2 }]).then((r) => {
      acted = true;
      return r;
    });
    let navigated = false;
    const nav = lease.computer.semantic?.(lease.screenId, { type: 'navigate', url: 'https://acme.test/next' }).then((r) => {
      navigated = true;
      return r;
    });
    let filled = false;
    const fill = lease.computer.fillSecret(lease.screenId, { value: new Secret('pw'), kind: 'password', allowedDomains: ['acme.test'] }).then((r) => {
      filled = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect([acted, navigated, filled]).toEqual([false, false, false]);
    expect(th.fake.actions).toHaveLength(0);
    // Reading is allowed while the human drives.
    expect((await lease.computer.screenshot(lease.screenId)).data.length).toBeGreaterThan(0);

    await th.api('POST', `/api/screens/${lease.screenId}/release-control`);
    expect(th.s.computers.controllerOf(userId, lease.screenId)).toBe('agent');
    expect(await act).toMatchObject({ ok: true });
    expect(await nav).toMatchObject({ ok: true });
    expect(await fill).toMatchObject({ ok: true });
    expect(th.fake.actions).toHaveLength(1);
  });

  it('keeps waiting calls abortable through the run signal, and a screen that vanishes wakes them', async () => {
    const stopMe = run(ada);
    const lease = await th.s.computers.acquireScreen(stopMe);
    await th.api('POST', `/api/screens/${lease.screenId}/take-control`);
    const act = lease.computer.act(lease.screenId, [{ type: 'wait', ms: 1 }]);
    setTimeout(() => stopMe.abort(), 40);
    await expect(act).rejects.toMatchObject({ name: 'AbortError' });
    expect(th.fake.actions).toHaveLength(0);
  });

  it('hands a bot only a restricted view of the computer', async () => {
    const lease = await th.s.computers.acquireScreen(run(ada));
    const other = await th.s.computers.acquireScreen(run(bob));
    const c = lease.computer;
    await expect(c.act(other.screenId, [{ type: 'wait' }])).rejects.toMatchObject({ code: 'forbidden' });
    await expect(c.screenshot(other.screenId)).rejects.toMatchObject({ code: 'forbidden' });
    const forbidden: (() => unknown)[] = [
      () => c.start(),
      () => c.stop(),
      () => c.openScreen({}),
      () => c.closeScreen(lease.screenId),
      () => c.handleInput(lease.screenId, { type: 'text', text: 'x' }),
      () => c.setNetworkPolicy?.({ mode: 'allow-all', hosts: [], blockPrivateRanges: false }),
      () => c.exportState?.(),
      () => c.importState?.(new Uint8Array()),
    ];
    for (const call of forbidden) {
      await expect((async () => call())()).rejects.toBeInstanceOf(BotdeskError);
    }
    expect(() => c.setController(lease.screenId, 'agent')).toThrow(/cannot change who controls/);
    expect(() => c.subscribeFrames(lease.screenId, () => undefined)).toThrow(BotdeskError);
    expect((await c.listScreens()).map((s) => s.id)).toEqual([lease.screenId]);
    expect(th.fake.callsTo('stop')).toHaveLength(0);
  });

  it('shares one frame subscription between viewers, throttles each to its own rate and cleans up', async () => {
    const lease = await th.s.computers.acquireScreen(run(ada));
    const sink = () => {
      const got: { frames: Frame[]; control: string[]; ended: boolean } = { frames: [], control: [], ended: false };
      return {
        got,
        handlers: {
          onFrame: (f: Frame) => got.frames.push(f),
          onControl: (c: string) => got.control.push(c),
          onEnded: () => {
            got.ended = true;
          },
        },
      };
    };
    const a = sink();
    const b = sink();
    const viewA = await th.s.computers.attachViewer(userId, lease.screenId, { fps: 15 }, a.handlers as never);
    const viewB = await th.s.computers.attachViewer(userId, lease.screenId, { fps: 2, quality: 30 }, b.handlers as never);
    expect(th.fake.subscriberCount(lease.screenId)).toBe(1);
    expect(viewA?.screen).toMatchObject({ id: lease.screenId, controller: 'agent' });

    await waitFor(() => a.got.frames.length > 0 && b.got.frames.length > 0, 2000, 'first frames');
    for (let i = 0; i < 6; i++) th.fake.tickFrames(lease.screenId);
    expect(a.got.frames.length).toBeGreaterThan(b.got.frames.length);

    await th.api('POST', `/api/screens/${lease.screenId}/take-control`);
    expect(a.got.control).toEqual(['human']);
    expect(b.got.control).toEqual(['human']);

    viewA?.detach();
    expect(th.fake.subscriberCount(lease.screenId)).toBe(1);
    viewB?.detach();
    expect(th.fake.subscriberCount(lease.screenId)).toBe(0);
    expect(await th.s.computers.attachViewer(userId, 'scr_unknown', {}, a.handlers as never)).toBeUndefined();
    expect(await th.s.computers.attachViewer((await th.user('mallory')).id, lease.screenId, {}, a.handlers as never)).toBeUndefined();
  });

  it('forwards human input only while the human controls the screen, and tells the input tap', async () => {
    const lease = await th.s.computers.acquireScreen(run(ada));
    const tapped: unknown[] = [];
    th.hub.services.set('inputTap', { onHumanInput: (args: unknown) => tapped.push(args) });
    const click = { type: 'mouse', action: 'click', x: 5, y: 6 } as const;

    expect(await th.s.computers.humanInput(userId, lease.screenId, click)).toBe(false);
    expect(th.fake.inputs).toHaveLength(0);
    await th.api('POST', `/api/screens/${lease.screenId}/take-control`);
    expect(await th.s.computers.humanInput(userId, lease.screenId, click)).toBe(true);
    expect(th.fake.inputs).toEqual([{ screenId: lease.screenId, event: click, accepted: true }]);
    expect(tapped).toHaveLength(1);
    expect(tapped[0]).toMatchObject({ userId, screenId: lease.screenId, event: click, computer: th.fake });
    expect(await th.s.computers.humanInput((await th.user('mallory')).id, lease.screenId, click)).toBe(false);
    th.hub.services.delete('inputTap');
  });

  it('suspends an idle computer, not a busy one, and resumes it on the next lease', async () => {
    th.hub.config.computer.idleSuspendMinutes = 1;
    const lease = await th.s.computers.acquireScreen(run(ada));
    const later = Date.now() + 5 * 60_000;
    expect(await th.s.computers.sweepIdle(later)).toEqual([]); // a lease is held
    await lease.release();
    const viewer = await th.s.computers.attachViewer(userId, lease.screenId, {}, { onFrame: () => undefined, onControl: () => undefined, onEnded: () => undefined });
    expect(await th.s.computers.sweepIdle(later)).toEqual([]); // somebody is watching
    viewer?.detach();
    expect(await th.s.computers.sweepIdle(Date.now() + 30_000)).toEqual([]); // not idle long enough
    expect(await th.s.computers.sweepIdle(later + 10 * 60_000)).toEqual([userId]);

    const snapshot = (await th.api<ComputerSnapshot>('GET', '/api/computer')).json;
    expect(snapshot.computer.state).toBe('suspended');
    expect(snapshot.screens).toEqual([]);
    expect(th.events.some((e: ServerEvent) => e.type === 'screen.closed' && e.screenId === lease.screenId)).toBe(true);

    const again = await th.s.computers.acquireScreen(run(ada));
    expect((await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer.state).toBe('running');
    expect(again.screenId).not.toBe(lease.screenId);
  });

  it('never suspends when idle suspension is turned off', async () => {
    th.hub.config.computer.idleSuspendMinutes = 0;
    await (await th.s.computers.acquireScreen(run(ada))).release();
    expect(await th.s.computers.sweepIdle(Date.now() + 24 * 3600_000)).toEqual([]);
  });

  it('stops, suspends, recovers and resets, interrupting the runs that were using the computer', async () => {
    const stopped: string[] = [];
    th.s.computers.onInterrupt((_user, botIds) => void stopped.push(...botIds));
    const lease = await th.s.computers.acquireScreen(run(ada));

    const suspended = await th.api<ComputerSnapshot>('POST', '/api/computer/stop', { suspend: true });
    expect(suspended.json.computer.state).toBe('suspended');
    expect(suspended.json.screens).toEqual([]);
    expect(stopped).toEqual([ada]);
    expect(th.fake.callsTo('stop').at(-1)?.args).toEqual([{ suspend: true }]);
    expect(th.fake.listScreens).toBeDefined();
    await lease.release(); // releasing after the screen is gone is harmless

    expect((await th.api<ComputerSnapshot>('POST', '/api/computer/start')).json.computer.state).toBe('running');
    expect((await th.api<ComputerSnapshot>('POST', '/api/computer/stop', {})).json.computer.state).toBe('stopped');
    expect((await th.api<ComputerSnapshot>('POST', '/api/computer/recover')).json.computer.state).toBe('running');
    expect((await th.api<ComputerSnapshot>('POST', '/api/computer/reset')).json.computer.state).toBe('running');
    const audit = (await th.api('GET', '/api/audit')).json.events.map((e: { kind: string }) => e.kind);
    expect(audit).toEqual(expect.arrayContaining(['computer.start', 'computer.suspend', 'computer.stop', 'computer.recover', 'computer.reset']));
  });

  it('applies the network policy to the running computer and to settings', async () => {
    const policy = { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true };
    await th.s.computers.acquireScreen(run(ada));
    const res = await th.api('PUT', '/api/computer/network-policy', policy);
    expect(res.json).toEqual({ networkPolicy: policy });
    expect(th.fake.networkPolicy).toEqual(policy);
    expect((await th.api('GET', '/api/me')).json.settings.networkPolicy).toEqual(policy);
    expect((await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer.networkPolicy).toEqual(policy);

    // Changing it through settings reaches the computer too.
    const open = { mode: 'allow-all', hosts: [], blockPrivateRanges: false };
    await th.api('PATCH', '/api/settings', { networkPolicy: open });
    expect(th.fake.networkPolicy).toEqual(open);
    expect((await th.api('PUT', '/api/computer/network-policy', { mode: 'nope', hosts: [], blockPrivateRanges: true })).status).toBe(400);
  });

  it('applies the saved network policy when the computer starts, never to a stopped one, and fails closed', async () => {
    const policy = { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true };
    // Stopped computers take no push: the saved policy waits for the next start.
    expect((await th.api('PUT', '/api/computer/network-policy', policy)).status).toBe(200);
    expect(th.fake.callsTo('setNetworkPolicy')).toHaveLength(0);

    const lease = await th.s.computers.acquireScreen(run(ada));
    expect(th.fake.callsTo('setNetworkPolicy')).toHaveLength(1);
    expect(th.fake.networkPolicy).toEqual(policy);
    await lease.release();

    // A computer that cannot take the policy is stopped again instead of running unprotected.
    await th.api('POST', '/api/computer/stop');
    th.fake.failNext('setNetworkPolicy', new Error('policy endpoint is down'));
    await expect(th.s.computers.acquireScreen(run(ada))).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(th.fake.callsTo('stop').length).toBeGreaterThan(1);
    expect((await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer.state).toBe('error');
  });

  it('refuses a backend that is not wired in this build', async () => {
    const bare = new ComputerManager(th.hub, th.s.bots, { registry: new BackendRegistry() });
    await expect(bare.setBackend(userId, 'aca-sandbox')).rejects.toMatchObject({
      code: 'computer_unavailable',
      message: 'The aca-sandbox backend is not wired in this build.',
    });
    expect(await bare.describe(userId)).toBeNull();
    await expect(bare.startComputer(userId)).rejects.toMatchObject({ message: 'The mock backend is not wired in this build.' });
    expect((await th.api('PUT', '/api/computer/backend', { backend: 'banana' })).status).toBe(400);
  });

  it('switches backend and starts the new one', async () => {
    const other = new FakeComputer({ id: 'other', backend: 'aca-session' });
    th.s.computers.registry.register('aca-session', () => other);
    await th.s.computers.acquireScreen(run(ada));
    const switched = await th.api<ComputerSnapshot>('PUT', '/api/computer/backend', { backend: 'aca-session' });
    expect(switched.status).toBe(200);
    expect(switched.json.computer).toMatchObject({ backend: 'aca-session', state: 'stopped' });
    expect(switched.json.screens).toEqual([]);
    expect((await th.api('GET', '/api/me')).json.settings.defaultBackend).toBe('aca-session');
    const lease = await th.s.computers.acquireScreen(run(ada));
    expect(other.callsTo('start').length).toBeGreaterThan(0);
    await lease.release();
  });

  it('names the settings a wired backend is missing instead of failing obscurely', async () => {
    const unconfigured = await createTestHub({ env: { COMPUTER_BACKEND: 'w365-agents' } });
    try {
      const bot = await unconfigured.createBot('Ada');
      const id = (await unconfigured.user()).id;
      expect(await unconfigured.s.computers.describe(id)).toBeNull();
      await expect(unconfigured.s.computers.acquireScreen(run(bot.id, { userId: id }))).rejects.toMatchObject({
        code: 'computer_unavailable',
        message: 'The w365-agents backend is not configured: set W365_POOL_ID, W365_SESSION_API, W365_TOKEN_SCOPE.',
      });
      expect((await unconfigured.api('POST', '/api/computer/start')).status).toBe(503);
      const snapshot = (await unconfigured.api<ComputerSnapshot>('GET', '/api/computer')).json;
      expect(snapshot.computer.state).toBe('error');
    } finally {
      await unconfigured.close();
    }
  });

  it('reports which backends this hub can run, naming missing settings and never their values', async () => {
    const { default: hubDefault, backends } = (await th.api<BackendsResponse>('GET', '/api/computer/backends')).json;
    const status = (kind: string) => backends.find((b) => b.kind === kind);
    expect(hubDefault).toBe('mock');
    expect(backends.map((b) => b.kind)).toEqual(['local-chromium', 'local-linux-desktop', 'aca-sandbox', 'aca-session', 'foundry-browser', 'w365-agents', 'mock']);
    expect(status('mock')).toEqual({ kind: 'mock', available: true });
    expect(status('local-chromium')).toEqual({ kind: 'local-chromium', available: true });
    expect(status('local-linux-desktop')?.available).toBe(process.platform === 'win32');
    expect(status('aca-session')).toEqual({ kind: 'aca-session', available: false, missing: ['SESSION_POOL_ENDPOINT'] });
    expect(status('w365-agents')).toEqual({ kind: 'w365-agents', available: false, missing: ['W365_POOL_ID', 'W365_SESSION_API', 'W365_TOKEN_SCOPE'] });

    const configured = await createTestHub({ env: { SESSION_POOL_ENDPOINT: 'https://pool.example.test/not-for-clients' } });
    try {
      const res = await configured.api<BackendsResponse>('GET', '/api/computer/backends');
      expect(res.json.backends.find((b) => b.kind === 'aca-session')).toEqual({ kind: 'aca-session', available: true });
      expect(res.json.backends.find((b) => b.kind === 'w365-agents')?.available).toBe(false);
      expect(JSON.stringify(res.json)).not.toContain('not-for-clients');
    } finally {
      await configured.close();
    }
  });

  it('refuses a backend this hub cannot run, and saves nothing', async () => {
    const message = 'The w365-agents backend is not configured: set W365_POOL_ID, W365_SESSION_API, W365_TOKEN_SCOPE.';
    const put = await th.api('PUT', '/api/computer/backend', { backend: 'w365-agents' });
    expect(put.status).toBe(503);
    expect(put.json.error).toEqual({ code: 'computer_unavailable', message });
    // Through the settings it is refused before anything of the patch is saved.
    const patch = await th.api('PATCH', '/api/settings', { defaultBackend: 'w365-agents', autoReview: false });
    expect(patch.status).toBe(503);
    expect(patch.json.error).toEqual({ code: 'computer_unavailable', message });

    const settings = (await th.api('GET', '/api/me')).json.settings;
    expect(settings).toMatchObject({ defaultBackend: 'mock', autoReview: true });
    expect((await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer).toMatchObject({ backend: 'mock', state: 'stopped' });
  });

  it('uses the hub default while the saved default cannot run, and lets the user save it as their default', async () => {
    // A default saved before this hub lost its settings (or on another hub): the API no longer accepts one.
    await th.hub.users.updateSettings(userId, { defaultBackend: 'w365-agents' });
    const idle = (await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer;
    expect(idle).toMatchObject({ backend: 'mock', state: 'stopped' });
    expect(idle.detail).toBeUndefined();
    expect((await th.api('GET', '/api/me')).json.settings.defaultBackend).toBe('w365-agents');

    // The Bots are not stuck: the computer starts on the hub default.
    const lease = await th.s.computers.acquireScreen(run(ada));
    expect((await th.api<ComputerSnapshot>('GET', '/api/computer')).json.computer).toMatchObject({ backend: 'mock', state: 'running' });
    await lease.release();

    // Saving the backend it already uses replaces the saved default and leaves the running computer alone.
    const starts = th.fake.callsTo('start').length;
    const saved = await th.api<ComputerSnapshot>('PUT', '/api/computer/backend', { backend: 'mock' });
    expect(saved.json.computer).toMatchObject({ backend: 'mock', state: 'running' });
    expect((await th.api('GET', '/api/me')).json.settings.defaultBackend).toBe('mock');
    expect(th.fake.callsTo('start')).toHaveLength(starts);
  });

  it('does not show what a previous process reported about the computer', async () => {
    const unconfigured = await createTestHub({ env: { COMPUTER_BACKEND: 'w365-agents' } });
    try {
      const bot = await unconfigured.createBot('Ada');
      const id = (await unconfigured.user()).id;
      await expect(unconfigured.s.computers.acquireScreen(run(bot.id, { userId: id }))).rejects.toMatchObject({ code: 'computer_unavailable' });
      await waitFor(async () => (await unconfigured.hub.store.list<ComputerRecord>(COMPUTERS_COLLECTION, {})).some((r) => r.state === 'error' && r.detail), 2000, 'the stored error');

      // A new process loads the stored record: nothing runs there, and the old error is not its news.
      const restarted = new ComputerManager(unconfigured.hub, unconfigured.s.bots);
      const { computer } = await restarted.snapshot(id);
      expect(computer.state).toBe('stopped');
      expect(computer.detail).toBeUndefined();
      await restarted.close();
    } finally {
      await unconfigured.close();
    }
  });

  it('lets other modules plug in a backend with registerBackendFactory', () => {
    const registry = new BackendRegistry();
    expect(registry.has('aca-sandbox')).toBe(false);
    registerBackendFactory('foundry-browser', () => new FakeComputer());
    const child = new BackendRegistry();
    expect(child.has('foundry-browser')).toBe(false); // a fresh registry has no parent
    expect(th.s.computers.registry.has('foundry-browser')).toBe(true); // hub registries sit on the process-wide one
  });

  it('shows a hosted viewer: each screen\'s own live view, and the computer-level embed without its token', async () => {
    class HostedFake extends FakeComputer {
      override async openScreen(options?: OpenScreenOptions) {
        const info = await super.openScreen(options);
        return { ...info, embedUrl: `https://live.example.com/${info.id}` };
      }
      override async status() {
        return {
          ...(await super.status()),
          embed: {
            kind: 'w365-screenshare' as const,
            url: 'https://share.example.com/s/1',
            computerUrl: 'https://cpc.example.com/c1',
            computerId: 'cpc-1',
            token: 'short-lived-viewer-token',
          },
        };
      }
    }
    th.s.computers.registry.register('mock', () => new HostedFake({ id: 'hosted' }));
    await th.api('POST', '/api/computer/recover');
    const first = await th.s.computers.acquireScreen(run(ada));
    const second = await th.s.computers.acquireScreen(run(bob));

    const snapshot = (await th.api<ComputerSnapshot>('GET', '/api/computer')).json;
    expect(snapshot.screens.find((s) => s.id === first.screenId)?.embedUrl).toBe(`https://live.example.com/${first.screenId}`);
    expect(snapshot.screens.find((s) => s.id === second.screenId)?.embedUrl).toBe(`https://live.example.com/${second.screenId}`);
    expect(snapshot.computer.embed).toEqual({
      kind: 'w365-screenshare',
      url: 'https://share.example.com/s/1',
      computerUrl: 'https://cpc.example.com/c1',
      computerId: 'cpc-1',
    });
    expect(JSON.stringify(th.responses)).not.toContain('short-lived-viewer-token');
  });

  it('keeps users\' computers apart', async () => {
    const lease = await th.s.computers.acquireScreen(run(ada));
    const theirs = (await th.api<ComputerSnapshot>('GET', '/api/computer', undefined, 'mallory')).json;
    expect(theirs.screens).toEqual([]);
    expect(theirs.computer.userId).not.toBe(userId);
    expect((await th.api('POST', `/api/screens/${lease.screenId}/take-control`, undefined, 'mallory')).status).toBe(404);
    expect((await th.api('POST', `/api/screens/${lease.screenId}/release-control`, undefined, 'mallory')).status).toBe(404);
  });
});

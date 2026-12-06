import { crc32 } from 'node:zlib';
import { Secret } from '@botdesk/shared';
import type { Computer, ComputerEvent, Frame, SecretFillRequest } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeComputer } from './fake-computer';
import { fakeImageLabel, fakeJpeg, fakePng } from './images';

const CANARY = 'CANARY-pw-fake-do-not-leak';
const secret = (value: string, extra: Partial<SecretFillRequest> = {}): SecretFillRequest => ({
  value: new Secret(value),
  kind: 'password',
  allowedDomains: ['example.com'],
  ...extra,
});

describe('fake images', () => {
  it('builds a valid PNG with correct chunk checksums and a readable label', () => {
    const png = Buffer.from(fakePng('hello png'));
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    let offset = 8;
    const types: string[] = [];
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const typeAndData = png.subarray(offset + 4, offset + 8 + length);
      expect(png.readUInt32BE(offset + 8 + length), `crc of ${typeAndData.subarray(0, 4).toString()}`).toBe(crc32(typeAndData));
      types.push(typeAndData.subarray(0, 4).toString('ascii'));
      offset += 12 + length;
    }
    expect(types).toEqual(['IHDR', 'tEXt', 'IDAT', 'IEND']);
    expect(png.readUInt32BE(16)).toBe(8);
    expect(fakeImageLabel(png)).toBe('hello png');
  });

  it('builds a JPEG that keeps its image data and carries a label', () => {
    const jpeg = fakeJpeg('hello jpeg');
    expect(Array.from(jpeg.slice(0, 4))).toEqual([0xff, 0xd8, 0xff, 0xfe]);
    expect(Array.from(jpeg.slice(-2))).toEqual([0xff, 0xd9]);
    expect(fakeImageLabel(jpeg)).toBe('hello jpeg');
    expect(fakeImageLabel(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(fakeJpeg('a')).toEqual(fakeJpeg('a')); // deterministic
  });
});

describe('FakeComputer', () => {
  let fake: FakeComputer;
  let events: ComputerEvent[];

  beforeEach(() => {
    fake = new FakeComputer({ startUrl: 'https://example.com/login', startTitle: 'Example sign in' });
    events = [];
    fake.on((e) => events.push(e));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is a Computer with sensible capabilities', () => {
    const computer: Computer = fake;
    expect(computer.backend).toBe('mock');
    expect(computer.id).toBe('fake-computer');
    expect(computer.capabilities).toMatchObject({ pixel: true, semantic: true, shell: false, files: true, multiScreen: true, takeover: 'forward-input' });
    expect(new FakeComputer({ capabilities: { semantic: false }, backend: 'aca-session', id: 'x' })).toMatchObject({
      backend: 'aca-session',
      id: 'x',
      capabilities: { semantic: false, pixel: true },
    });
  });

  describe('lifecycle and screens', () => {
    it('starts lazily, reports status, opens, lists and closes screens, and emits events', async () => {
      expect(await fake.status()).toEqual({ state: 'stopped', backend: 'mock', screens: 0 });
      const screen = await fake.openScreen({ botId: 'bot_1', label: 'Research', width: 800, height: 600 });
      expect(screen).toMatchObject({ botId: 'bot_1', label: 'Research', width: 800, height: 600, url: 'https://example.com/login', title: 'Example sign in', controller: 'idle' });
      expect(await fake.pageInfo(screen.id)).toEqual({ url: 'https://example.com/login', title: 'Example sign in' });
      expect((await fake.status()).state).toBe('running');
      expect(await fake.listScreens()).toEqual([screen]);

      await fake.closeScreen(screen.id);
      await fake.closeScreen(screen.id);
      expect(await fake.listScreens()).toEqual([]);
      expect(events.map((e) => e.type)).toEqual(['state', 'screen-opened', 'screen-closed']);
      await fake.stop();
      expect((await fake.status()).state).toBe('stopped');
      expect(events.at(-1)).toEqual({ type: 'state', state: 'stopped' });
    });

    it('opens a screen on a given URL and tracks navigation and history', async () => {
      const screen = await fake.openScreen({ url: 'https://example.com/a' });
      expect(events.find((e) => e.type === 'navigated')).toEqual({ type: 'navigated', screenId: screen.id, url: 'https://example.com/a' });
      fake.navigate(screen.id, 'https://example.com/b', 'Page B');
      expect(await fake.pageInfo(screen.id)).toEqual({ url: 'https://example.com/b', title: 'Page B' });
      expect(await fake.semantic(screen.id, { type: 'back' })).toMatchObject({ ok: true, url: 'https://example.com/a' });
      expect(await fake.semantic(screen.id, { type: 'back' })).toMatchObject({ ok: false });
      expect(await fake.semantic(screen.id, { type: 'navigate', url: 'https://example.com/c' })).toEqual({ ok: true, url: 'https://example.com/c', title: '' });
      fake.setTitle(screen.id, 'C');
      expect((await fake.pageInfo(screen.id)).title).toBe('C');
    });

    it('throws a typed not_found for unknown screens, but acts/semantic/fillSecret answer with failures', async () => {
      await expect(fake.screenshot('scr_x')).rejects.toMatchObject({ code: 'not_found' });
      await expect(fake.pageInfo('scr_x')).rejects.toMatchObject({ code: 'not_found' });
      expect(await fake.act('scr_x', [])).toEqual({ ok: false, error: 'screen_not_found' });
      expect(await fake.semantic('scr_x', { type: 'back' })).toEqual({ ok: false, error: 'screen_not_found' });
      expect(await fake.fillSecret('scr_x', secret(CANARY))).toMatchObject({ ok: false });
      expect(() => fake.setController('scr_x', 'human')).toThrowError(/not found/);
    });
  });

  describe('pixel mode', () => {
    it('returns deterministic PNG and JPEG frames sized like the screen', async () => {
      const screen = await fake.openScreen({ width: 1024, height: 768 });
      const a = await fake.screenshot(screen.id);
      const b = await fake.screenshot(screen.id, { format: 'jpeg', quality: 50 });
      expect(a).toMatchObject({ screenId: screen.id, mime: 'image/png', width: 1024, height: 768, seq: 1 });
      expect(b).toMatchObject({ mime: 'image/jpeg', seq: 2 });
      expect(fakeImageLabel(a.data)).toBe(`fake:${screen.id}:1:https://example.com/login`);
      expect(fakeImageLabel(b.data)).toBe(`fake:${screen.id}:2:https://example.com/login`);
    });

    it('records executed action batches and answers scripted results, then succeeds', async () => {
      const screen = await fake.openScreen();
      fake.queueActResult({ ok: false, failedIndex: 1, error: 'nope' }, { ok: true, url: 'https://example.com/next', title: 'Next' });
      const batch = [{ type: 'click', x: 1, y: 2 }, { type: 'type', text: 'hi' }] as const;
      expect(await fake.act(screen.id, [...batch])).toEqual({ ok: false, failedIndex: 1, error: 'nope', url: 'https://example.com/login', title: 'Example sign in' });
      expect(await fake.act(screen.id, [{ type: 'screenshot' }])).toEqual({ ok: true, url: 'https://example.com/next', title: 'Next' });
      expect(await fake.act(screen.id, [{ type: 'wait' }])).toEqual({ ok: true, url: 'https://example.com/login', title: 'Example sign in' });
      expect(fake.actions.map((a) => a.actions)).toEqual([[...batch], [{ type: 'screenshot' }], [{ type: 'wait' }]]);
    });

    it('supports a dynamic act handler', async () => {
      const screen = await fake.openScreen();
      fake.onAct((_id, actions) => (actions.some((a) => a.type === 'keypress') ? { ok: false, error: 'no keyboard' } : undefined));
      expect(await fake.act(screen.id, [{ type: 'keypress', keys: ['ENTER'] }])).toMatchObject({ ok: false, error: 'no keyboard' });
      expect(await fake.act(screen.id, [{ type: 'move', x: 1, y: 1 }])).toMatchObject({ ok: true });
    });

    it('describes targets: scripted per point, dynamic, or a default page description', async () => {
      const screen = await fake.openScreen();
      expect(await fake.describeAt(screen.id, 5, 5)).toEqual({ origin: 'https://example.com', url: 'https://example.com/login', tag: 'body' });
      const submit = { origin: 'https://example.com', url: 'https://example.com/login', tag: 'button', name: 'Send', isSubmit: true };
      fake.setTarget(screen.id, 10, 20, submit);
      expect(await fake.describeAt(screen.id, 10, 20)).toEqual(submit);
      fake.setTarget(screen.id, 0, 0, null);
      expect(await fake.describeAt(screen.id, 0, 0)).toBeNull();
      fake.onDescribeAt((_id, x) => (x === 99 ? { origin: 'x', url: 'y', tag: 'a' } : undefined));
      expect(await fake.describeAt(screen.id, 99, 1)).toMatchObject({ tag: 'a' });
      expect(await fake.describeAt(screen.id, 10, 20)).toEqual(submit);
    });
  });

  describe('semantic mode', () => {
    it('serves scripted snapshots, extracts and semantic results with sensible defaults', async () => {
      const screen = await fake.openScreen();
      expect(await fake.snapshot(screen.id)).toEqual({ url: 'https://example.com/login', title: 'Example sign in', text: '- document "Example sign in" [ref=e1]', truncated: false });
      fake.setSnapshot(screen.id, '- button "Go" [ref=e2]');
      expect((await fake.snapshot(screen.id)).text).toBe('- button "Go" [ref=e2]');
      expect(await fake.snapshot(screen.id, { maxChars: 6 })).toMatchObject({ text: '- butt', truncated: true });
      fake.setSnapshot(screen.id, (info) => `- page "${info.url}"`);
      expect((await fake.snapshot(screen.id)).text).toBe('- page "https://example.com/login"');

      expect(await fake.extract(screen.id)).toEqual({ url: 'https://example.com/login', title: 'Example sign in', markdown: '', links: [], truncated: false });
      fake.setExtract(screen.id, (opts, info) => ({ url: info.url ?? '', title: 'T', markdown: `selector=${opts?.selector ?? 'none'}`, links: [], truncated: false }));
      expect((await fake.extract(screen.id, { selector: '#a' })).markdown).toBe('selector=#a');

      fake.queueSemanticResult({ ok: false, error: 'stale ref' });
      expect(await fake.semantic(screen.id, { type: 'click', ref: 'e2' })).toMatchObject({ ok: false, error: 'stale ref' });
      expect(await fake.semantic(screen.id, { type: 'click', ref: 'e2' })).toMatchObject({ ok: true });
      expect(await fake.semantic(screen.id, { type: 'tabs', action: 'list' })).toMatchObject({ ok: true, tabs: [{ index: 0, active: true }] });
      expect(fake.semanticActions.map((a) => a.action.type)).toEqual(['click', 'click', 'tabs']);
    });
  });

  describe('fillSecret', () => {
    it('fills on an allowed domain and records the request without the value', async () => {
      const screen = await fake.openScreen();
      const result = await fake.fillSecret(screen.id, secret(CANARY, { ref: 'e5', submit: true, secretName: 'bank' }));
      expect(result).toEqual({ ok: true, origin: 'https://example.com' });
      expect(fake.secretFills).toEqual([
        {
          screenId: screen.id,
          kind: 'password',
          allowedDomains: ['example.com'],
          ref: 'e5',
          clearFirst: undefined,
          submit: true,
          secretName: 'bank',
          valueLength: CANARY.length,
          valueIsSecret: true,
          result,
        },
      ]);
      const everything = JSON.stringify({ calls: fake.calls, fills: fake.secretFills, events, result });
      expect(everything).not.toContain(CANARY);
      expect(fake.revealedSecrets()).toEqual([]);
    });

    it('checks the settable URL against the allowed domains (registrable domain, subdomains included)', async () => {
      const screen = await fake.openScreen();
      fake.navigate(screen.id, 'https://login.example.com/x');
      expect((await fake.fillSecret(screen.id, secret(CANARY))).ok).toBe(true);
      fake.navigate(screen.id, 'https://evil.test/login');
      expect(await fake.fillSecret(screen.id, secret(CANARY))).toEqual({
        ok: false,
        reason: 'domain_mismatch',
        origin: 'https://evil.test',
        message: expect.any(String),
      });
      fake.navigate(screen.id, 'about:blank');
      expect((await fake.fillSecret(screen.id, secret(CANARY))).reason).toBe('domain_mismatch');
    });

    it('models focus: not_password_field, no_focused_input, target_not_found', async () => {
      const screen = await fake.openScreen();
      fake.setFocusedField(screen.id, 'text');
      expect((await fake.fillSecret(screen.id, secret(CANARY))).reason).toBe('not_password_field');
      expect((await fake.fillSecret(screen.id, secret('user', { kind: 'username' }))).ok).toBe(true);
      fake.setFocusedField(screen.id, 'none');
      expect((await fake.fillSecret(screen.id, secret(CANARY))).reason).toBe('no_focused_input');
      expect((await fake.fillSecret(screen.id, secret(CANARY, { ref: 'e1' }))).ok).toBe(true);
      fake.setKnownRefs(screen.id, ['e1']);
      expect((await fake.fillSecret(screen.id, secret(CANARY, { ref: 'e9' }))).reason).toBe('target_not_found');
      fake.setKnownRefs(screen.id, undefined);
      expect((await fake.fillSecret(screen.id, secret(CANARY, { ref: 'e9' }))).ok).toBe(true);
    });

    it('notices plain strings passed instead of a Secret, and can capture revealed values on request', async () => {
      const capturing = new FakeComputer({ captureSecretValues: true });
      const screen = await capturing.openScreen({ url: 'https://example.com/' });
      await capturing.fillSecret(screen.id, { ...secret('s3cret!'), value: 'plain-string' as unknown as Secret });
      expect(capturing.secretFills[0]?.valueIsSecret).toBe(false);
      await capturing.fillSecret(screen.id, secret('s3cret!', { kind: 'totp' }));
      expect(capturing.revealedSecrets()).toEqual([
        { screenId: screen.id, kind: 'password', value: 'plain-string' },
        { screenId: screen.id, kind: 'totp', value: 's3cret!' },
      ]);
    });
  });

  describe('controller semantics', () => {
    it('refuses act, semantic and fillSecret while a human controls the screen, and honors input only then', async () => {
      const screen = await fake.openScreen();
      fake.setController(screen.id, 'human');
      expect(fake.getController(screen.id)).toBe('human');
      expect(await fake.act(screen.id, [{ type: 'click', x: 1, y: 1 }])).toMatchObject({ ok: false, failedIndex: 0, error: 'screen_controlled_by_human' });
      expect(await fake.semantic(screen.id, { type: 'back' })).toMatchObject({ ok: false, error: 'screen_controlled_by_human' });
      expect(await fake.fillSecret(screen.id, secret(CANARY))).toMatchObject({ ok: false, message: 'screen_controlled_by_human' });
      expect(fake.actions).toEqual([]);
      expect(fake.semanticActions).toEqual([]);
      expect(fake.callsTo('act')[0]?.blocked).toBe(true);

      await fake.handleInput(screen.id, { type: 'text', text: 'hi' });
      fake.setController(screen.id, 'agent');
      await fake.handleInput(screen.id, { type: 'text', text: 'ignored' });
      expect(fake.inputs.map((i) => [i.accepted, i.event])).toEqual([
        [true, { type: 'text', text: 'hi' }],
        [false, { type: 'text', text: 'ignored' }],
      ]);
      expect(await fake.act(screen.id, [{ type: 'click', x: 1, y: 1 }])).toMatchObject({ ok: true });
    });
  });

  describe('subscribeFrames', () => {
    it('delivers an immediate frame, ticks on a timer, and stops after unsubscribe', async () => {
      vi.useFakeTimers();
      const screen = await fake.openScreen();
      const frames: Frame[] = [];
      const stop = fake.subscribeFrames(screen.id, (f) => frames.push(f), { fps: 10 });
      expect(fake.isStreaming(screen.id)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ mime: 'image/jpeg', screenId: screen.id });
      await vi.advanceTimersByTimeAsync(350);
      expect(frames.length).toBe(4);
      expect(frames.map((f) => f.seq)).toEqual([1, 2, 3, 4]);
      stop();
      expect(fake.isStreaming(screen.id)).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(frames).toHaveLength(4);
    });

    it('supports manual ticks (autoTick: false) and removes subscribers when a screen closes', async () => {
      const manual = new FakeComputer({ autoTick: false });
      const screen = await manual.openScreen();
      const frames: Frame[] = [];
      manual.subscribeFrames(screen.id, (f) => frames.push(f));
      await Promise.resolve();
      expect(frames).toHaveLength(1);
      manual.tickFrames(screen.id).tickFrames();
      expect(frames).toHaveLength(3);
      await manual.closeScreen(screen.id);
      expect(manual.subscriberCount(screen.id)).toBe(0);
    });

    it('survives subscribers that throw', async () => {
      const manual = new FakeComputer({ autoTick: false });
      const screen = await manual.openScreen();
      const frames: Frame[] = [];
      manual.subscribeFrames(screen.id, () => {
        throw new Error('viewer bug');
      });
      manual.subscribeFrames(screen.id, (f) => frames.push(f));
      manual.tickFrames();
      expect(frames).toHaveLength(1);
    });
  });

  describe('files, state and policy', () => {
    it('keeps an in-memory workspace and refuses to leave it', async () => {
      await fake.writeFile('notes/a.txt', new TextEncoder().encode('A'));
      await fake.writeFile('top.txt', new TextEncoder().encode('T'));
      expect(new TextDecoder().decode(await fake.readFile('./notes/a.txt'))).toBe('A');
      expect((await fake.listFiles('')).map((f) => [f.name, f.isDir, f.size])).toEqual([['notes', true, 0], ['top.txt', false, 1]]);
      expect((await fake.listFiles('notes')).map((f) => f.path)).toEqual(['notes/a.txt']);
      await expect(fake.readFile('missing')).rejects.toMatchObject({ code: 'not_found' });
      for (const bad of ['../x', '/etc/passwd', 'C:\\Windows\\win.ini', 'a/../../b']) {
        await expect(fake.readFile(bad), bad).rejects.toMatchObject({ code: 'forbidden' });
      }
    });

    it('round-trips state bytes and records the network policy', async () => {
      expect(JSON.parse(new TextDecoder().decode(await fake.exportState()))).toEqual({ cookies: [], origins: [] });
      await fake.importState(new TextEncoder().encode('{"cookies":[{"name":"s"}],"origins":[]}'));
      expect(new TextDecoder().decode(await fake.exportState())).toContain('"name":"s"');
      await fake.setNetworkPolicy({ mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true });
      expect(fake.networkPolicy).toEqual({ mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true });
    });

    it('offers a shell only when one is provided', async () => {
      expect(fake.exec).toBeUndefined();
      const withShell = new FakeComputer({ exec: (cmd) => ({ stdout: `ran ${cmd}`, stderr: '', exitCode: 0, timedOut: false }) });
      expect(withShell.capabilities.shell).toBe(true);
      expect(await withShell.exec?.('ls')).toEqual({ stdout: 'ran ls', stderr: '', exitCode: 0, timedOut: false });
      expect(withShell.commands).toEqual(['ls']);
    });
  });

  describe('scripting', () => {
    it('records every call in order and can fail the next call of a method', async () => {
      const screen = await fake.openScreen();
      await fake.screenshot(screen.id);
      fake.failNext('screenshot', new Error('boom'));
      await expect(fake.screenshot(screen.id)).rejects.toThrowError('boom');
      await expect(fake.screenshot(screen.id)).resolves.toBeDefined();
      expect(fake.calls.map((c) => c.method)).toEqual(['openScreen', 'start', 'screenshot', 'screenshot', 'screenshot']);
      expect(fake.callsTo('screenshot')).toHaveLength(3);
      expect(fake.callsTo('screenshot')[0]?.screenId).toBe(screen.id);
    });

    it('lets tests emit arbitrary events', () => {
      fake.emit({ type: 'dialog', screenId: 's', kind: 'alert', message: 'hi' });
      expect(events).toEqual([{ type: 'dialog', screenId: 's', kind: 'alert', message: 'hi' }]);
    });
  });
});

describe('package entry points', () => {
  it('exports the fake from @botdesk/computer-core/testing and the real API from the package root', async () => {
    const testing = await import('@botdesk/computer-core/testing');
    expect(typeof testing.FakeComputer).toBe('function');
    const root = await import('@botdesk/computer-core');
    expect(Object.keys(root).sort()).toEqual(
      expect.arrayContaining([
        'DEFAULT_EXTRACT_MAX_CHARS',
        'LocalChromiumComputer',
        'NetworkPolicyEnforcer',
        'WorkspaceFs',
        'extractMarkdown',
        'hostnameOf',
        'isDomainAllowed',
        'isPrivateAddress',
        'isPrivateHost',
        'matchesHostPattern',
        'originOf',
        'registrableDomain',
      ]),
    );
  });
});

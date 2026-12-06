import { BotdeskError, Secret } from '@botdesk/shared';
import type { ComputerEvent, NetworkPolicy } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import type { ComputerProvisioner } from '../provisioners/types';
import { RemoteComputer, isSecureForSecrets } from './remote-computer';
import type { Transport, TransportRequestInit } from './transport';

const SECRET = 'S3cr3t-Value-Do-Not-Leak-98765';

interface Call {
  path: string;
  init: TransportRequestInit;
}

function statusBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: 1,
    version: '0.1.0',
    state: 'running',
    screens: 0,
    uptimeMs: 10,
    capabilities: { pixel: true, semantic: true, shell: true, files: true, desktopApps: true, multiScreen: true, frameStreaming: 'push', takeover: 'forward-input', state: 'persistent', serverSideSecrets: false },
    browser: { running: true, headless: false },
    desktop: { available: true, driver: 'xdotool', width: 1280, height: 800, open: false },
    ...overrides,
  };
}

function fakeTransport(handler: (call: Call) => Response | Promise<Response>, baseUrl = 'https://computer.example.test'): { transport: Transport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = {
    baseUrl,
    fetch: async (path, init = {}) => {
      const call = { path, init };
      calls.push(call);
      return handler(call);
    },
  };
  return { transport, calls };
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const secretRequest = (extra: Record<string, unknown> = {}): Parameters<RemoteComputer['fillSecret']>[1] => ({ value: new Secret(SECRET), kind: 'password', allowedDomains: ['acme.test'], ...extra });

describe('isSecureForSecrets', () => {
  it('allows https and real loopback addresses only', () => {
    for (const ok of ['https://computer.example.test', 'https://sbx.sandboxes.test/path', 'http://127.0.0.1:18080', 'http://127.1.2.3', 'http://localhost:3000', 'http://[::1]:8080', 'HTTPS://UPPER.example.test']) {
      expect(isSecureForSecrets(ok), ok).toBe(true);
    }
    for (const bad of ['http://computer.example.test', 'http://127.evil.example', 'http://127.0.0.1.evil.example', 'http://localhost.evil.example', 'http://0.0.0.0:8080', 'http://10.0.0.5', 'http://127.0.0.256', 'ftp://127.0.0.1', 'ws://127.0.0.1', 'not a url', '']) {
      expect(isSecureForSecrets(bad), bad).toBe(false);
    }
  });
});

describe('RemoteComputer secrets', () => {
  it('sends the value only over a secure channel, never retries it and keeps failures generic', async () => {
    const { transport, calls } = fakeTransport(() => json({ ok: true, origin: 'https://acme.test' }));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    expect(await computer.fillSecret('scr_1', secretRequest({ ref: 'e5', submit: true, secretName: 'acme-password' }))).toEqual({ ok: true, origin: 'https://acme.test' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/v1/screens/scr_1/fill-secret', init: { method: 'POST', retry: 'never' } });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ value: SECRET, kind: 'password', allowedDomains: ['acme.test'], ref: 'e5', submit: true, secretName: 'acme-password' });

    const insecure = fakeTransport(() => json({ ok: true }), 'http://computer.example.test');
    const refused = await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: insecure.transport }).fillSecret('scr_1', secretRequest());
    expect(refused).toEqual({ ok: false, reason: 'unsupported', message: 'Secrets are only sent over https or a loopback connection.' });
    expect(insecure.calls).toEqual([]);

    const loopback = fakeTransport(() => json({ ok: true, origin: 'https://acme.test' }), 'http://127.0.0.1:18080');
    expect((await new RemoteComputer({ id: 'c', backend: 'local-linux-desktop', transport: loopback.transport }).fillSecret('scr_1', secretRequest())).ok).toBe(true);
  });

  it('answers failures without the value, whatever the transport or the server says', async () => {
    const leaky = fakeTransport(({ init }) => {
      throw new Error(`socket hang up while sending ${String(init.body)}`);
    });
    const result = await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: leaky.transport }).fillSecret('scr_1', secretRequest());
    expect(result).toEqual({ ok: false, reason: 'unsupported', message: 'The secret could not be entered.' });
    expect(JSON.stringify(result)).not.toContain(SECRET);

    const echoing = fakeTransport(({ init }) => json({ error: { code: 'bad_request', message: `echo ${String(init.body)}` } }, 400));
    const echoed = await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: echoing.transport }).fillSecret('scr_1', secretRequest());
    expect(echoed).toEqual({ ok: false, reason: 'unsupported', message: 'The secret could not be entered.' });

    const missing = fakeTransport(() => json({ error: { code: 'not_found', message: 'Screen scr_1 was not found.' } }, 404));
    expect(await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: missing.transport }).fillSecret('scr_1', secretRequest())).toEqual({ ok: false, reason: 'target_not_found', message: 'screen_not_found' });

    const empty = fakeTransport(() => json({ ok: true }));
    const emptyResult = await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: empty.transport }).fillSecret('scr_1', secretRequest({ value: new Secret('') }));
    expect(emptyResult).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(empty.calls).toEqual([]);
  });

  it('refuses locally while a human holds the screen', async () => {
    const { transport, calls } = fakeTransport(() => json({ screens: [{ id: 'scr_1', label: 'Screen 1', width: 1280, height: 800, controller: 'human' }] }));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    await computer.listScreens(); // learns the controller
    calls.length = 0;
    expect(await computer.fillSecret('scr_1', secretRequest())).toMatchObject({ ok: false, reason: 'unsupported', message: 'screen_controlled_by_human' });
    expect(await computer.act('scr_1', [{ type: 'wait' }])).toEqual({ ok: false, failedIndex: 0, error: 'screen_controlled_by_human' });
    expect(await computer.semantic('scr_1', { type: 'back' })).toEqual({ ok: false, error: 'screen_controlled_by_human' });
    expect(calls).toEqual([]);
  });
});

describe('RemoteComputer error mapping', () => {
  it('maps server error codes, proxy pages and bare statuses to BotdeskError', async () => {
    const answers: Record<string, Response> = {
      '/v1/screens': json({ error: { code: 'conflict', message: 'The desktop is in use.' } }, 409),
      '/v1/screens/s1/page': new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
      '/v1/screens/s2/page': json({ error: { code: 'not-a-known-code', message: 'weird' } }, 404),
      '/v1/screens/s3/page': json({ nothing: 'useful' }, 401),
      '/v1/screens/s4/page': new Response('slow down', { status: 429 }),
      '/v1/screens/s5/page': new Response('', { status: 418 }),
    };
    const { transport } = fakeTransport((call) => answers[call.path]?.clone() ?? json({}, 500));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    await expect(computer.listScreens()).rejects.toMatchObject({ code: 'conflict', message: 'The desktop is in use.', status: 409 });
    await expect(computer.pageInfo('s1')).rejects.toMatchObject({ code: 'computer_unavailable', message: 'The computer answered HTTP 502.' });
    await expect(computer.pageInfo('s2')).rejects.toMatchObject({ code: 'not_found', message: 'weird' });
    await expect(computer.pageInfo('s3')).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(computer.pageInfo('s4')).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(computer.pageInfo('s5')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(computer.pageInfo('s1')).rejects.toBeInstanceOf(BotdeskError);
  });

  it('turns every failure of act and semantic into an answer', async () => {
    const down = fakeTransport(() => {
      throw new BotdeskError('computer_unavailable', 'The computer cannot be reached (ECONNREFUSED).', 503);
    });
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: down.transport });
    expect(await computer.act('s', [{ type: 'click', x: 1, y: 1 }])).toEqual({ ok: false, failedIndex: 0, error: 'The computer cannot be reached (ECONNREFUSED).' });
    expect(await computer.act('s', [])).toEqual({ ok: false, error: 'The computer cannot be reached (ECONNREFUSED).' });
    expect(await computer.semantic('s', { type: 'back' })).toEqual({ ok: false, error: 'The computer cannot be reached (ECONNREFUSED).' });

    const rejecting = fakeTransport(() => json({ error: { code: 'internal', message: 'The computer could not process the request.' } }, 500));
    const failed = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: rejecting.transport });
    expect(await failed.act('s', [{ type: 'wait' }])).toEqual({ ok: false, failedIndex: 0, error: 'The computer could not process the request.' });
  });

  it('keeps describeAt soft: null on failure, an error only for an unknown screen', async () => {
    const soft = fakeTransport(() => json({}, 500));
    expect(await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: soft.transport }).describeAt('s', 1, 2)).toBeNull();
    const gone = fakeTransport(() => json({ error: { code: 'not_found', message: 'Screen s was not found.' } }, 404));
    await expect(new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: gone.transport }).describeAt('s', 1, 2)).rejects.toMatchObject({ code: 'not_found' });
    const target = fakeTransport(() => json({ target: { origin: 'https://a.test', url: 'https://a.test/', tag: 'button' } }));
    expect(await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: target.transport }).describeAt('s', 1.5, 2)).toMatchObject({ tag: 'button' });
    expect(target.calls[0]?.path).toBe('/v1/screens/s/describe?x=1.5&y=2');
  });
});

describe('RemoteComputer requests', () => {
  it('does not retry anything that could repeat a side effect', async () => {
    const { transport, calls } = fakeTransport((call) => (call.path.endsWith('/frames') ? json({}) : json({ id: 'scr_1', label: 'x', width: 1, height: 1, controller: 'idle', ok: true, stdout: '', stderr: '', exitCode: 0, timedOut: false, markdown: '', links: [] })));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    await computer.openScreen({ url: 'https://a.test' });
    await computer.act('s', [{ type: 'wait' }]);
    await computer.semantic('s', { type: 'back' });
    await computer.extract('s');
    await computer.exec('echo hi');
    const retries = Object.fromEntries(calls.map((call) => [`${call.init.method ?? 'GET'} ${call.path}`, call.init.retry]));
    expect(retries).toEqual({
      'POST /v1/screens': 'never',
      'POST /v1/screens/s/act': 'never',
      'POST /v1/screens/s/semantic': 'never',
      'POST /v1/screens/s/extract': 'never',
      'POST /v1/exec': 'never',
    });
  });

  it('encodes paths and queries, and sends the exec options', async () => {
    const { transport, calls } = fakeTransport((call) => (call.path.startsWith('/v1/files/list') ? json({ entries: [] }) : call.path.startsWith('/v1/files') ? new Response(new Uint8Array([1, 2])) : json({ stdout: '', stderr: '', exitCode: 0, timedOut: false, ok: true })));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    await computer.readFile('a b/ü.txt');
    await computer.writeFile('x/y.bin', new Uint8Array([9]));
    await computer.listFiles('dir with space');
    await computer.screenshot('scr 1', { format: 'jpeg', quality: 40 });
    await computer.snapshot('s', { depth: 3, maxChars: 500 });
    await computer.exec('ls', { cwd: 'src', timeoutMs: 5000, env: { A: '1' } });
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/files?path=a%20b%2F%C3%BC.txt',
      '/v1/files?path=x%2Fy.bin',
      '/v1/files/list?path=dir%20with%20space',
      '/v1/screens/scr%201/screenshot?format=jpeg&quality=40',
      '/v1/screens/s/snapshot?depth=3&maxChars=500',
      '/v1/exec',
    ]);
    expect(calls[1]?.init).toMatchObject({ method: 'PUT', headers: { 'content-type': 'application/octet-stream' } });
    expect(JSON.parse(String(calls[5]?.init.body))).toEqual({ command: 'ls', cwd: 'src', timeoutMs: 5000, env: { A: '1' } });
    expect(calls[5]?.init.timeoutMs).toBe(25_000);
  });

  it('reads frames from the headers and falls back to the image size', async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 128, 0, 0, 1, 224]);
    const withHeaders = fakeTransport(() => new Response(png, { headers: { 'content-type': 'image/png', 'x-width': '1280', 'x-height': '800', 'x-seq': '7', 'x-timestamp': '1700000000000' } }));
    expect(await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: withHeaders.transport }).screenshot('s')).toMatchObject({ screenId: 's', mime: 'image/png', width: 1280, height: 800, seq: 7, ts: 1_700_000_000_000 });
    const bare = fakeTransport(() => new Response(png, { headers: { 'content-type': 'image/png' } }));
    expect(await new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: bare.transport }).screenshot('s')).toMatchObject({ width: 640, height: 480 });
  });
});

describe('RemoteComputer lifecycle', () => {
  function provisionerWith(transport: Transport, log: string[]): ComputerProvisioner & { resourceValue: Record<string, string> } {
    return {
      kind: 'aca-sandbox',
      resourceValue: { sandboxId: 'sbx-1' },
      async start() {
        log.push('provisioner.start');
        return { transport, resource: { sandboxId: 'sbx-1' } };
      },
      async stop(opts) {
        log.push(`provisioner.stop${opts?.suspend ? ':suspend' : ''}`);
      },
      async resume() {
        log.push('provisioner.resume');
        return { transport, resource: { sandboxId: 'sbx-1' } };
      },
      async reset(opts) {
        log.push(`provisioner.reset:${String(opts.confirm)}`);
        return { transport, resource: { sandboxId: 'sbx-2' } };
      },
      async setNetworkPolicy() {
        log.push('provisioner.setNetworkPolicy');
      },
      async status() {
        return { state: 'suspended' as const, detail: 'sandbox is suspended' };
      },
    };
  }

  it('starts through the provisioner, adopts the server capabilities and reports state changes', async () => {
    const log: string[] = [];
    const { transport, calls } = fakeTransport((call) => (call.path === '/v1/status' ? json(statusBody()) : json(statusBody())));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', provisioner: provisionerWith(transport, log) });
    const states: string[] = [];
    computer.on((event: ComputerEvent) => {
      if (event.type === 'state') states.push(event.state);
    });
    expect(computer.capabilities.state).toBe('suspendable'); // decided by the hosting strategy
    expect(await computer.status()).toMatchObject({ state: 'suspended', detail: 'sandbox is suspended' }); // not started: the host answers
    await computer.start();
    expect(log).toEqual(['provisioner.start']);
    expect(computer.resource).toEqual({ sandboxId: 'sbx-1' });
    expect(calls.slice(0, 2).map((c) => `${c.init.method ?? 'GET'} ${c.path}`)).toEqual(['GET /v1/status', 'POST /v1/start']);
    expect(calls[1]?.init.retry).toBe('always');
    expect(computer.capabilities).toMatchObject({ desktopApps: true, state: 'suspendable', frameStreaming: 'push' });
    expect(computer.serverStatus).toMatchObject({ protocol: 1, version: '0.1.0' });
    expect(states).toEqual(['starting', 'running']);
    await computer.stop();
  });

  it('lets the caller override capabilities and rejects an unknown status format', async () => {
    const { transport } = fakeTransport(() => json(statusBody()));
    const overridden = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport, capabilities: { state: 'ephemeral', desktopApps: false } });
    await overridden.start();
    expect(overridden.capabilities).toMatchObject({ state: 'ephemeral', desktopApps: false });

    const wrong = fakeTransport(() => json({ hello: 'world' }));
    const broken = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport: wrong.transport });
    await expect(broken.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringContaining('unknown format') });
  });

  it('turns a failing provisioner into computer_unavailable and an error state', async () => {
    const failing: ComputerProvisioner = {
      kind: 'local-linux-desktop',
      start: async () => {
        throw new Error('wsl.exe not found');
      },
      stop: async () => undefined,
    };
    const computer = new RemoteComputer({ id: 'c', backend: 'local-linux-desktop', provisioner: failing });
    const events: ComputerEvent[] = [];
    computer.on((event) => events.push(event));
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: 'wsl.exe not found' });
    expect(events.filter((e) => e.type === 'state')).toEqual([
      { type: 'state', state: 'starting' },
      { type: 'state', state: 'error', detail: 'wsl.exe not found' },
    ]);
  });

  it('suspends without stopping the server, stops with a courtesy call, and resumes through the provisioner', async () => {
    const log: string[] = [];
    const { transport, calls } = fakeTransport(() => json(statusBody()));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', provisioner: provisionerWith(transport, log) });
    await computer.start();
    calls.length = 0;
    await computer.stop({ suspend: true });
    expect(calls).toEqual([]); // the sandbox keeps the browser and its memory
    expect(log).toEqual(['provisioner.start', 'provisioner.stop:suspend']);
    expect((await computer.status()).state).toBe('suspended');

    await computer.resume();
    expect(log.at(-1)).toBe('provisioner.resume');
    calls.length = 0;
    await computer.stop();
    expect(calls.map((c) => `${c.init.method} ${c.path}`)).toEqual(['POST /v1/stop']);
    expect(calls[0]?.init.retry).toBe('never');
    expect(log.at(-1)).toBe('provisioner.stop');
  });

  it('survives a stop() while the host is already gone', async () => {
    const log: string[] = [];
    let up = true;
    const { transport } = fakeTransport(() => {
      if (!up) throw new Error('ECONNREFUSED');
      return json(statusBody());
    });
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', provisioner: provisionerWith(transport, log) });
    await computer.start();
    up = false;
    await expect(computer.stop()).resolves.toBeUndefined();
    expect(log.at(-1)).toBe('provisioner.stop');
  });

  it('resets only through a provisioner that can and only with confirmation', async () => {
    const log: string[] = [];
    const { transport } = fakeTransport(() => json(statusBody()));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', provisioner: provisionerWith(transport, log) });
    await computer.reset({ confirm: true });
    expect(computer.resource).toEqual({ sandboxId: 'sbx-2' });
    expect(log).toEqual(['provisioner.reset:true']);
    const plain = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    await expect(plain.reset({ confirm: true })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('applies the network policy at the server and then at the host', async () => {
    const log: string[] = [];
    let refuse = false;
    const { transport } = fakeTransport((call) => (call.path === '/v1/network-policy' ? (refuse ? json({ error: { code: 'bad_request', message: 'no' } }, 400) : json({ networkPolicy: {} })) : json(statusBody())));
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', provisioner: provisionerWith(transport, log) });
    await computer.start();
    const policy: NetworkPolicy = { mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true };
    await computer.setNetworkPolicy(policy);
    expect(log.at(-1)).toBe('provisioner.setNetworkPolicy');
    refuse = true;
    log.length = 0;
    await expect(computer.setNetworkPolicy(policy)).rejects.toMatchObject({ code: 'bad_request' });
    expect(log).toEqual([]); // the host is not changed when the server refused
  });

  it('requires a transport or a provisioner and a known controller', () => {
    expect(() => new RemoteComputer({ id: 'c', backend: 'aca-sandbox' })).toThrow(/transport or a provisioner/);
    const { transport } = fakeTransport(() => json({}));
    expect(() => new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport }).setController('s', 'root' as never)).toThrow(BotdeskError);
  });
});

describe('RemoteComputer event stream', () => {
  const sse = (...parts: string[]): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );

  it('forwards events, resumes after the last id and hides faulty listeners from the stream', async () => {
    const requested: string[] = [];
    const opened = { type: 'screen-opened', screen: { id: 's1', label: 'one', width: 1, height: 1, controller: 'idle' } };
    const { transport } = fakeTransport((call) => {
      requested.push(call.path);
      if (requested.length === 1) return sse('event: hello\ndata: {"seq":5}\n\n', `id: 6\nevent: computer\ndata: ${JSON.stringify(opened)}\n\n`, ': keep-alive\n\n');
      return sse('event: hello\ndata: {"seq":6}\n\n', 'id: 7\nevent: computer\ndata: {"type":"screen-closed","screenId":"s1"}\n\n');
    });
    const computer = new RemoteComputer({ id: 'c', backend: 'aca-sandbox', transport });
    const seen: ComputerEvent[] = [];
    computer.on(() => {
      throw new Error('a faulty listener');
    });
    const off = computer.on((event) => seen.push(event));
    const deadline = Date.now() + 5000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    off();
    expect(seen.map((event) => event.type)).toEqual(['screen-opened', 'screen-closed']);
    expect(requested[0]).toBe('/v1/events');
    expect(requested[1]).toBe('/v1/events?since=6');
  });
});

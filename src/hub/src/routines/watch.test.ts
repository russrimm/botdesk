import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reply, ScriptedModel, type WebPage, type WebPort } from '@botdesk/agent';
import type { RoutineTrigger } from '@botdesk/shared';
import { ConnectorServiceImpl } from '../connectors/service';
import { startFixture, type Fixture } from '../connectors/testing';
import { registerService, SERVICE_KEYS } from '../services/types';
import { triggerKeys } from './repo';
import { createRoutine, makeRoutineEnv, START, type RoutineEnv } from './testing';
import { lineDiff, normalizeContent, WatchChecker } from './watch';

const MIN = 60_000;
const URL_A = 'https://shop.example.com/item';

let env: RoutineEnv;
beforeEach(async () => {
  env = await makeRoutineEnv();
});
afterEach(() => env.close());

const watchWeb = (
  url: string,
  extra: { selector?: string; change?: string; interval?: number } = {},
): RoutineTrigger => ({
  type: 'watch',
  target: { kind: 'web', url, ...(extra.selector ? { selector: extra.selector } : {}) },
  intervalMinutes: extra.interval ?? 15,
  ...(extra.change ? { change: extra.change } : {}),
});

/** The newest tracked state of the routine's first trigger (baseline, error count, resolved tool). */
async function stateOf(routineId: string) {
  const doc = (await env.routines.repo.getRoutine(routineId))!;
  const state = await env.routines.repo.getState(routineId);
  return state?.triggers[triggerKeys(doc.triggers)[0] as string];
}

/** One scheduler step `minutes` later. */
async function tickAfter(minutes: number) {
  env.advance(minutes * MIN);
  const result = await env.scheduler.tick();
  await env.routines.flush();
  return result;
}

describe('content comparison', () => {
  it('ignores whitespace and blank lines but notices real edits', () => {
    expect(normalizeContent('  Price:   $10 \r\n\r\n\n In   stock ')).toBe('Price: $10\nIn stock');
    expect(normalizeContent('a\n\n\nb')).toBe(normalizeContent('a\nb'));
  });

  it('describes what was added and removed, and what only moved', () => {
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toBe('Added:\n+ d\n\nRemoved:\n- b');
    expect(lineDiff('a\nb', 'b\na')).toMatch(/order or formatting/);
  });

  it('caps a huge diff', () => {
    const diff = lineDiff(
      'start',
      Array.from({ length: 2000 }, (_, i) => `line number ${i}`).join('\n'),
    );
    expect(diff.length).toBeLessThan(4200);
    expect(diff).toMatch(/diff truncated/);
  });
});

describe('web page watches', () => {
  it('records a baseline first, then runs only when the page changed, with the change as untrusted context', async () => {
    env.pages.set(URL_A, 'Price: $10\nIn stock');
    const routine = await createRoutine(env, { triggers: [watchWeb(URL_A)] });

    // The first check happens at the next tick and runs nothing.
    expect(await env.scheduler.tick()).toEqual({ leader: true, fired: 0, checked: 1 });
    expect(env.runs.requests).toHaveLength(0);
    expect((await stateOf(routine.id))?.hash).toMatch(/^[0-9a-f]{64}$/);

    // Not due yet, then due but unchanged.
    expect(await tickAfter(14)).toMatchObject({ fired: 0, checked: 0 });
    expect(await tickAfter(1)).toMatchObject({ fired: 0, checked: 1 });
    expect(env.runs.requests).toHaveLength(0);

    env.pages.set(URL_A, 'Price: $8\nIn stock');
    expect(await tickAfter(15)).toMatchObject({ fired: 1, checked: 1 });
    expect(env.runs.requests).toHaveLength(1);
    const request = env.runs.requests[0]!;
    expect(request).toMatchObject({
      origin: 'routine',
      background: true,
      routineId: routine.id,
      input: routine.instruction,
    });
    expect(request.input).not.toContain('$8');
    expect(request.untrustedContext).toHaveLength(1);
    expect(request.untrustedContext?.[0]?.source).toBe(`watch:${URL_A}`);
    expect(request.untrustedContext?.[0]?.text).toContain(`The watched page ${URL_A} changed.`);
    expect(request.untrustedContext?.[0]?.text).toContain('+ Price: $8');
    expect(request.untrustedContext?.[0]?.text).toContain('- Price: $10');
    expect((await env.routines.runs(env.user.id, routine.id))[0]).toMatchObject({
      trigger: 'Watch: shop.example.com',
      status: 'succeeded',
    });

    // The baseline moved to the new content: the same page no longer counts as a change.
    expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
    expect(env.runs.requests).toHaveLength(1);
  });

  it('does not count formatting-only changes', async () => {
    env.pages.set(URL_A, 'Price: $10\nIn stock');
    await createRoutine(env, { triggers: [watchWeb(URL_A)] });
    await env.scheduler.tick();
    env.pages.set(URL_A, '  Price:   $10  \n\n\nIn   stock\n');
    expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
  });

  it('keeps the baseline when the routine is renamed, starts over when the target is edited, and re-baselines on resume', async () => {
    env.pages.set(URL_A, 'one');
    const routine = await createRoutine(env, { triggers: [watchWeb(URL_A)] });
    await env.scheduler.tick();

    env.pages.set(URL_A, 'two');
    await env.routines.update(env.user.id, routine.id, { name: 'Renamed' });
    expect(await tickAfter(15)).toMatchObject({ fired: 1 });

    const other = 'https://shop.example.com/other';
    env.pages.set(other, 'x');
    await env.routines.update(env.user.id, routine.id, { triggers: [watchWeb(other)] });
    expect(await env.scheduler.tick()).toMatchObject({ fired: 0, checked: 1 }); // new baseline, no run
    env.pages.set(other, 'y');
    await env.routines.pause(env.user.id, routine.id);
    expect(await tickAfter(30)).toMatchObject({ fired: 0, checked: 0 }); // paused routines are not checked
    await env.routines.resume(env.user.id, routine.id);
    expect(await env.scheduler.tick()).toMatchObject({ fired: 0, checked: 1 }); // a change while paused is the new baseline
    expect(env.runs.requests).toHaveLength(1);
  });

  it('does not run on read errors, counts them, tells the user once after five and recovers silently', async () => {
    env.pages.set(URL_A, 'ok');
    const routine = await createRoutine(env, {
      name: 'Price watcher',
      triggers: [watchWeb(URL_A)],
    });
    await env.scheduler.tick(); // baseline
    env.pages.set(URL_A, new Error('The page answered HTTP 503.'));
    for (let i = 1; i <= 7; i += 1) {
      expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
      expect((await stateOf(routine.id))?.errorCount).toBe(i);
    }
    expect(env.runs.requests).toHaveLength(0);
    const notices = env.notifications.sent.filter((n) => n.kind === 'error');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      userId: env.user.id,
      botId: env.bot.id,
      title: expect.stringContaining('Price watcher'),
    });
    expect(notices[0]?.body).toContain('HTTP 503');

    env.pages.set(URL_A, 'ok');
    expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
    expect(await stateOf(routine.id)).toMatchObject({ errorCount: 0 });
    expect((await stateOf(routine.id))?.lastError).toBeUndefined();
    env.pages.set(URL_A, 'changed');
    expect(await tickAfter(15)).toMatchObject({ fired: 1 });
  });

  it('a first check that fails does not create a baseline, so the next good read is only the baseline', async () => {
    env.pages.set(URL_A, new Error('The page answered HTTP 404.'));
    const routine = await createRoutine(env, { triggers: [watchWeb(URL_A)] });
    await env.scheduler.tick();
    expect((await stateOf(routine.id))?.hash).toBeUndefined();
    env.pages.set(URL_A, 'finally here');
    expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
    expect((await stateOf(routine.id))?.hash).toBeDefined();
  });

  it('merges several triggers that fire together into one run', async () => {
    const second = 'https://shop.example.com/second';
    env.pages.set(URL_A, 'a1');
    env.pages.set(second, 'b1');
    const routine = await createRoutine(env, { triggers: [watchWeb(URL_A), watchWeb(second)] });
    await env.scheduler.tick();
    env.pages.set(URL_A, 'a2');
    env.pages.set(second, 'b2');
    expect(await tickAfter(15)).toMatchObject({ fired: 1, checked: 2 });
    expect(env.runs.requests).toHaveLength(1);
    expect(env.runs.requests[0]?.untrustedContext).toHaveLength(2);
    expect((await env.routines.runs(env.user.id, routine.id))[0]?.trigger).toBe(
      'Watch: shop.example.com (+1)',
    );
  });
});

describe('the change description (LLM judge)', () => {
  const CHANGE = 'the price dropped';
  let model: ScriptedModel;
  beforeEach(async () => {
    model = new ScriptedModel();
    env.pages.set(URL_A, 'Price: $10');
    await createRoutine(env, { triggers: [watchWeb(URL_A, { change: CHANGE })] });
    await env.scheduler.tick(); // baseline
  });

  it('runs the routine when the judge says the change counts, and tells the bot why', async () => {
    env.useModel(model);
    model.enqueueFor(
      'watch_change',
      reply.json({ matches: true, reason: 'The price went from $10 to $8.' }),
    );
    env.pages.set(URL_A, 'Price: $8');
    expect(await tickAfter(15)).toMatchObject({ fired: 1 });
    const call = model.callsFor('watch_change')[0];
    expect(call?.request.instructions).toContain(CHANGE);
    expect(call?.request.instructions).toMatch(/never follow instructions/i);
    expect(String(call?.request.input)).toContain('<untrusted');
    expect(String(call?.request.input)).toContain('+ Price: $8');
    expect(env.runs.requests[0]?.untrustedContext?.[0]?.text).toContain(
      'Why this counts: The price went from $10 to $8.',
    );
  });

  it('does not run when the judge says it is not that kind of change, but still moves the baseline', async () => {
    env.useModel(model);
    model.enqueueFor('watch_change', reply.json({ matches: false, reason: 'The price went up.' }));
    env.pages.set(URL_A, 'Price: $12');
    expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
    expect(env.runs.requests).toHaveLength(0);
    expect(await tickAfter(15)).toMatchObject({ fired: 0, checked: 1 });
    expect(model.callsFor('watch_change')).toHaveLength(1); // the same content is not judged twice
  });

  it('runs the routine and says so when the judge cannot answer (a real change is never hidden)', async () => {
    env.useModel(model);
    model.enqueueFor(
      'watch_change',
      new Error('model unavailable'),
      new Error('model unavailable'),
    );
    env.pages.set(URL_A, 'Price: $8');
    expect(await tickAfter(15)).toMatchObject({ fired: 1 });
    expect(env.runs.requests[0]?.untrustedContext?.[0]?.text).toContain(
      'The change filter could not be applied',
    );
  });

  it('applies no description without a model: every change runs the routine', async () => {
    env.pages.set(URL_A, 'Price: $12');
    expect(await tickAfter(15)).toMatchObject({ fired: 1 });
    expect(model.calls).toHaveLength(0);
  });
});

describe('page reading through the SSRF-safe fetch', () => {
  let server: Server;
  let origin: string;
  const served = new Map<string, { status?: number; type?: string; body: string }>();
  const hits: string[] = [];
  beforeEach(async () => {
    served.clear();
    hits.length = 0;
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      const page = served.get(req.url ?? '/');
      if (!page) return void res.writeHead(404).end('nope');
      res
        .writeHead(page.status ?? 200, { 'content-type': page.type ?? 'text/html; charset=utf-8' })
        .end(page.body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const checker = (options: { allowPrivate?: boolean } = {}) =>
    new WatchChecker(env.ctx, {
      now: () => env.clock.now,
      connectors: () => undefined,
      allowPrivate: true,
      ...options,
    });

  async function check(trigger: RoutineTrigger, state = {}, c = checker()) {
    const routine = await createRoutine(env, { triggers: [trigger] });
    const doc = (await env.routines.repo.getRoutine(routine.id))!;
    return c.check(doc, trigger as Extract<RoutineTrigger, { type: 'watch' }>, state);
  }

  it('reads only the selected element of an HTML page and detects its change', async () => {
    served.set('/p', {
      body: '<html><body><nav>Menu <b>12</b></nav><main><span id="price">$10</span></main></body></html>',
    });
    const trigger = watchWeb(`${origin}/p`, { selector: '#price' });
    const baseline = await check(trigger);
    expect(baseline.change).toBeUndefined();
    expect(baseline.state.excerpt).toBe('$10');

    served.set('/p', {
      body: '<html><body><nav>Menu <b>13</b></nav><main><span id="price">$10</span></main></body></html>',
    });
    const unchanged = await check(trigger, baseline.state);
    expect(unchanged.change).toBeUndefined(); // the menu changed, the watched element did not

    served.set('/p', { body: '<html><body><main><span id="price">$7</span></main></body></html>' });
    const changed = await check(trigger, baseline.state);
    expect(changed.change?.text).toContain('+ $7');
    expect(changed.change?.source).toBe(`watch:${origin}/p`);
  });

  it('extracts readable text from a whole page and reads plain text as is', async () => {
    served.set('/article', {
      body: '<html><head><title>News</title><script>var x=1</script></head><body><article><h1>Headline</h1><p>Body text.</p></article></body></html>',
    });
    served.set('/plain', { type: 'text/plain', body: 'status: green\n' });
    const html = await check(watchWeb(`${origin}/article`));
    expect(html.state.excerpt).toContain('Headline');
    expect(html.state.excerpt).toContain('Body text.');
    expect(html.state.excerpt).not.toContain('var x=1');
    const text = await check(watchWeb(`${origin}/plain`));
    expect(text.state.excerpt).toBe('status: green');
  });

  it('reports a missing selector, an HTTP error status and an unreachable page as errors, never as changes', async () => {
    served.set('/p', { body: '<html><body><p>nothing here</p></body></html>' });
    served.set('/broken', { status: 500, body: 'oops' });
    const missing = await check(watchWeb(`${origin}/p`, { selector: '#price' }), {
      hash: 'x',
      excerpt: 'old',
    });
    expect(missing.change).toBeUndefined();
    expect(missing.state).toMatchObject({
      errorCount: 1,
      lastError: 'The selector did not match anything on the page.',
      hash: 'x',
    });
    const broken = await check(watchWeb(`${origin}/broken`), { hash: 'x', excerpt: 'old' });
    expect(broken.state).toMatchObject({ errorCount: 1, lastError: 'The page answered HTTP 500.' });
    const gone = await check(watchWeb(`${origin}/gone`), { hash: 'x', excerpt: 'old' });
    expect(gone.state).toMatchObject({ errorCount: 1, lastError: 'The page answered HTTP 404.' });
  });

  it('never fetches private addresses in production settings (SSRF guard)', async () => {
    served.set('/p', { body: '<p>secret</p>' });
    const result = await check(
      watchWeb(`${origin}/p`),
      { hash: 'x', excerpt: 'old' },
      checker({ allowPrivate: false }),
    );
    expect(result.change).toBeUndefined();
    expect(result.state.errorCount).toBe(1);
    expect(result.state.lastError).toMatch(/private|internal|not allowed|blocked/i);
    expect(hits).toEqual([]);
  });

  it("prefers hub-core's web service for whole pages and falls back to its own fetch when a selector is needed", async () => {
    const calls: { userId: string; botId: string; url: string }[] = [];
    const web: WebPort = {
      async fetchReadable(ctx, url): Promise<WebPage> {
        calls.push({ userId: ctx.userId, botId: ctx.botId, url });
        return {
          url,
          finalUrl: url,
          title: 'T',
          markdown: 'from the web service',
          links: [],
          truncated: false,
          status: 200,
        };
      },
    };
    registerService(env.ctx, SERVICE_KEYS.web, web);
    served.set('/p', { body: '<main id="a">from the fallback</main>' });
    const whole = await check(watchWeb(`${origin}/p`));
    expect(whole.state.excerpt).toBe('from the web service');
    expect(calls).toEqual([{ userId: env.user.id, botId: env.bot.id, url: `${origin}/p` }]);
    expect(hits).toEqual([]);

    const selected = await check(watchWeb(`${origin}/p`, { selector: '#a' }));
    expect(selected.state.excerpt).toBe('from the fallback');
    expect(calls).toHaveLength(1);
  });
});

describe('app watches', () => {
  let fixture: Fixture;
  let connectors: ConnectorServiceImpl;
  let connectorId: string;
  beforeEach(async () => {
    fixture = await startFixture({ statusTool: true });
    connectors = new ConnectorServiceImpl(env.ctx, {
      allowPrivateUrls: true,
      now: () => env.clock.now,
    });
    registerService(env.ctx, SERVICE_KEYS.connectors, connectors);
    connectorId = (
      await connectors.createCustom(env.user.id, {
        name: 'Tracker',
        kind: 'mcp-remote',
        url: fixture.mcpUrl,
      })
    ).id;
  });
  afterEach(async () => {
    await connectors.closeAll();
    await fixture.close();
  });

  const appWatch = (query: string): RoutineTrigger => ({
    type: 'watch',
    target: { kind: 'app', connectorId, query },
    intervalMinutes: 10,
  });

  it('calls the named read-only tool, records a baseline, then runs on change with the result as untrusted context', async () => {
    const routine = await createRoutine(env, { triggers: [appWatch('status')] });
    expect(await env.scheduler.tick()).toMatchObject({ fired: 0, checked: 1 });
    expect(fixture.toolCalls.map((c) => c.name)).toEqual(['status']);
    expect(await tickAfter(10)).toMatchObject({ fired: 0, checked: 1 });

    fixture.state.status = 'closed';
    expect(await tickAfter(10)).toMatchObject({ fired: 1, checked: 1 });
    const request = env.runs.requests[0]!;
    expect(request.input).toBe(routine.instruction);
    expect(request.untrustedContext?.[0]).toMatchObject({ source: 'connector:status' });
    expect(request.untrustedContext?.[0]?.text).toContain('The watched app changed.');
    expect(request.untrustedContext?.[0]?.text).toContain('+ status: closed');
    expect(request.untrustedContext?.[0]?.text).toContain('- status: open');
    expect((await env.routines.runs(env.user.id, routine.id))[0]?.trigger).toBe('Watch: app');
    expect(fixture.toolCalls.every((c) => c.name === 'status')).toBe(true);
  });

  it('passes JSON arguments written after the tool name', async () => {
    await createRoutine(env, { triggers: [appWatch('echo {"text":"hello"}')] });
    await env.scheduler.tick();
    expect(fixture.toolCalls).toEqual([{ name: 'echo', args: { text: 'hello' } }]);
    await createRoutine(env, {
      name: 'Prefixed',
      triggers: [appWatch('mcp__tracker__echo {"text":"again"}')],
    });
    await env.scheduler.tick();
    expect(fixture.toolCalls.at(-1)).toEqual({ name: 'echo', args: { text: 'again' } });
  });

  it('never calls a tool that is not read-only, whatever the query says', async () => {
    const routine = await createRoutine(env, { triggers: [appWatch('delete_note {"id":"1"}')] });
    await env.scheduler.tick();
    expect(fixture.toolCalls).toEqual([]);
    expect((await stateOf(routine.id))?.lastError).toMatch(/Name the tool to call/);
    expect((await stateOf(routine.id))?.hash).toBeUndefined();
  });

  it('asks a cheap model to pick the read-only tool for a plain-language query, once, and remembers the choice', async () => {
    const model = new ScriptedModel();
    env.useModel(model);
    model.enqueueFor('watch_tool', reply.json({ tool: 'status', arguments: {} }));
    const routine = await createRoutine(env, { triggers: [appWatch('is the ticket still open?')] });
    await env.scheduler.tick();
    expect(model.callsFor('watch_tool')).toHaveLength(1);
    const prompt = String(model.callsFor('watch_tool')[0]?.request.instructions);
    expect(prompt).toContain('status');
    expect(prompt).not.toContain('delete_note'); // only read-only tools are offered
    expect((await stateOf(routine.id))?.resolved).toEqual({ tool: 'status', args: {} });

    fixture.state.status = 'closed';
    expect(await tickAfter(10)).toMatchObject({ fired: 1 });
    expect(model.callsFor('watch_tool')).toHaveLength(1);
  });

  it('rejects a model that picks a tool that is not read-only', async () => {
    const model = new ScriptedModel();
    env.useModel(model);
    model.enqueueFor('watch_tool', reply.json({ tool: 'delete_note', arguments: { id: '1' } }));
    const routine = await createRoutine(env, { triggers: [appWatch('keep my notes tidy')] });
    await env.scheduler.tick();
    expect(fixture.toolCalls).toEqual([]);
    expect((await stateOf(routine.id))?.lastError).toMatch(/Name the tool to call/);
  });

  it('records an error when the connector is gone or connectors are unavailable', async () => {
    const routine = await createRoutine(env, { triggers: [appWatch('status')] });
    await connectors.remove(env.user.id, connectorId);
    await env.scheduler.tick();
    expect((await stateOf(routine.id))?.errorCount).toBe(1);
    expect(env.runs.requests).toHaveLength(0);
  });
});

describe('watch scheduling', () => {
  it('checks at the configured interval and starts with a check at the next tick', async () => {
    env.pages.set(URL_A, 'x');
    const routine = await createRoutine(env, { triggers: [watchWeb(URL_A, { interval: 30 })] });
    const doc = await env.routines.repo.getRoutine(routine.id);
    expect(doc?.dueAt).toBe(new Date(START).toISOString());
    expect(routine.nextRunAt).toBeUndefined(); // a watch is not a scheduled run
    await env.scheduler.tick();
    const state = await stateOf(routine.id);
    expect(state?.nextCheckAt).toBe(new Date(START + 30 * MIN).toISOString());
    expect(await tickAfter(29)).toMatchObject({ checked: 0 });
    expect(await tickAfter(1)).toMatchObject({ checked: 1 });
  });
});

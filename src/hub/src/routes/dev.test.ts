import { afterEach, describe, expect, it } from 'vitest';
import type { Message, Paged } from '@botdesk/shared';
import { MAX_SCRIPT_STEPS } from '../services/runs/script';
import { createTestHub, waitFor, type TestHub } from '../test-harness';

const textOf = (message: Message): string =>
  message.parts.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ');

describe('POST /api/dev/model-script (scripted model for tests and E2E)', () => {
  let th: TestHub;
  afterEach(async () => {
    await th.close();
  });
  const messages = async (botId: string) => (await th.api<Paged<Message>>('GET', `/api/bots/${botId}/messages`)).json.items;

  it('queues steps per label and the bot answers from them, in order', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    const loaded = await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: 'First answer.' }, { text: 'Second answer.' }] } });
    expect(loaded.status).toBe(200);
    expect(loaded.json).toEqual({ ok: true, queued: { planner: 2 } });
    expect((await th.api('GET', '/api/dev/model-script')).json).toMatchObject({ remaining: { planner: 2, cua: 0, review: 0, summarize: 0 }, requests: 0 });

    await th.send(bot.id, 'one');
    await th.idle();
    await th.send(bot.id, 'two');
    await th.idle();
    expect((await messages(bot.id)).filter((m) => m.authorKind === 'bot').map(textOf)).toEqual(['First answer.', 'Second answer.']);
    expect((await th.api('GET', '/api/dev/model-script')).json).toMatchObject({ remaining: { planner: 0 }, requests: 2 });
  });

  it('appends by default and replaces everything with reset', async () => {
    th = await createTestHub();
    await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: 'a' }], review: [{ json: { decision: 'allow' } }] } });
    const appended = await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: 'b' }] } });
    expect(appended.json.queued).toEqual({ planner: 2 });
    const reset = await th.api('POST', '/api/dev/model-script', { reset: true, queues: { planner: [{ text: 'c' }] } });
    expect(reset.json.queued).toEqual({ planner: 1 });
    expect((await th.api('GET', '/api/dev/model-script')).json.remaining).toMatchObject({ planner: 1, review: 0 });
  });

  it('accepts every step kind', async () => {
    th = await createTestHub();
    const res = await th.api('POST', '/api/dev/model-script', {
      queues: {
        planner: [
          { text: 'hello' },
          { call: { name: 'web_fetch', args: { url: 'https://example.com' }, callId: 'call_1' } },
          { calls: [{ name: 'notify', args: { title: 't', body: 'b' } }, { name: 'web_search' }] },
          { json: { any: 'document' } },
          { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'raw' }] }] },
          { incomplete: 'max_output_tokens' },
          { error: 'boom' },
          { delayMs: 10, text: 'slowly' },
        ],
        cua: [
          { computer: { actions: [{ type: 'click', x: 10, y: 20 }, { type: 'type', text: 'hi' }], safetyChecks: [{ id: 'sc_1', code: 'malicious_instructions', message: 'careful' }], text: 'Clicking' } },
        ],
        review: [{ json: { decision: 'ask', warnings: [], matchedRuleIds: [], reason: 'because' } }],
        default: [{ text: 'fallback' }],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json.queued).toEqual({ planner: 8, cua: 1, review: 1, default: 1 });
  });

  it('runs scripted failures through the normal error path', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ error: 'scripted failure' }] } });
    await th.send(bot.id, 'go');
    await th.idle();
    const system = (await messages(bot.id)).find((m) => m.authorKind === 'system');
    expect(textOf(system as Message)).toContain('Ada could not finish');
  });

  it('delays a step by delayMs', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ delayMs: 300, text: 'finally' }] } });
    const started = Date.now();
    await th.send(bot.id, 'wait for it');
    await waitFor(async () => (await messages(bot.id)).some((m) => textOf(m) === 'finally'), 5000, 'the delayed answer');
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    await th.idle();
  });

  it('rejects malformed scripts without queueing any of it', async () => {
    th = await createTestHub();
    const two = await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: 'a' }, { text: 'b', error: 'c' }] } });
    expect(two.status).toBe(400);
    expect(two.json.error.message).toContain('Queue "planner"');
    expect(two.json.error.message).toContain('exactly one');
    expect((await th.api('POST', '/api/dev/model-script', { queues: { planner: [{}] } })).status).toBe(400);
    expect((await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ txt: 'typo' }] } })).status).toBe(400);
    expect((await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: 'x', delayMs: 120_000 }] } })).status).toBe(400);
    expect((await th.api('POST', '/api/dev/model-script', { queues: { planner: 'nope' } })).status).toBe(400);
    expect((await th.api('POST', '/api/dev/model-script', {})).status).toBe(400);
    const many = Array.from({ length: 501 }, () => ({ text: 'x' }));
    expect((await th.api('POST', '/api/dev/model-script', { queues: { planner: many } })).status).toBe(400);
    const tooMany = Object.fromEntries(['planner', 'cua', 'review'].map((label) => [label, Array.from({ length: Math.ceil(MAX_SCRIPT_STEPS / 3) + 1 }, () => ({ text: 'x' }))]));
    const over = await th.api('POST', '/api/dev/model-script', { queues: tooMany });
    expect(over.status).toBe(422);
    expect(over.json.error.code).toBe('limit_exceeded');
    expect((await th.api('GET', '/api/dev/model-script')).json.remaining).toMatchObject({ planner: 0, cua: 0, review: 0 });
  });

  it('is only available in dev mode with the scripted model', async () => {
    th = await createTestHub({ env: { MODEL_MODE: 'foundry' } });
    const wrongModel = await th.api('POST', '/api/dev/model-script', { queues: { planner: [{ text: 'a' }] } });
    expect(wrongModel.status).toBe(409);
    expect((await th.api('GET', '/api/dev/model-script')).status).toBe(409);
    await th.close();

    th = await createTestHub({ env: { AUTH_MODE: 'entra', PUBLIC_BASE_URL: 'https://app.test' } });
    const headers = { 'x-ms-client-principal-id': 'oid-1', 'x-ms-client-principal-name': 'a@b.test' };
    const post = await th.app.inject({ method: 'POST', url: '/api/dev/model-script', headers, payload: { queues: {} } });
    expect(post.statusCode).toBe(404);
    expect((await th.app.inject({ method: 'GET', url: '/api/dev/model-script', headers })).statusCode).toBe(404);
  });
});

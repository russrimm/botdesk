import { BotdeskError } from '@botdesk/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  FoundryResponsesClient,
  ScriptedModel,
  createTokenProvider,
  extractJson,
  foundryBaseUrl,
  generateJson,
  reply,
  toJsonSchema,
} from '../src/index';
import type { ModelRequest } from '../src/index';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('ScriptedModel protocol checks', () => {
  it('records requests and hands out responses with unique ids', async () => {
    const model = new ScriptedModel({ script: [reply.text('one'), reply.text('two')] });
    const a = await model.create({ input: 'hi' });
    const b = await model.create({ input: 'again' });
    expect(a.id).not.toBe(b.id);
    expect(model.requests.map((r) => r.input)).toEqual(['hi', 'again']);
    expect(model.remaining()).toBe(0);
  });

  it('rejects a previous_response_id it never issued', async () => {
    const model = new ScriptedModel({ script: [reply.text('x')] });
    await expect(model.create({ input: [], previous_response_id: 'resp_nope' })).rejects.toThrow(
      /never returned/,
    );
  });

  it('rejects a follow-up that leaves a function_call or computer_call unanswered', async () => {
    const model = new ScriptedModel({ script: [reply.call('t', {}, 'c1'), reply.text('x')] });
    const first = await model.create({ input: 'go' });
    await expect(model.create({ input: [], previous_response_id: first.id })).rejects.toThrow(
      /Missing outputs for call_id\(s\): c1/,
    );
  });

  it('rejects outputs for unknown call ids', async () => {
    const model = new ScriptedModel({ script: [reply.call('t', {}, 'c1')] });
    const first = await model.create({ input: 'go' });
    await expect(
      model.create({
        input: [{ type: 'function_call_output', call_id: 'zzz', output: 'x' }],
        previous_response_id: first.id,
      }),
    ).rejects.toThrow(/unknown or duplicate call_id/);
  });

  it('enforces one image per computer-tool request', async () => {
    const model = new ScriptedModel({ script: [reply.text('x')] });
    const request: ModelRequest = {
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_image', image_url: PNG },
            { type: 'input_image', image_url: PNG },
          ],
        },
      ],
      tools: [{ type: 'computer' }],
    };
    await expect(model.create(request)).rejects.toThrow(/ONE input image/);
  });

  it('routes per label before falling back to the default queue', async () => {
    const model = new ScriptedModel({
      script: [reply.text('default')],
      queues: { review: [reply.text('review')] },
    });
    const r = await model.create({ input: 'x' }, { label: 'review' });
    const d = await model.create({ input: 'x' }, { label: 'planner' });
    expect(JSON.stringify(r.output)).toContain('review');
    expect(JSON.stringify(d.output)).toContain('default');
  });

  it('finds needles in request JSON and inside embedded image bytes', async () => {
    const model = new ScriptedModel({ script: [reply.text('x'), reply.text('y')] });
    const secretInPng = Buffer.concat([
      Buffer.from('PNGHEADER'),
      Buffer.from('tEXt visible: hunter2-FAKE'),
    ]).toString('base64');
    await model.create({ input: 'plain text with needle-A' });
    await model.create({
      input: [
        {
          role: 'user',
          content: [{ type: 'input_image', image_url: `data:image/png;base64,${secretInPng}` }],
        },
      ],
    });
    expect(model.findInRequests('needle-A')).toEqual([0]);
    expect(model.findInRequests('hunter2-FAKE')).toEqual([1]);
    expect(model.contains('never-sent')).toBe(false);
  });
});

describe('generateJson', () => {
  const schema = z.object({ decision: z.enum(['allow', 'ask']), reason: z.string() });

  it('parses a plain JSON reply and sends a json_schema format', async () => {
    const model = new ScriptedModel({
      script: [reply.json({ decision: 'allow', reason: 'fine' })],
    });
    const out = await generateJson({
      model,
      schema,
      name: 'verdict',
      instructions: 'Decide.',
      input: 'case',
    });
    expect(out).toEqual({ decision: 'allow', reason: 'fine' });
    const sent = model.requests[0]!;
    expect(sent.text?.format).toMatchObject({ type: 'json_schema', name: 'verdict' });
    expect(JSON.stringify(sent.text?.format)).not.toContain('$schema');
  });

  it('accepts fenced JSON with prose around it', () => {
    expect(extractJson('Sure!\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Here you go: {"a":[1,2]} thanks')).toEqual({ a: [1, 2] });
    expect(() => extractJson('no json here')).toThrow();
  });

  it('retries once with feedback when the first reply is invalid', async () => {
    const model = new ScriptedModel({
      script: [reply.text('not json'), reply.json({ decision: 'ask', reason: 'ok' })],
    });
    const out = await generateJson({
      model,
      schema,
      name: 'verdict',
      instructions: 'Decide.',
      input: 'case',
    });
    expect(out.decision).toBe('ask');
    expect(String(model.requests[1]?.input)).toContain('previous reply was not valid');
  });

  it('throws after the attempts are used up', async () => {
    const model = new ScriptedModel({ script: [reply.text('nope'), reply.text('still nope')] });
    await expect(
      generateJson({ model, schema, name: 'verdict', instructions: 'x', input: 'y' }),
    ).rejects.toThrow(/did not return valid JSON/);
  });

  it('falls back from json_schema to json_object to plain text on HTTP 400', async () => {
    const bad = new BotdeskError('model_error', 'format unsupported', 502, { status: 400 });
    const model = new ScriptedModel({
      script: [bad, bad, reply.json({ decision: 'allow', reason: 'r' })],
    });
    const out = await generateJson({
      model,
      schema,
      name: 'verdict',
      instructions: 'x',
      input: 'y',
    });
    expect(out.decision).toBe('allow');
    expect(model.requests.map((r) => r.text?.format.type)).toEqual([
      'json_schema',
      'json_object',
      undefined,
    ]);
  });

  it('retries without `reasoning` when the deployment rejects the parameter', async () => {
    const bad = new BotdeskError('model_error', "Unsupported parameter: 'reasoning.effort'", 502, {
      status: 400,
    });
    const model = new ScriptedModel({
      script: [bad, reply.json({ decision: 'allow', reason: 'r' })],
    });
    const out = await generateJson({
      model,
      schema,
      name: 'verdict',
      instructions: 'x',
      input: 'y',
      reasoningEffort: 'low',
    });
    expect(out.decision).toBe('allow');
    expect(model.requests[0]?.reasoning).toEqual({ effort: 'low' });
    expect(model.requests[1]?.reasoning).toBeUndefined();
    expect(model.requests[1]?.text?.format.type).toBe('json_schema'); // the format was fine
  });

  it('retries with a larger budget when the reply was cut off', async () => {
    const model = new ScriptedModel({
      script: [reply.incomplete(), reply.json({ decision: 'allow', reason: 'r' })],
    });
    await generateJson({
      model,
      schema,
      name: 'verdict',
      instructions: 'x',
      input: 'y',
      maxOutputTokens: 500,
    });
    expect(model.requests[1]?.max_output_tokens).toBe(1000);
  });

  it('toJsonSchema drops the $schema key', () => {
    expect(toJsonSchema(schema)).not.toHaveProperty('$schema');
  });
});

describe('FoundryResponsesClient (no network)', () => {
  const computerResponse = {
    id: 'resp_live1',
    object: 'response',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [] },
      {
        type: 'computer_call',
        id: 'cu_1',
        call_id: 'call_1',
        actions: [{ type: 'screenshot' }],
        pending_safety_checks: null,
        status: 'completed',
      },
    ],
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
  };

  function fakeFetch(respond: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const impl = (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        headers,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return Promise.resolve(respond(url, init ?? {}));
    };
    return { impl: impl as typeof fetch, calls };
  }

  it('posts to {endpoint}openai/v1/responses with an Entra bearer token and the computer tool', async () => {
    const f = fakeFetch(
      () =>
        new Response(JSON.stringify(computerResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = new FoundryResponsesClient({
      endpoint: 'https://cog-test.cognitiveservices.azure.com/',
      deployment: 'gpt-6-luna',
      tokenProvider: () => Promise.resolve('fake-entra-token'),
      fetch: f.impl,
      maxRetries: 0,
    });
    const response = await client.create({
      input: 'go',
      tools: [{ type: 'computer' }],
      instructions: 'be brief',
      max_output_tokens: 500,
    });
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0]!;
    expect(call.url).toBe('https://cog-test.cognitiveservices.azure.com/openai/v1/responses');
    expect(call.headers.get('authorization')).toBe('Bearer fake-entra-token');
    expect(call.body).toMatchObject({
      model: 'gpt-6-luna',
      tools: [{ type: 'computer' }],
      instructions: 'be brief',
      max_output_tokens: 500,
    });
    expect(response.id).toBe('resp_live1');
    expect(response.usage?.total_tokens).toBe(120);
    const call1 = response.output[1] as { call_id: string; pending_safety_checks: unknown };
    expect(call1.call_id).toBe('call_1');
    expect(call1.pending_safety_checks).toBeNull();
  });

  it('chains with previous_response_id and a computer_call_output body untouched', async () => {
    const f = fakeFetch(
      () =>
        new Response(JSON.stringify(computerResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = new FoundryResponsesClient({
      endpoint: 'https://x.cognitiveservices.azure.com',
      deployment: 'd',
      tokenProvider: () => Promise.resolve('t'),
      fetch: f.impl,
      maxRetries: 0,
    });
    await client.create({
      previous_response_id: 'resp_prev',
      input: [
        {
          type: 'computer_call_output',
          call_id: 'c',
          acknowledged_safety_checks: [],
          output: { type: 'computer_screenshot', image_url: PNG },
        },
      ],
    });
    expect(f.calls[0]?.body.previous_response_id).toBe('resp_prev');
    expect(JSON.stringify(f.calls[0]?.body.input)).toContain('computer_screenshot');
  });

  it('maps HTTP errors to BotdeskError(model_error) with the status', async () => {
    const f = fakeFetch(
      () =>
        new Response(JSON.stringify({ error: { message: 'bad format', code: 'invalid' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = new FoundryResponsesClient({
      endpoint: 'https://x.cognitiveservices.azure.com',
      deployment: 'd',
      tokenProvider: () => Promise.resolve('t'),
      fetch: f.impl,
      maxRetries: 0,
    });
    const err = await client.create({ input: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BotdeskError);
    expect((err as BotdeskError).code).toBe('model_error');
    expect((err as BotdeskError).details).toMatchObject({ status: 400 });
    expect(String((err as Error).message)).not.toContain('Bearer');
  });

  it('surfaces an abort as AbortError', async () => {
    const f = fakeFetch(() => new Response('{}', { status: 200 }));
    const client = new FoundryResponsesClient({
      endpoint: 'https://x.cognitiveservices.azure.com',
      deployment: 'd',
      tokenProvider: () => Promise.resolve('t'),
      fetch: f.impl,
      maxRetries: 0,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.create({ input: 'x' }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('normalizes endpoints', () => {
    expect(foundryBaseUrl('https://a.cognitiveservices.azure.com/')).toBe(
      'https://a.cognitiveservices.azure.com/openai/v1/',
    );
    expect(foundryBaseUrl('a.cognitiveservices.azure.com')).toBe(
      'https://a.cognitiveservices.azure.com/openai/v1/',
    );
    expect(foundryBaseUrl('https://a.cognitiveservices.azure.com/openai/v1')).toBe(
      'https://a.cognitiveservices.azure.com/openai/v1/',
    );
  });
});

describe('createTokenProvider', () => {
  it('caches the token until shortly before it expires and shares concurrent refreshes', async () => {
    let calls = 0;
    let clock = 1_000_000;
    const credential = {
      getToken: () => {
        calls += 1;
        return Promise.resolve({ token: `tok${calls}`, expiresOnTimestamp: clock + 60 * 60_000 });
      },
    };
    const provider = createTokenProvider(credential, 'scope', () => clock);
    const [a, b] = await Promise.all([provider(), provider()]);
    expect(a).toBe('tok1');
    expect(b).toBe('tok1');
    expect(calls).toBe(1);
    clock += 30 * 60_000;
    expect(await provider()).toBe('tok1');
    clock += 26 * 60_000; // within 5 minutes of expiry
    expect(await provider()).toBe('tok2');
    expect(calls).toBe(2);
  });
});

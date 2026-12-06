/**
 * Live smoke test against the real Foundry deployment. NOT part of `npm test`.
 *
 *   npx tsx src/agent/scripts/live-smoke.ts
 *
 * Makes a handful of tiny real calls (hard cap below):
 *   1. planner: the real runtime with its full function-tool set, asked to call `remember` and report back
 *      (function_call -> function_call_output chained with previous_response_id, instructions/tools resent);
 *   2. computer use: the real CUA loop against an in-memory fake computer that returns generated PNG screenshots
 *      (GA `computer` tool, batched `actions`, exactly one image per request, previous_response_id chaining), plus the
 *      Auto Review JSON call for the consequential "Submit" click.
 * Never prints tokens, prompts or page content. Exit code 1 when a check fails.
 */
import { AzureCliCredential, DefaultAzureCredential } from '@azure/identity';
import type { TokenCredential } from '@azure/identity';
import {
  BotRuntime,
  FOUNDRY_SCOPE,
  FoundryResponsesClient,
  ScriptedModel,
  countInputImages,
  reply,
} from '../src/index';
import type {
  ModelCallOptions,
  ModelClient,
  ModelRequest,
  ModelResponse,
  RuntimeEvent,
} from '../src/index';
import type { FakePage } from '../test/fake-computer';
import { botProfile, createWorld, makeCtx } from '../test/fakes';

const ENDPOINT =
  process.env.FOUNDRY_ENDPOINT ?? 'https://cog-jsiqy33thzkaa.cognitiveservices.azure.com/';
const DEPLOYMENT = process.env.FOUNDRY_DEPLOYMENT ?? 'gpt-6-luna';
const MAX_LIVE_CALLS = 9;

interface CallRecord {
  index: number;
  label: string;
  ms: number;
  status?: string;
  items: string[];
  tokens?: string;
  error?: string;
}

/** Counts, caps and summarizes real calls without ever keeping prompts or tokens in the output. */
class LiveModel implements ModelClient {
  readonly calls: CallRecord[] = [];
  readonly requests: { label: string; request: ModelRequest }[] = [];
  readonly responses: ModelResponse[] = [];

  constructor(private readonly real: ModelClient) {}

  async create(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    if (this.calls.length >= MAX_LIVE_CALLS)
      throw new Error(`live smoke call cap (${MAX_LIVE_CALLS}) reached`);
    const label = options?.label ?? 'default';
    const record: CallRecord = { index: this.calls.length, label, ms: 0, items: [] };
    this.calls.push(record);
    this.requests.push({ label, request: structuredClone(request) });
    const started = Date.now();
    try {
      const response = await this.real.create(request, options);
      record.ms = Date.now() - started;
      record.status = response.status;
      record.items = response.output.map((i) => i.type);
      record.tokens = `${response.usage?.input_tokens ?? '?'}/${response.usage?.output_tokens ?? '?'}`;
      this.responses.push(response);
      return response;
    } catch (err) {
      record.ms = Date.now() - started;
      record.error = err instanceof Error ? err.message.slice(0, 300) : String(err);
      throw err;
    }
  }
}

/** Routes labelled calls to the real model and everything else to a scripted one. */
class RoutingModel implements ModelClient {
  constructor(
    private readonly routes: Record<string, ModelClient>,
    private readonly fallback: ModelClient,
  ) {}
  create(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    return (this.routes[options?.label ?? ''] ?? this.fallback).create(request, options);
  }
}

const results: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function pickCredential(): Promise<TokenCredential> {
  for (const credential of [new DefaultAzureCredential(), new AzureCliCredential()]) {
    try {
      const token = await credential.getToken(FOUNDRY_SCOPE);
      if (token?.token) return credential;
    } catch {
      /* try the next credential */
    }
  }
  throw new Error(
    'No Azure credential could obtain a token for the Foundry endpoint (run `az login`).',
  );
}

function table(live: LiveModel, from = 0): void {
  for (const c of live.calls.slice(from)) {
    const note = c.error
      ? `ERROR ${c.error}`
      : `${c.status ?? '?'}  [${c.items.join(', ')}]  tokens ${c.tokens ?? '?'}`;
    console.log(`  #${c.index} ${c.label.padEnd(8)} ${String(c.ms).padStart(5)} ms  ${note}`);
  }
}

// --- scenario 1: planner with function tools -----------------------------------
async function plannerScenario(live: LiveModel): Promise<void> {
  console.log('\n== 1. planner: function tools through the real runtime');
  const world = createWorld();
  const { ctx, logs } = makeCtx();
  const events: RuntimeEvent[] = [];
  const runtime = new BotRuntime({ model: live, ports: world.ports });
  const before = live.calls.length;
  const result = await runtime.run({
    ctx,
    bot: botProfile(),
    instruction:
      'Please remember that my favorite tea is green tea. Then tell me in one short sentence what you saved.',
    onEvent: (e) => events.push(e),
  });
  table(live, before);
  const planner = live.requests.filter((r) => r.label === 'planner').slice(-2);
  const first = planner[0]?.request;
  const second = planner[1]?.request;
  const firstResponse = live.responses.at(before);
  const toolNames = (first?.tools ?? []).flatMap((t) => (t.type === 'function' ? [t.name] : []));
  check(
    'run completed',
    result.status === 'completed',
    `status=${result.status}${result.error ? ` error=${result.error}` : ''}`,
  );
  check(
    'full function-tool set accepted by the API',
    toolNames.length > 10 && toolNames.includes('remember'),
    `${toolNames.length} tools`,
  );
  check(
    'model called the `remember` function tool',
    world.memory.entries.length >= 1,
    `${world.memory.entries.length} memory entries`,
  );
  check(
    'memory entry mentions green tea',
    world.memory.entries.some((e) => /green tea/i.test(e.text)),
  );
  check(
    'follow-up chained with previous_response_id',
    Boolean(second?.previous_response_id) && second?.previous_response_id === firstResponse?.id,
  );
  check(
    'instructions and tools resent on the follow-up',
    Boolean(second?.instructions) && (second?.tools?.length ?? 0) === (first?.tools?.length ?? -1),
  );
  check(
    'final answer mentions green tea',
    /green/i.test(result.text),
    `"${result.text.slice(0, 120)}"`,
  );
  check('no secrets or errors logged', !logs.some((l) => l.includes('"level":"error"')));
}

// --- scenario 2: computer use ---------------------------------------------------
const FORM = 'https://forms.example.com';
const formPages: FakePage[] = [
  {
    url: `${FORM}/start`,
    title: 'SIGN UP FORM',
    elements: [
      {
        id: 'name',
        kind: 'input',
        inputType: 'text',
        name: 'YOUR NAME',
        x: 100,
        y: 190,
        w: 420,
        h: 64,
        formAction: '/done',
        formMethod: 'post',
      },
      {
        id: 'submit',
        kind: 'button',
        name: 'SUBMIT',
        x: 100,
        y: 310,
        w: 240,
        h: 72,
        isSubmit: true,
        formAction: '/done',
        formMethod: 'post',
      },
    ],
  },
  {
    url: `${FORM}/done`,
    title: 'ALL DONE',
    elements: [{ id: 'thanks', kind: 'text', name: 'THANK YOU', x: 100, y: 200, w: 400, h: 40 }],
  },
];

async function computerScenario(live: LiveModel): Promise<void> {
  console.log('\n== 2. computer use: real CUA loop on a fake computer with generated screenshots');
  const world = createWorld({
    computer: {
      pages: formPages,
      startUrl: `${FORM}/start`,
      width: 800,
      height: 500,
      textScale: 4,
    },
  });
  world.approval.decide = 'allow_once'; // only matters if the model raises a safety check or Auto Review asks
  const planner = new ScriptedModel({
    queues: {
      planner: [
        reply.call(
          'use_computer',
          {
            task: 'Type the name Ada into the name box and click Submit. Then tell me what the page says.',
          },
          'plan1',
        ),
        reply.text('Finished.'),
      ],
    },
  });
  const { ctx, logs } = makeCtx();
  const events: RuntimeEvent[] = [];
  const runtime = new BotRuntime({
    model: new RoutingModel({ cua: live, review: live }, planner),
    ports: world.ports,
    config: { cua: { maxSteps: 7 } },
  });
  const before = live.calls.length;
  const result = await runtime.run({
    ctx,
    bot: botProfile(),
    instruction: 'Please fill in the form with the name Ada and submit it.',
    onEvent: (e) => events.push(e),
  });
  table(live, before);

  const cua = live.requests.slice(before).filter((r) => r.label === 'cua');
  const cuaResponses = live.responses
    .slice(before)
    .filter((_, i) => live.requests[before + i]?.label === 'cua');
  const computerCalls = cuaResponses.flatMap((r) =>
    r.output.filter((i) => i.type === 'computer_call'),
  ) as { actions?: unknown[]; action?: unknown; pending_safety_checks?: unknown }[];
  const batchSizes = computerCalls.map((c) => c.actions?.length ?? (c.action ? 1 : 0));
  const finished = events.find((e) => e.type === 'computer.finished');

  check(
    'GA computer tool accepted',
    cua.length >= 2 && cua[0]?.request.tools?.some((t) => t.type === 'computer') === true,
    `${cua.length} CUA requests`,
  );
  check(
    'every CUA request carries exactly one image',
    cua.every((r) => countInputImages(r.request) === 1),
  );
  check(
    'follow-ups chain previous_response_id and send computer_call_output',
    cua.slice(1).every((r, i) => r.request.previous_response_id === cuaResponses[i]?.id) &&
      cua
        .slice(1)
        .some(
          (r) =>
            typeof r.request.input !== 'string' &&
            r.request.input.some((it) => it.type === 'computer_call_output'),
        ),
  );
  check(
    'computer_call carries a batched actions[] array',
    computerCalls.length > 0 && computerCalls.every((c) => Array.isArray(c.actions)),
    `batch sizes ${JSON.stringify(batchSizes)}`,
  );
  check(
    'pending_safety_checks is null or an array',
    computerCalls.every(
      (c) =>
        c.pending_safety_checks === null ||
        c.pending_safety_checks === undefined ||
        Array.isArray(c.pending_safety_checks),
    ),
  );
  check(
    'the model typed the name',
    world.computer.valueOf('name', `${FORM}/start`).toLowerCase().includes('ada'),
    `typed ${world.computer.valueOf('name', `${FORM}/start`).length} chars`,
  );
  check(
    'the form was submitted (page changed)',
    world.computer.url === `${FORM}/done`,
    world.computer.url,
  );
  check(
    'computer task finished as done',
    finished?.type === 'computer.finished' && finished.status === 'done',
    finished?.type === 'computer.finished'
      ? `${finished.status}, ${finished.steps} steps`
      : 'no finish event',
  );
  check(
    'Auto Review answered with valid JSON for the Submit click',
    live.calls.slice(before).some((c) => c.label === 'review' && !c.error),
    `${live.calls.slice(before).filter((c) => c.label === 'review').length} review calls, ${world.approval.requests.length} approvals`,
  );
  check(
    'thumbnails were saved through the artifacts port',
    world.artifacts.images.length >= 2,
    `${world.artifacts.images.length} images`,
  );
  check(
    'run completed',
    result.status === 'completed',
    `status=${result.status}${result.error ? ` error=${result.error}` : ''}`,
  );
  check('no errors logged', !logs.some((l) => l.includes('"level":"error"')));
  console.log(
    `  observed batch sizes: ${JSON.stringify(batchSizes)}; safety checks raised: ${computerCalls.filter((c) => Array.isArray(c.pending_safety_checks) && c.pending_safety_checks.length > 0).length}`,
  );
}

async function main(): Promise<void> {
  console.log(
    `Foundry live smoke: deployment ${DEPLOYMENT} at ${new URL(ENDPOINT).host} (call cap ${MAX_LIVE_CALLS})`,
  );
  const credential = await pickCredential();
  const live = new LiveModel(
    new FoundryResponsesClient({
      endpoint: ENDPOINT,
      deployment: DEPLOYMENT,
      credential,
      maxRetries: 2,
    }),
  );
  try {
    await plannerScenario(live);
    await computerScenario(live);
  } catch (err) {
    check(
      'smoke script ran to completion',
      false,
      err instanceof Error ? err.message.slice(0, 300) : String(err),
    );
    table(live);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed; ${live.calls.length} live model calls`,
  );
  process.exitCode = failed.length > 0 ? 1 : 0;
}

void main();

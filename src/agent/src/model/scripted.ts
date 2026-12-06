import { AbortError, raceAbort } from '../util/async';
import type {
  ModelCallOptions,
  ModelClient,
  ModelRequest,
  ModelResponse,
  ModelUsage,
  OutputItem,
  SafetyCheck,
  WireComputerAction,
} from './types';
import { countInputImages, isComputerCall, isFunctionCall } from './types';

/** Thrown when the code under test violates the Responses API protocol (so a test fails loudly instead of the API). */
export class ScriptProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptProtocolError';
  }
}

export interface ScriptedResponseInit {
  output: OutputItem[];
  status?: ModelResponse['status'];
  usage?: ModelUsage;
  incomplete_details?: { reason?: string } | null;
  id?: string;
}

export interface ScriptCall {
  /** Zero-based index of this call across every label. */
  index: number;
  label: string;
  /** Calls recorded so far (this one included). */
  calls: readonly RecordedCall[];
}

export type ScriptStep =
  | ScriptedResponseInit
  | OutputItem[]
  | Error
  | ((
      request: ModelRequest,
      call: ScriptCall,
    ) =>
      | ScriptedResponseInit
      | OutputItem[]
      | Error
      | Promise<ScriptedResponseInit | OutputItem[] | Error>);

export interface RecordedCall {
  index: number;
  label: string;
  /** Deep copy of the request exactly as the runtime sent it. */
  request: ModelRequest;
  response?: ModelResponse;
  error?: unknown;
}

export interface ScriptedModelOptions {
  /** Validate Responses-API protocol invariants on every request (default true). */
  strict?: boolean;
  /** Responses consumed by calls whose label has no queue or handler of its own. */
  script?: ScriptStep[];
  /** Per-label queues (`planner`, `cua`, `review`, `summarize`, `skill`). */
  queues?: Record<string, ScriptStep[]>;
}

/**
 * Deterministic offline model. Replays canned Responses-API output, records every request (deep-copied), and enforces
 * the protocol the real service enforces: `previous_response_id` must exist, every `function_call` / `computer_call` of
 * the previous response needs exactly one matching output, and computer-tool requests carry at most one image.
 *
 * Resolution order for a call labelled `L`: queue `L` -> handler `L` -> default queue.
 */
export class ScriptedModel implements ModelClient {
  readonly calls: RecordedCall[] = [];
  readonly #strict: boolean;
  readonly #queues = new Map<string, ScriptStep[]>();
  readonly #handlers = new Map<string, ScriptStep>();
  readonly #responses = new Map<string, ModelResponse>();
  #seq = 0;

  constructor(options: ScriptedModelOptions = {}) {
    this.#strict = options.strict ?? true;
    this.#queues.set('default', [...(options.script ?? [])]);
    for (const [label, steps] of Object.entries(options.queues ?? {}))
      this.#queues.set(label, [...steps]);
  }

  /** Append steps to the default queue. */
  enqueue(...steps: ScriptStep[]): this {
    return this.enqueueFor('default', ...steps);
  }

  /** Append steps to the queue of one label (`planner`, `cua`, `review`, ...). */
  enqueueFor(label: string, ...steps: ScriptStep[]): this {
    const queue = this.#queues.get(label) ?? [];
    queue.push(...steps);
    this.#queues.set(label, queue);
    return this;
  }

  /** A persistent step used for every call of `label` once its queue is empty. */
  handle(label: string, step: ScriptStep): this {
    this.#handlers.set(label, step);
    return this;
  }

  get requests(): ModelRequest[] {
    return this.calls.map((c) => c.request);
  }

  callsFor(label: string): RecordedCall[] {
    return this.calls.filter((c) => c.label === label);
  }

  requestsFor(label: string): ModelRequest[] {
    return this.callsFor(label).map((c) => c.request);
  }

  /** Indices of recorded requests whose JSON (and decoded data-URL images) contain `needle`. */
  findInRequests(needle: string): number[] {
    const hits: number[] = [];
    this.calls.forEach((c, i) => {
      if (scanText(c.request).includes(needle)) hits.push(i);
    });
    return hits;
  }

  contains(needle: string): boolean {
    return this.findInRequests(needle).length > 0;
  }

  /** Scripted steps nobody consumed (tests assert this is empty to prove the whole flow ran). */
  remaining(label = 'default'): number {
    return this.#queues.get(label)?.length ?? 0;
  }

  async create(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    const label = options?.label ?? 'default';
    const recorded: RecordedCall = {
      index: this.calls.length,
      label,
      request: structuredClone(request),
    };
    this.calls.push(recorded);
    try {
      if (options?.signal?.aborted) throw new AbortError();
      if (this.#strict) this.#checkProtocol(request);
      const step = this.#next(label);
      const resolved =
        typeof step === 'function'
          ? await raceAbort(
              Promise.resolve(
                step(structuredClone(request), { index: recorded.index, label, calls: this.calls }),
              ),
              options?.signal,
            )
          : step;
      if (resolved instanceof Error) throw resolved;
      const response = this.#materialize(resolved);
      recorded.response = response;
      this.#responses.set(response.id, response);
      return structuredClone(response);
    } catch (err) {
      recorded.error = err;
      throw err;
    }
  }

  #next(label: string): ScriptStep {
    const own = this.#queues.get(label);
    if (own && own.length > 0) return own.shift() as ScriptStep;
    const handler = this.#handlers.get(label);
    if (handler) return handler;
    const fallback = this.#queues.get('default');
    if (fallback && fallback.length > 0) return fallback.shift() as ScriptStep;
    throw new ScriptProtocolError(
      `ScriptedModel: no scripted response left for call #${this.calls.length - 1} (label "${label}")`,
    );
  }

  #materialize(step: ScriptedResponseInit | OutputItem[]): ModelResponse {
    const init: ScriptedResponseInit = Array.isArray(step) ? { output: step } : step;
    this.#seq += 1;
    return {
      id: init.id ?? `resp_${this.#seq}`,
      status: init.status ?? 'completed',
      output: structuredClone(init.output),
      usage: init.usage ?? { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      incomplete_details: init.incomplete_details ?? null,
      error: null,
    };
  }

  #checkProtocol(request: ModelRequest): void {
    const hasComputer = request.tools?.some((t) => t.type === 'computer') ?? false;
    if (hasComputer && countInputImages(request) > 1) {
      throw new ScriptProtocolError(
        'Requests that use the computer tool may carry only ONE input image.',
      );
    }
    if (typeof request.input !== 'string') {
      for (const item of request.input) {
        if (item.type === 'computer_call_output') {
          if (
            item.output?.type !== 'computer_screenshot' ||
            !/^data:image\/(png|jpeg);base64,/.test(item.output.image_url ?? '')
          ) {
            throw new ScriptProtocolError(
              `computer_call_output ${item.call_id} must carry a data:image screenshot.`,
            );
          }
        }
      }
    }
    if (!request.previous_response_id) return;
    const previous = this.#responses.get(request.previous_response_id);
    if (!previous) {
      throw new ScriptProtocolError(
        `previous_response_id ${request.previous_response_id} was never returned by this model.`,
      );
    }
    const pending = new Set<string>();
    for (const item of previous.output) {
      if (isFunctionCall(item) || isComputerCall(item)) pending.add(item.call_id);
    }
    const items = typeof request.input === 'string' ? [] : request.input;
    for (const item of items) {
      if (item.type === 'function_call_output' || item.type === 'computer_call_output') {
        if (!pending.delete(item.call_id)) {
          throw new ScriptProtocolError(
            `${item.type} for unknown or duplicate call_id ${item.call_id}.`,
          );
        }
      }
    }
    if (pending.size > 0) {
      throw new ScriptProtocolError(`Missing outputs for call_id(s): ${[...pending].join(', ')}.`);
    }
  }
}

/** JSON of the request plus the decoded bytes of every embedded image, for "does X appear anywhere" assertions. */
export function scanText(request: ModelRequest): string {
  const json = JSON.stringify(request);
  const decoded: string[] = [];
  for (const m of json.matchAll(/data:[a-z]+\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/gi)) {
    decoded.push(Buffer.from(m[1] ?? '', 'base64').toString('latin1'));
  }
  return [json, ...decoded].join('\n');
}

// --- script authoring ------------------------------------------------------
let seq = 0;
const nextId = (prefix: string): string => {
  seq += 1;
  return `${prefix}_${seq}`;
};

const reasoning = (): OutputItem => ({ type: 'reasoning', id: nextId('rs'), summary: [] });

function message(text: string): OutputItem {
  return {
    type: 'message',
    id: nextId('msg'),
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
}

/** Builders for canned responses that look like real Responses-API output. */
export const reply = {
  /** A final assistant message. */
  text(text: string, usage?: ModelUsage): ScriptedResponseInit {
    return { output: [reasoning(), message(text)], ...(usage ? { usage } : {}) };
  },
  /** One function call. `args` may be a raw string to simulate malformed JSON. */
  call(name: string, args: unknown, callId?: string): ScriptedResponseInit {
    return reply.calls({ name, args, callId });
  },
  calls(...calls: { name: string; args: unknown; callId?: string }[]): ScriptedResponseInit {
    return {
      output: [
        reasoning(),
        ...calls.map(
          (c): OutputItem => ({
            type: 'function_call',
            id: nextId('fc'),
            call_id: c.callId ?? nextId('call'),
            name: c.name,
            arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}),
          }),
        ),
      ],
    };
  },
  /** A `computer_call` with a batched `actions` array. `safetyChecks: null` mimics the API returning null. */
  computer(
    actions: WireComputerAction[],
    options: { callId?: string; safetyChecks?: SafetyCheck[] | null; text?: string } = {},
  ): ScriptedResponseInit {
    const output: OutputItem[] = [reasoning()];
    if (options.text) output.push(message(options.text));
    output.push({
      type: 'computer_call',
      id: nextId('cu'),
      call_id: options.callId ?? nextId('call'),
      actions,
      pending_safety_checks: options.safetyChecks === undefined ? [] : options.safetyChecks,
      status: 'completed',
    });
    return { output };
  },
  /** A reply whose text is a JSON document (for `generateJson`). */
  json(value: unknown): ScriptedResponseInit {
    return reply.text(JSON.stringify(value));
  },
  items(...items: OutputItem[]): ScriptedResponseInit {
    return { output: items };
  },
  incomplete(reason = 'max_output_tokens'): ScriptedResponseInit {
    return { output: [reasoning()], status: 'incomplete', incomplete_details: { reason } };
  },
};

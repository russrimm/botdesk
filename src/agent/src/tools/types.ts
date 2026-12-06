import type { UserSettings } from '@botdesk/shared';
import type { z } from 'zod';
import type { ResolvedConfig } from '../config';
import { toJsonSchema } from '../model/json';
import type { JsonObject, ModelClient } from '../model/types';
import type { AgentPorts, ComputerDescriptor, RunContext } from '../ports';
import type { ReviewGate } from '../runtime/gate';
import type { ScreenSession } from '../runtime/screen';
import type { RunState } from '../runtime/state';
import type { Transcript } from '../runtime/transcript';
import type { BotProfile, RuntimeEvent } from '../types';
import type { WaitMeter } from '../util/budget';
import { errorMessage } from '../util/async';

/** Everything a tool may use while it runs. Built once per run by the runtime. */
export interface ToolRuntime {
  ctx: RunContext;
  ports: AgentPorts;
  bot: BotProfile;
  config: ResolvedConfig;
  model: ModelClient;
  /** Fresh user settings (they can change mid-run). */
  settings(): Promise<UserSettings>;
  /** The user's computer as advertised by `ComputerPort.describe`; null when there is none. */
  descriptor: ComputerDescriptor | null;
  gate: ReviewGate;
  screen: ScreenSession;
  state: RunState;
  transcript: Transcript;
  emit(event: RuntimeEvent): void;
  /** Await a human (approval, take-over, secure form) without charging the wait to the time budget; aborts with the run. */
  waitHuman<T>(work: Promise<T>): Promise<T>;
  /** Human waiting time so far; computer-use budgets subtract it. */
  meter: WaitMeter;
}

export interface ToolResult {
  /** Text shown to the model. */
  text: string;
  /** False marks the call as failed in the transcript. Default true. */
  ok?: boolean;
  /** Set when `text` is outside content: it is wrapped with `wrapUntrusted(untrusted, text)`. */
  untrusted?: string;
  /** Trusted lines placed before the wrapped content. */
  header?: string;
  /** Replaces the transcript summary once the call finished. */
  summary?: string;
  /** Ends the run after this tool (the bot asked the human something). */
  endRun?: 'needs_input';
  /** The step could not be completed (denied, cancelled, expired): a computer-use task must stop as `blocked`. */
  blocked?: boolean;
}

export type ToolScope = 'planner' | 'cua' | 'both';

export type PreparedCall =
  | { ok: true; describe: string; run(rt: ToolRuntime): Promise<ToolResult> }
  | { ok: false; error: string };

/** A tool with its argument type erased; `prepare` validates raw model arguments and returns something runnable. */
export interface Tool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments. */
  readonly parameters: JsonObject;
  readonly scope: ToolScope;
  /** `none` when the tool adds its own card to the transcript (computer task, approval, take-over, secure form). */
  readonly transcript: 'tool' | 'none';
  /** The tool changes what is on screen, so a computer-use task sends a fresh screenshot after it. */
  readonly changesScreen: boolean;
  prepare(raw: unknown): PreparedCall;
}

export interface ToolDefinition<A> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  /** Overrides the schema-derived JSON Schema (connector tools bring their own). */
  parameters?: JsonObject;
  scope?: ToolScope;
  transcript?: 'tool' | 'none';
  changesScreen?: boolean;
  /** One-line, present-tense summary for the transcript. Must not contain secrets. */
  describe(args: A): string;
  run(args: A, rt: ToolRuntime): Promise<ToolResult>;
}

export function defineTool<A>(def: ToolDefinition<A>): Tool {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters ?? toJsonSchema(def.schema),
    scope: def.scope ?? 'planner',
    transcript: def.transcript ?? 'tool',
    changesScreen: def.changesScreen ?? false,
    prepare(raw) {
      const parsed = def.schema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
          .join('; ');
        return { ok: false, error: `Invalid arguments for ${def.name}: ${issues}` };
      }
      const args = parsed.data;
      return {
        ok: true,
        describe: def.describe(args),
        run: (rt) => def.run(args, rt),
      };
    },
  };
}

/** A failed tool result with a safe message. */
export function failure(message: string): ToolResult {
  return { text: message, ok: false };
}

export function failureFrom(err: unknown, prefix: string): ToolResult {
  return failure(`${prefix}: ${errorMessage(err)}`);
}

export function parseToolArguments(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, error: 'The arguments were not valid JSON.' };
  }
}

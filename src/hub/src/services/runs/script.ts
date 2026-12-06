import { z } from 'zod';
import { reply, type OutputItem, type SafetyCheck, type ScriptStep, type ScriptedResponseInit, type WireComputerAction } from '@botdesk/agent';
import { sleep } from '../../util/async';

/**
 * JSON format of `POST /api/dev/model-script` (dev mode, scripted model only):
 *
 * ```json
 * {
 *   "reset": true,
 *   "queues": {
 *     "planner": [ <step>, ... ],
 *     "cua":     [ <step>, ... ],
 *     "review":  [ <step>, ... ],
 *     "summarize": [ ... ],
 *     "default": [ ... ]
 *   }
 * }
 * ```
 *
 * A queue label is the part of the runtime making the call (`planner`, `cua`, `review`, `summarize`, `skill`, ...) or
 * `default`, which serves any label whose own queue is empty. Steps are consumed in order, one per model call.
 * Each step has exactly ONE of these keys (plus the optional `delayMs`):
 *
 * | key | meaning |
 * |---|---|
 * | `text` | a final assistant message: `{ "text": "All done." }` |
 * | `call` | one function call: `{ "call": { "name": "web_fetch", "args": { "url": "..." }, "callId": "call_1" } }` |
 * | `calls` | several function calls in one response: `{ "calls": [ { "name": "...", "args": {} }, ... ] }` |
 * | `computer` | a computer-use batch: `{ "computer": { "actions": [ { "type": "click", "x": 10, "y": 20 } ], "safetyChecks": [ { "id": "sc_1", "code": "malicious_instructions", "message": "..." } ], "text": "optional" } }` |
 * | `json` | a JSON document as text (Auto Review verdicts, summaries): `{ "json": { "decision": "ask", "warnings": [], "matchedRuleIds": [], "reason": "..." } }` |
 * | `output` | raw Responses API output items: `{ "output": [ { "type": "message", ... } ], "status": "incomplete" }` |
 * | `incomplete` | an incomplete response: `{ "incomplete": "max_output_tokens" }` |
 * | `error` | make the call fail: `{ "error": "boom" }` |
 * | `delayMs` | wait this long (0-60000) before answering (for Stop / redirect tests): `{ "delayMs": 500, "text": "slow" }` |
 *
 * `actions` use the wire format of the Foundry `computer` tool (`click`, `double_click`, `drag`, `keypress`, `move`,
 * `screenshot`, `scroll` with `scroll_x`/`scroll_y`, `type`, `wait`). Without `reset`, steps are appended to what is queued.
 */
const CallSchema = z.object({
  name: z.string().min(1).max(100),
  args: z.unknown().optional(),
  callId: z.string().min(1).max(100).optional(),
});

const SafetyCheckSchema = z.object({
  id: z.string().min(1),
  code: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
});

const StepSchema = z
  .object({
    delayMs: z.number().int().min(0).max(60_000).optional(),
    text: z.string().optional(),
    call: CallSchema.optional(),
    calls: z.array(CallSchema).min(1).max(20).optional(),
    computer: z
      .object({
        actions: z.array(z.looseObject({ type: z.string() })).max(50),
        safetyChecks: z.array(SafetyCheckSchema).nullable().optional(),
        text: z.string().optional(),
        callId: z.string().min(1).max(100).optional(),
      })
      .optional(),
    json: z.unknown().optional(),
    output: z.array(z.looseObject({ type: z.string() })).optional(),
    status: z.enum(['completed', 'incomplete', 'failed']).optional(),
    incomplete: z.union([z.boolean(), z.string()]).optional(),
    error: z.string().optional(),
  })
  .strict();

export const ModelScriptSchema = z.object({
  reset: z.boolean().optional(),
  queues: z.record(z.string().min(1).max(40), z.array(StepSchema).max(500)),
});

export type ModelScript = z.infer<typeof ModelScriptSchema>;
export type ScriptJsonStep = z.infer<typeof StepSchema>;

const KINDS = ['text', 'call', 'calls', 'computer', 'json', 'output', 'incomplete', 'error'] as const;
export const MAX_SCRIPT_STEPS = 1000;

/** Turns one JSON step into the `ScriptStep` the `ScriptedModel` queue takes. Throws a plain Error for malformed steps. */
export function toScriptStep(step: ScriptJsonStep): ScriptStep {
  const present = KINDS.filter((kind) => Object.hasOwn(step, kind));
  if (present.length !== 1) {
    throw new Error(`A step needs exactly one of ${KINDS.join(', ')} (got ${present.length === 0 ? 'none' : present.join(' + ')})`);
  }
  let init: ScriptedResponseInit | Error;
  if (step.text !== undefined) init = reply.text(step.text);
  else if (step.call) init = reply.call(step.call.name, step.call.args ?? {}, step.call.callId);
  else if (step.calls) init = reply.calls(...step.calls.map((c) => ({ name: c.name, args: c.args ?? {}, callId: c.callId })));
  else if (step.computer) {
    const { actions, safetyChecks, text, callId } = step.computer;
    init = reply.computer(actions as unknown as WireComputerAction[], {
      ...(callId ? { callId } : {}),
      ...(text ? { text } : {}),
      ...(safetyChecks !== undefined ? { safetyChecks: safetyChecks as SafetyCheck[] | null } : {}),
    });
  } else if (Object.hasOwn(step, 'json')) init = reply.json(step.json);
  else if (step.output) init = { output: step.output as unknown as OutputItem[], ...(step.status ? { status: step.status } : {}) };
  else if (step.incomplete !== undefined) init = reply.incomplete(typeof step.incomplete === 'string' ? step.incomplete : undefined);
  else init = new Error(step.error ?? 'Scripted failure');

  const delayMs = step.delayMs ?? 0;
  if (delayMs <= 0) return init;
  return async () => {
    await sleep(delayMs);
    return init;
  };
}

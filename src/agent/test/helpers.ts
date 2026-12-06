import type { ApprovalRequest, ModelRequest, RunResult, ScriptStep } from '../src/index';
import { reply } from '../src/index';

export const reviewVerdict = (
  decision: 'allow' | 'ask' | 'deny',
  extra: { warnings?: string[]; matchedRuleIds?: string[]; reason?: string } = {},
): ScriptStep =>
  reply.json({
    decision,
    warnings: extra.warnings ?? [],
    matchedRuleIds: extra.matchedRuleIds ?? [],
    reason: extra.reason ?? 'ok',
  });

/** Function-call outputs (`call_id` -> output text) carried by a request. */
export function toolOutputs(request: ModelRequest): Record<string, string> {
  if (typeof request.input === 'string') return {};
  const out: Record<string, string> = {};
  for (const item of request.input) {
    if (item.type === 'function_call_output') out[item.call_id] = item.output;
  }
  return out;
}

export function firstToolOutput(request: ModelRequest | undefined): string {
  if (!request) return '';
  return Object.values(toolOutputs(request))[0] ?? '';
}

export function partTypes(result: RunResult): string[] {
  return result.parts.map((p) => p.type);
}

export function approvalSummaries(requests: { request: ApprovalRequest }[]): string[] {
  return requests.map((r) => r.request.action.summary);
}

/** A manual clock tests can advance. */
export class FakeClock {
  #now = Date.UTC(2026, 5, 1, 15, 30);
  now = (): number => this.#now;
  advance(ms: number): void {
    this.#now += ms;
  }
}

/** Poll until `condition()` holds (the runtime reaches a waiting point asynchronously). */
export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

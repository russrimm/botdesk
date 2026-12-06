import type { Frame } from '@botdesk/shared';
import type {
  ComputerCallOutputItem,
  FunctionCallOutputItem,
  InputItem,
  ModelRequest,
  SafetyCheck,
  ToolDef,
} from '../model/types';
import {
  computerCalls,
  functionCalls,
  isComputerCall,
  isFunctionCall,
  responseText,
} from '../model/types';
import type { ScreenLease } from '../ports';
import { deniedMessage } from '../runtime/gate';
import type { GateOutcome } from '../runtime/gate';
import { executeToolCall } from '../tools/execute';
import type { Tool, ToolRuntime } from '../tools/types';
import type { ComputerTaskStatus } from '../types';
import { errorMessage, isAbortError, throwIfAborted } from '../util/async';
import { Budget } from '../util/budget';
import { frameToDataUrl } from '../util/image';
import { oneLine } from '../util/text';
import { checkNavigationUrl } from '../util/urls';
import {
  batchSignature,
  describeAction,
  describeBatch,
  isPassiveAction,
  parseBatch,
} from './actions';
import { ActionClassifier } from './classify';
import { CUA_INSTRUCTIONS, firstUserText } from './prompt';

export interface ComputerUseTaskOptions {
  rt: ToolRuntime;
  lease: ScreenLease;
  /** The function tools the computer-use model may call next to the `computer` tool. */
  tools: Tool[];
  task: string;
  taskId: string;
  startUrl?: string;
  /** Which kind of screen the lease is (default `browser`); a desktop task is told it controls the whole desktop. */
  screenKind?: 'browser' | 'desktop';
  /** Lower step budget than the configured one. */
  maxSteps?: number;
  /** Called with the thumbnail URLs saved so far (in order) whenever one is added. */
  onFrames?: (frames: string[]) => void;
}

export interface ComputerUseResult {
  status: ComputerTaskStatus;
  /** Model-written report for `done` / `blocked`; runtime-written for the other statuses. */
  summary: string;
  /** True when `summary` was written by the model from what it saw on screen (outside content). */
  fromScreen: boolean;
  steps: number;
  actions: number;
  frames: string[];
  finalUrl?: string;
  finalTitle?: string;
  error?: string;
}

function parseFinal(text: string): { status: 'done' | 'blocked'; summary: string } {
  const m = /^\s*(DONE|BLOCKED)\s*:\s*/i.exec(text);
  if (m) {
    const body = text.slice(m[0].length).trim();
    return m[1]?.toUpperCase() === 'BLOCKED'
      ? { status: 'blocked', summary: body || 'The task could not be completed.' }
      : { status: 'done', summary: body || 'The task is complete.' };
  }
  return { status: 'done', summary: text.trim() || 'The task finished without a report.' };
}

type BatchResult =
  | {
      kind: 'ok';
      executed: number;
      failure?: { what: string; error: string };
      url?: string;
      title?: string;
    }
  | { kind: 'denied'; outcome: Extract<GateOutcome, { allowed: false }>; summary: string };

/**
 * The computer-use loop: a separate model conversation seeded with the task and a first screenshot, using the GA
 * `computer` tool plus a few function tools. Per turn it executes the whole batched `actions` array in order (reviewing
 * consequential actions first), takes ONE screenshot, and answers with it, chaining with `previous_response_id`.
 *
 *  - `pending_safety_checks` always go to the human before anything runs, and are echoed in
 *    `acknowledged_safety_checks` only after approval.
 *  - A denied action stops the task as `blocked`; nothing is retried.
 *  - Ends on a final text (`DONE:` / `BLOCKED:`), a step or time budget, an abort, or an unrecoverable error.
 */
export class ComputerUseTask {
  readonly #o: ComputerUseTaskOptions;
  readonly #frames: string[] = [];
  #lastFrame: Frame | undefined;
  #lastSavedFrame: Frame | undefined;
  #actionsRun = 0;
  #consecutiveFailures = 0;
  #repeats = 0;
  #lastSignature = '';
  #lastUrl: string | undefined;

  constructor(options: ComputerUseTaskOptions) {
    this.#o = options;
  }

  async run(): Promise<ComputerUseResult> {
    const { rt, lease, taskId } = this.#o;
    const cfg = rt.config.cua;
    const signal = rt.ctx.signal;
    const budget = new Budget(
      rt.config.clock,
      Math.min(this.#o.maxSteps ?? cfg.maxSteps, cfg.maxSteps),
      cfg.maxDurationMs,
      rt.meter,
    );
    const toolMap = new Map(this.#o.tools.map((t) => [t.name, t]));
    const toolDefs: ToolDef[] = [
      { type: 'computer' },
      ...this.#o.tools.map((t) => ({
        type: 'function' as const,
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: false,
      })),
    ];
    const classifier = new ActionClassifier(lease.computer, lease.screenId);
    const policy = await rt
      .settings()
      .then((s) => s.networkPolicy)
      .catch(() => undefined);
    const detail = cfg.imageDetail ? { detail: cfg.imageDetail } : {};

    const finish = async (
      status: ComputerTaskStatus,
      summary: string,
      extra: { fromScreen?: boolean; error?: string } = {},
    ): Promise<ComputerUseResult> => {
      await this.#saveFinalFrame().catch(() => undefined);
      const info = await lease.computer.pageInfo(lease.screenId).catch(() => undefined);
      rt.emit({
        type: 'computer.finished',
        taskId,
        status,
        summary: oneLine(summary, 200),
        steps: budget.steps,
      });
      return {
        status,
        summary,
        fromScreen: extra.fromScreen ?? false,
        steps: budget.steps,
        actions: this.#actionsRun,
        frames: [...this.#frames],
        ...(info ? { finalUrl: info.url, finalTitle: info.title } : {}),
        ...(extra.error ? { error: extra.error } : {}),
      };
    };

    rt.emit({
      type: 'computer.started',
      taskId,
      screenId: lease.screenId,
      task: oneLine(this.#o.task, 200),
    });

    try {
      let frame = await this.#capture(0);
      let request: ModelRequest = {
        ...(rt.config.models.cua ? { model: rt.config.models.cua } : {}),
        instructions: CUA_INSTRUCTIONS,
        input: [
          {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: firstUserText(this.#o.task, this.#o.startUrl, this.#o.screenKind),
              },
              { type: 'input_image', image_url: frameToDataUrl(frame), ...detail },
            ],
          },
        ],
        tools: toolDefs,
        max_output_tokens: cfg.maxOutputTokens,
        ...(cfg.truncation ? { truncation: cfg.truncation } : {}),
        ...(cfg.reasoningEffort ? { reasoning: { effort: cfg.reasoningEffort } } : {}),
      };

      for (;;) {
        throwIfAborted(signal);
        const state = budget.check();
        if (state !== 'ok') {
          return finish(
            'budget',
            state === 'steps'
              ? `Stopped after ${budget.steps} steps without finishing the task.`
              : 'Stopped because the time limit for this task was reached.',
          );
        }

        const response = await rt.model.create(request, { signal, label: 'cua' });
        budget.step();
        rt.state.addUsage(response.usage);

        if (response.status === 'failed') {
          return finish('error', 'The model could not continue the task.', {
            error: response.error?.message ?? 'model failure',
          });
        }
        const text = responseText(response);
        const cCalls = computerCalls(response);
        const fCalls = functionCalls(response);
        if (cCalls.length > 1) {
          // (unvalidated) The API allows one screenshot per request, so several computer calls in one response cannot be
          // answered; the live model never produced this, and it is treated as an error rather than guessed at.
          return finish(
            'error',
            'The model asked for several computer actions at once, which is not supported.',
            {
              error: 'multiple computer_call items in one response',
            },
          );
        }
        if (cCalls.length === 0 && fCalls.length === 0) {
          if (!text) {
            return finish('error', 'The model ended the task without a report.', {
              error: response.status === 'incomplete' ? 'response incomplete' : 'empty response',
            });
          }
          const final = parseFinal(text);
          return finish(final.status, final.summary, { fromScreen: true });
        }
        if (text)
          rt.emit({
            type: 'computer.progress',
            taskId,
            step: budget.steps,
            summary: oneLine(text, 200),
          });

        const outputs: InputItem[] = [];
        const notes: string[] = [];
        let wantFrame = false;
        let computerOutput: { call_id: string; acknowledged: SafetyCheck[] } | undefined;
        let progress = '';

        for (const item of response.output) {
          if (isComputerCall(item)) {
            const r = await this.#computerCall(item, classifier, notes, policy, finish);
            if (r.stop) return r.stop;
            computerOutput = { call_id: item.call_id, acknowledged: r.acknowledged };
            progress = r.summary;
            wantFrame = true;
          } else if (isFunctionCall(item)) {
            const exec = await executeToolCall(item, toolMap, rt, { inTranscript: false });
            outputs.push({
              type: 'function_call_output',
              call_id: item.call_id,
              output: exec.output,
            } satisfies FunctionCallOutputItem);
            if (exec.changesScreen) wantFrame = true;
            if (exec.blocked) return finish('blocked', exec.output);
            progress ||= `used ${item.name}`;
          }
        }

        let thumbnailUrl: string | undefined;
        if (wantFrame) {
          ({ frame, thumbnailUrl } = await this.#captureWithThumb(budget.steps));
        }
        const image = wantFrame ? { image_url: frameToDataUrl(frame), ...detail } : undefined;
        const next: InputItem[] = [...outputs];
        if (computerOutput && image) {
          next.push({
            type: 'computer_call_output',
            call_id: computerOutput.call_id,
            acknowledged_safety_checks: computerOutput.acknowledged,
            output: { type: 'computer_screenshot', ...image },
          } satisfies ComputerCallOutputItem);
        }
        if (notes.length > 0) next.push({ role: 'user', content: notes.join('\n') });
        if (!computerOutput && image) {
          next.push({
            role: 'user',
            content: [
              { type: 'input_text', text: 'Current screen after the tool results:' },
              { type: 'input_image', ...image },
            ],
          });
        }
        rt.emit({
          type: 'computer.progress',
          taskId,
          step: budget.steps,
          summary: oneLine(progress || 'working', 200),
          ...(thumbnailUrl ? { thumbnailUrl } : {}),
        });

        request = { ...request, input: next, previous_response_id: response.id };
      }
    } catch (err) {
      if (isAbortError(err)) return finish('stopped', 'Stopped by the user.');
      return finish('error', `The computer task failed: ${errorMessage(err)}`, {
        error: errorMessage(err),
      });
    }
  }

  async #computerCall(
    call: Parameters<typeof parseBatch>[0],
    classifier: ActionClassifier,
    notes: string[],
    policy: Parameters<typeof checkNavigationUrl>[1],
    finish: (
      status: ComputerTaskStatus,
      summary: string,
      extra?: { fromScreen?: boolean; error?: string },
    ) => Promise<ComputerUseResult>,
  ): Promise<{ stop?: ComputerUseResult; acknowledged: SafetyCheck[]; summary: string }> {
    const { rt, lease } = this.#o;
    const cfg = rt.config.cua;
    const parsed = parseBatch(call);
    let actions = parsed.actions;
    if (parsed.errors.length > 0)
      notes.push(`Some actions were not understood and were skipped. ${parsed.errors.join(' ')}`);
    if (actions.length > cfg.maxActionsPerBatch) {
      notes.push(
        `Only the first ${cfg.maxActionsPerBatch} actions were executed; the rest were dropped. Re-plan from the screenshot.`,
      );
      actions = actions.slice(0, cfg.maxActionsPerBatch);
    }

    // Model-raised safety checks need the human BEFORE anything runs, and are echoed back only after approval.
    // (unvalidated) The live smoke run never raised a safety check; this path follows the Learn contract
    // (`pending_safety_checks` -> approval -> `acknowledged_safety_checks`) and is covered by offline tests only.
    const checks: SafetyCheck[] = (call.pending_safety_checks ?? []).map((c) => ({
      id: c.id,
      ...(c.code !== undefined ? { code: c.code } : {}),
      ...(c.message !== undefined ? { message: c.message } : {}),
    }));
    if (checks.length > 0) {
      const allowed = await rt.gate.confirmSafetyChecks({
        summary: `The model flagged a safety concern before it ${describeBatch(actions)}`,
        checks,
        screenId: lease.screenId,
        target: this.#lastUrl,
      });
      if (!allowed) {
        return {
          stop: await finish(
            'blocked',
            'The user did not approve the safety check raised for this step, so the task was stopped. It was NOT continued. Do not retry it; tell the user and wait for their next message.',
          ),
          acknowledged: [],
          summary: '',
        };
      }
    }

    const signature = batchSignature(actions);
    this.#repeats = signature === this.#lastSignature ? this.#repeats + 1 : 1;
    this.#lastSignature = signature;
    if (this.#repeats >= cfg.maxRepeatedBatches && actions.some((a) => !isPassiveAction(a))) {
      return {
        stop: await finish(
          'blocked',
          'The task seems stuck: the same actions were repeated several times without progress.',
        ),
        acknowledged: [],
        summary: '',
      };
    }

    const result = await this.#executeBatch(actions, classifier);
    if (result.kind === 'denied') {
      return {
        stop: await finish('blocked', deniedMessage(result.outcome, result.summary)),
        acknowledged: [],
        summary: '',
      };
    }
    this.#actionsRun += result.executed;
    if (result.url) this.#lastUrl = result.url;
    if (result.failure) {
      this.#consecutiveFailures += 1;
      notes.push(
        `Action "${result.failure.what}" failed: ${result.failure.error} Later actions in the batch were not executed.`,
      );
    } else {
      this.#consecutiveFailures = 0;
    }
    if (this.#consecutiveFailures >= cfg.maxConsecutiveFailures) {
      return {
        stop: await finish(
          'error',
          'The computer kept failing to carry out actions, so the task was stopped.',
          {
            error: result.failure?.error ?? 'repeated action failures',
          },
        ),
        acknowledged: [],
        summary: '',
      };
    }
    if (result.url) {
      const nav = checkNavigationUrl(result.url, policy);
      if (!nav.ok && (nav.code === 'private' || nav.code === 'metadata')) {
        return {
          stop: await finish(
            'blocked',
            `The browser ended up on a blocked address (${nav.reason}). The task was stopped and the page was not shown to the model.`,
          ),
          acknowledged: [],
          summary: '',
        };
      }
    }
    return { acknowledged: checks, summary: describeBatch(actions) };
  }

  /**
   * Run the batch in order. Plain actions are sent to `Computer.act` together; before an action that needs review
   * (or needs the live page to be described) everything before it is executed first, so the review sees real state.
   */
  async #executeBatch(
    actions: ReturnType<typeof parseBatch>['actions'],
    classifier: ActionClassifier,
  ): Promise<BatchResult> {
    const { rt, lease } = this.#o;
    const { computer, screenId } = lease;
    let pending: typeof actions = [];
    let executed = 0;
    let url: string | undefined;
    let title: string | undefined;
    let failure: { what: string; error: string } | undefined;

    const flush = async (): Promise<boolean> => {
      const batch = pending.filter((a) => a.type !== 'screenshot');
      pending = [];
      if (batch.length === 0) return true;
      throwIfAborted(rt.ctx.signal);
      const res = await computer.act(screenId, batch);
      url = res.url ?? url;
      title = res.title ?? title;
      if (res.ok) {
        executed += batch.length;
        return true;
      }
      const index = res.failedIndex ?? 0;
      executed += index;
      const failed = batch[index];
      failure = {
        what: failed ? describeAction(failed) : 'action',
        error: res.error ?? 'The action failed.',
      };
      return false;
    };

    for (const action of actions) {
      throwIfAborted(rt.ctx.signal);
      if (classifier.needsLivePage(action) && pending.some((a) => !isPassiveAction(a))) {
        if (!(await flush())) break;
      }
      const gateInput = await classifier.assess(action);
      if (gateInput) {
        if (!(await flush())) break;
        const outcome = await rt.gate.check({ ...gateInput, screenId });
        if (!outcome.allowed) return { kind: 'denied', outcome, summary: gateInput.summary };
      }
      pending.push(action);
    }
    if (!failure) await flush();
    return {
      kind: 'ok',
      executed,
      ...(failure ? { failure } : {}),
      ...(url ? { url } : {}),
      ...(title ? { title } : {}),
    };
  }

  async #capture(step: number): Promise<Frame> {
    return (await this.#captureWithThumb(step)).frame;
  }

  async #captureWithThumb(step: number): Promise<{ frame: Frame; thumbnailUrl?: string }> {
    const { rt, lease } = this.#o;
    const cfg = rt.config.cua;
    throwIfAborted(rt.ctx.signal);
    const frame = await lease.computer.screenshot(lease.screenId, { format: cfg.screenshotFormat });
    this.#lastFrame = frame;
    const keep = step === 0 || (cfg.thumbnailEvery > 0 && step % cfg.thumbnailEvery === 0);
    if (!keep || this.#frames.length >= cfg.maxThumbnails) return { frame };
    const thumbnailUrl = await this.#saveThumbnail(frame);
    return { frame, ...(thumbnailUrl ? { thumbnailUrl } : {}) };
  }

  async #saveThumbnail(frame: Frame): Promise<string | undefined> {
    const { rt, lease } = this.#o;
    try {
      const saved = await rt.ports.artifacts.saveImage(rt.ctx, {
        data: frame.data,
        mime: frame.mime,
        width: frame.width,
        height: frame.height,
        purpose: 'thumbnail',
        screenId: lease.screenId,
      });
      this.#lastSavedFrame = frame;
      this.#frames.push(saved.url);
      this.#o.onFrames?.([...this.#frames]);
      return saved.url;
    } catch (err) {
      if (isAbortError(err)) throw err;
      rt.ctx.logger.warn('saving a thumbnail failed', { error: errorMessage(err) });
      return undefined;
    }
  }

  /** The last frame the model saw is the task's outcome: keep it as the final thumbnail. */
  async #saveFinalFrame(): Promise<void> {
    const cfg = this.#o.rt.config.cua;
    if (
      !this.#lastFrame ||
      this.#lastFrame === this.#lastSavedFrame ||
      this.#frames.length >= cfg.maxThumbnails
    )
      return;
    await this.#saveThumbnail(this.#lastFrame);
  }
}

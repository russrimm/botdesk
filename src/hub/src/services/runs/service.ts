import {
  BotdeskError,
  newId,
  nowIso,
  type Bot,
  type Id,
  type MessageOrigin,
} from '@botdesk/shared';
import {
  BotRuntime,
  type BotProfile,
  type DeniedAction,
  type RunContext,
  type RunLogger,
  type RunResult,
  type RunStatus,
  type RuntimeEvent,
  type UsageTotals,
} from '@botdesk/agent';
import type { FastifyBaseLogger } from 'fastify';
import type { HubContext } from '../../context';
import { buildAgentPorts } from '../../ports';
import { deferred, errorText, withTimeout, type Deferred } from '../../util/async';
import { createMonotonicClock, truncate } from '../../util/docs';
import { safeAudit } from '../audit';
import type { BotsServiceImpl } from '../bots';
import type { ComputerManager } from '../computers/manager';
import type { ConversationsServiceImpl } from '../conversations';
import type { NotificationsServiceImpl } from '../notifications';
import { SERVICE_KEYS, type AuditService, type RunHandle, type RunOutcome, type RunRequest, type RunService } from '../types';
import { messagesToTurns } from './history';
import type { ModelProvider } from './model';
import { fastChatReply } from './fast-chat';

export const RUNS_COLLECTION = 'runs';
const RETENTION_SECONDS = 30 * 24 * 3600;
const REDIRECT_SETTLE_MS = 15_000;
const STOP_SETTLE_MS = 10_000;
const MAX_QUEUED_PER_BOT = 20;
const HISTORY_MESSAGES = 40;
/** Loop protection for bot-to-bot messages: the longest chain of runs started by bots. */
export const MAX_BOT_CHAIN_DEPTH = 4;

export interface RunRecord {
  id: Id;
  userId: Id;
  botId: Id;
  conversationId: Id;
  origin: MessageOrigin;
  background: boolean;
  routineId?: Id;
  depth: number;
  status: 'running' | RunStatus | 'cancelled';
  outcome?: RunOutcome['status'];
  startedAt: string;
  finishedAt?: string;
  steps?: number;
  toolCalls?: number;
  usage?: UsageTotals;
  /** Actions the human or Auto Review refused. Kept so routines (and people) can see what was not done. */
  denied?: DeniedAction[];
  error?: string;
  messageId?: Id;
  createdAt: string;
}

interface PendingRun {
  id: Id;
  request: RunRequest;
  conversationId: Id;
  depth: number;
  controller: AbortController;
  done: Deferred<RunOutcome>;
  /** Screens this run reported a computer-use task on (cleared when the task finishes). */
  screenIds: Set<Id>;
  /** `true` once a newer message replaced it before it started. */
  superseded?: boolean;
}

interface BotQueue {
  active?: PendingRun;
  pending: PendingRun[];
}

export interface RunFinishedInfo {
  runId: Id;
  userId: Id;
  botId: Id;
  outcome: RunOutcome;
}

export interface RunDeps {
  bots: BotsServiceImpl;
  conversations: ConversationsServiceImpl;
  notifications: NotificationsServiceImpl;
  computers: ComputerManager;
  models: ModelProvider;
}

/** Strips anything that looks like a bearer token or JWT from text that is shown to the user. */
export function scrubErrorText(text: string, max = 300): string {
  return truncate(
    text
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim(),
    max,
  );
}

function runLogger(log: FastifyBaseLogger): RunLogger {
  return {
    debug: (message, fields) => log.debug(fields ?? {}, message),
    info: (message, fields) => log.info(fields ?? {}, message),
    warn: (message, fields) => log.warn(fields ?? {}, message),
    error: (message, fields) => log.error(fields ?? {}, message),
  };
}

function toOutcome(result: RunResult): RunOutcome {
  switch (result.status) {
    case 'completed':
      return {
        status: result.denied.some((d) => d.by === 'expired') ? 'needs_approval' : 'succeeded',
        summary: truncate(result.text, 500),
      };
    case 'needs_input':
      return { status: 'succeeded', summary: truncate(result.text, 500) };
    case 'stopped':
      return { status: 'cancelled', summary: 'Stopped.' };
    case 'budget_exhausted':
      return { status: 'failed', summary: truncate(result.text, 500), error: 'The run used up its step or time budget.' };
    default:
      return { status: 'failed', error: scrubErrorText(result.error ?? 'The run failed.') };
  }
}

/**
 * Starts and supervises bot runs: the only entry point to `BotRuntime`.
 *
 * One run per bot at a time. A new user message while the bot is working REDIRECTS: the current run is aborted, and the
 * new one starts once it has settled. Background work (routines, email, webhooks, other bots) QUEUES behind a running run
 * instead of aborting it. "Stop now" aborts the current run; the runtime then releases the screen lease and every pending
 * approval, take-over and secure form of the run is closed.
 */
export class RunServiceImpl implements RunService {
  readonly #queues = new Map<Id, BotQueue>();
  readonly #depths = new Map<Id, number>();
  readonly #finished = new Set<(info: RunFinishedInfo) => void | Promise<void>>();
  readonly #clock = createMonotonicClock();

  constructor(
    private readonly hub: HubContext,
    private readonly deps: RunDeps,
  ) {}

  /** Runs after every run (any outcome): expire its approvals, drop its secure-form values. */
  onRunFinished(listener: (info: RunFinishedInfo) => void | Promise<void>): () => void {
    this.#finished.add(listener);
    return () => this.#finished.delete(listener);
  }

  /** Bot-to-bot hops behind a run (0 for runs started by a human, a routine, a webhook or mail). */
  depthOf(runId: Id): number {
    return this.#depths.get(runId) ?? 0;
  }

  isRunning(botId: Id): boolean {
    return this.#queues.get(botId)?.active !== undefined;
  }

  async start(request: RunRequest): Promise<RunHandle> {
    await this.deps.bots.require(request.userId, request.botId);
    const conversationId = request.conversationId
      ? (await this.deps.conversations.requireConversation(request.userId, request.conversationId)).id
      : await this.deps.conversations.botConversationId(request.userId, request.botId);
    const run: PendingRun = {
      id: newId('run'),
      request,
      conversationId,
      depth: Math.max(0, request.depth ?? 0),
      controller: new AbortController(),
      done: deferred<RunOutcome>(),
      screenIds: new Set(),
    };
    const queue = this.#queue(request.botId);
    const onBusy = request.onBusy ?? (request.origin === 'user' ? 'redirect' : 'queue');
    if (onBusy === 'redirect') {
      // A newer human message replaces older ones that are still waiting, and interrupts the running one.
      for (const waiting of queue.pending.filter((p) => p.request.onBusy === 'redirect' || p.request.origin === 'user')) {
        this.#drop(queue, waiting);
      }
      queue.pending.unshift(run);
      if (queue.active) this.#interrupt(queue, queue.active);
    } else {
      if (queue.pending.length >= MAX_QUEUED_PER_BOT) {
        throw new BotdeskError('rate_limited', 'This bot has too much queued work. Try again in a moment.', 429);
      }
      queue.pending.push(run);
    }
    this.#pump(request.botId, queue);
    return { runId: run.id, conversationId, done: run.done.promise };
  }

  /** "Stop now": aborts the bot's current run and drops waiting messages. Resolves once the run has settled (or after 10 s). */
  async stop(userId: Id, botId: Id): Promise<void> {
    const queue = this.#queues.get(botId);
    if (!queue) return;
    for (const waiting of queue.pending.filter((p) => p.request.userId === userId && p.request.origin === 'user')) {
      this.#drop(queue, waiting);
    }
    const active = queue.active;
    if (!active || active.request.userId !== userId) return;
    active.controller.abort();
    await withTimeout(active.done.promise, STOP_SETTLE_MS, undefined);
  }

  /** Resolves when the bot (or every bot) has no running or waiting runs. For tests and graceful shutdown. */
  async whenIdle(botId?: Id, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const queues = botId ? [this.#queues.get(botId)] : [...this.#queues.values()];
      const busy = queues.flatMap((q) => (q ? [q.active, ...q.pending] : [])).filter((r): r is PendingRun => r !== undefined);
      if (busy.length === 0) return;
      if (Date.now() > deadline) throw new Error('Timed out waiting for runs to finish');
      await Promise.race([...busy.map((r) => r.done.promise), new Promise((resolve) => setTimeout(resolve, 50))]);
    }
  }

  /** Aborts everything (shutdown). */
  async close(): Promise<void> {
    for (const queue of this.#queues.values()) {
      for (const waiting of [...queue.pending]) this.#drop(queue, waiting);
      queue.active?.controller.abort();
    }
    await withTimeout(this.whenIdle(undefined, STOP_SETTLE_MS).catch(() => undefined), STOP_SETTLE_MS, undefined);
  }

  /** Newest first. */
  async list(userId: Id, options: { botId?: Id; routineId?: Id; limit?: number } = {}): Promise<RunRecord[]> {
    return this.hub.store.list<RunRecord>(RUNS_COLLECTION, {
      userId,
      where: { ...(options.botId ? { botId: options.botId } : {}), ...(options.routineId ? { routineId: options.routineId } : {}) },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: options.limit ?? 50,
    });
  }

  // -- scheduling ----------------------------------------------------------------------------------------------------

  #queue(botId: Id): BotQueue {
    let queue = this.#queues.get(botId);
    if (!queue) {
      queue = { pending: [] };
      this.#queues.set(botId, queue);
    }
    return queue;
  }

  #pump(botId: Id, queue: BotQueue): void {
    if (queue.active) return;
    const next = queue.pending.shift();
    if (!next) {
      if (this.#queues.get(botId) === queue) this.#queues.delete(botId);
      return;
    }
    queue.active = next;
    void this.#execute(next).finally(() => {
      if (queue.active === next) queue.active = undefined;
      this.#pump(botId, queue);
    });
  }

  #drop(queue: BotQueue, run: PendingRun): void {
    const index = queue.pending.indexOf(run);
    if (index < 0) return;
    queue.pending.splice(index, 1);
    run.superseded = true;
    run.done.resolve({ status: 'cancelled', summary: 'Replaced by a newer message.' });
  }

  /** Aborts the active run so the redirected one can start; a run that never settles is abandoned after 15 s. */
  #interrupt(queue: BotQueue, active: PendingRun): void {
    active.controller.abort();
    const botId = active.request.botId;
    const timer = setTimeout(() => {
      if (queue.active !== active) return;
      this.hub.log.warn({ runId: active.id, botId }, 'a run did not settle after being aborted; abandoning it');
      queue.active = undefined;
      this.#pump(botId, queue);
    }, REDIRECT_SETTLE_MS);
    timer.unref?.();
    void active.done.promise.then(() => clearTimeout(timer));
  }

  // -- one run -------------------------------------------------------------------------------------------------------

  async #execute(run: PendingRun): Promise<void> {
    const { request } = run;
    const log = this.hub.log.child({ runId: run.id, botId: request.botId, userId: request.userId });
    this.#depths.set(run.id, run.depth);
    const record: RunRecord = {
      id: run.id,
      userId: request.userId,
      botId: request.botId,
      conversationId: run.conversationId,
      origin: request.origin,
      background: request.background,
      ...(request.routineId ? { routineId: request.routineId } : {}),
      depth: run.depth,
      status: 'running',
      startedAt: nowIso(),
      createdAt: this.#clock(),
    };
    let outcome: RunOutcome = { status: 'failed', error: 'The run did not complete.' };
    let result: RunResult | undefined;
    let bot: Bot | undefined;
    try {
      bot = await this.deps.bots.get(request.userId, request.botId);
      if (!bot) {
        outcome = { status: 'cancelled', summary: 'The bot no longer exists.' };
        return;
      }
      await this.#save(record);
      if (run.controller.signal.aborted) {
        outcome = { status: 'cancelled', summary: 'Stopped before it started.' };
        return;
      }
      if (request.chatMode === 'fast') {
        await this.deps.bots.setRunStatus(request.userId, bot.id, 'thinking');
        const started = Date.now();
        const reply = await fastChatReply(this.deps.models.fastClient(), {
          name: bot.name,
          input: request.input,
          history: await this.#history(run, bot),
          signal: run.controller.signal,
        });
        run.controller.signal.throwIfAborted();
        const parts = [{ type: 'text' as const, text: reply.text }];
        const message = await this.deps.conversations.appendMessage({
          userId: request.userId, conversationId: run.conversationId,
          authorKind: 'bot', authorId: bot.id, origin: 'user', parts,
          ...(request.triggerMessageId ? { replyToId: request.triggerMessageId } : {}),
        });
        result = {
          status: 'completed', text: reply.text, parts, messageId: message.id,
          steps: 1, toolCalls: 0, denied: [], durationMs: Date.now() - started,
          usage: { modelCalls: 1, inputTokens: reply.response.usage?.input_tokens ?? 0, outputTokens: reply.response.usage?.output_tokens ?? 0 },
        };
        outcome = toOutcome(result);
        return;
      }
      const runtime = new BotRuntime({
        model: this.deps.models.client(),
        ports: buildAgentPorts(this.hub, request.userId),
        config: { memory: { worklog: this.hub.config.worklog } },
      });
      const ctx: RunContext = {
        runId: run.id,
        userId: request.userId,
        botId: request.botId,
        conversationId: run.conversationId,
        trigger: request.origin,
        background: request.background,
        signal: run.controller.signal,
        logger: runLogger(log),
      };
      const instruction = request.input.trim();
      const trigger = this.#trigger(request);
      result = await runtime.run({
        ctx,
        bot: this.#profile(bot, request),
        ...(instruction ? { instruction } : {}),
        ...(trigger ? { trigger } : {}),
        ...(request.attachments?.length ? { attachments: request.attachments } : {}),
        history: await this.#history(run, bot),
        onEvent: (event) => this.#onEvent(run, event),
      });
      outcome = toOutcome(result);
    } catch (error) {
      if (run.controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        outcome = { status: 'cancelled', summary: 'Stopped.' };
      } else {
        const message = scrubErrorText(errorText(error));
        log.error({ err: message }, 'run failed before the runtime could finish');
        outcome = { status: 'failed', error: message };
      }
    } finally {
      await this.#finish(run, record, bot, result, outcome);
      run.done.resolve(outcome);
    }
  }

  #profile(bot: Bot, request: RunRequest): BotProfile {
    return {
      id: bot.id,
      name: bot.name,
      ...(bot.label ? { label: bot.label } : {}),
      ...(bot.job ? { job: bot.job } : {}),
      draftsFirst: bot.draftsFirst,
      enabledSkillIds: [...new Set([...bot.enabledSkillIds, ...(request.skillIds ?? [])])],
    };
  }

  /** Outside content (email, webhook body, another bot's message) reaches the bot only as untrusted trigger text. */
  #trigger(request: RunRequest): { source: string; text: string } | undefined {
    const items = request.untrustedContext ?? [];
    if (items.length === 0) return undefined;
    if (items.length === 1) return items[0];
    return {
      source: items.map((i) => i.source).join(', '),
      text: items.map((i) => `[${i.source}]\n${i.text}`).join('\n\n'),
    };
  }

  /** Conversation-driven runs (a person or another bot wrote to the bot) get the chat so far; unattended ones start fresh. */
  async #history(run: PendingRun, bot: Bot) {
    const { request } = run;
    if (request.origin !== 'user' && request.origin !== 'bot') return [];
    const messages = await this.deps.conversations.recent(request.userId, run.conversationId, {
      ...(request.triggerMessageId ? { beforeMessageId: request.triggerMessageId } : {}),
      limit: HISTORY_MESSAGES,
    });
    const botNames = new Map((await this.deps.bots.list(request.userId)).map((b) => [b.id, b.name] as const));
    return messagesToTurns(messages, { botId: bot.id, userId: request.userId, botNames });
  }

  #onEvent(run: PendingRun, event: RuntimeEvent): void {
    const { userId, botId } = run.request;
    switch (event.type) {
      case 'status':
        void this.deps.bots.setRunStatus(userId, botId, event.status).catch(() => undefined);
        break;
      case 'computer.started':
        run.screenIds.add(event.screenId);
        this.deps.computers.setTask(userId, event.screenId, { runId: run.id, summary: event.task, startedAt: nowIso() });
        break;
      case 'computer.finished':
        for (const screenId of run.screenIds) this.deps.computers.setTask(userId, screenId, undefined);
        break;
      default:
        break;
    }
  }

  async #finish(run: PendingRun, record: RunRecord, bot: Bot | undefined, result: RunResult | undefined, outcome: RunOutcome): Promise<void> {
    const { request } = run;
    const safely = async (what: string, work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        this.hub.log.warn({ err: errorText(error), runId: run.id }, `run cleanup failed: ${what}`);
      }
    };
    await safely('bot status', () => this.deps.bots.setRunStatus(request.userId, request.botId, 'idle'));
    for (const screenId of run.screenIds) this.deps.computers.setTask(request.userId, screenId, undefined);
    const info: RunFinishedInfo = { runId: run.id, userId: request.userId, botId: request.botId, outcome };
    for (const listener of this.#finished) await safely('finish hook', () => Promise.resolve(listener(info)));
    this.#depths.delete(run.id);

    const finished: RunRecord = {
      ...record,
      status: result?.status ?? (outcome.status === 'cancelled' ? 'cancelled' : 'error'),
      outcome: outcome.status,
      finishedAt: nowIso(),
      ...(result
        ? {
            steps: result.steps,
            toolCalls: result.toolCalls,
            usage: result.usage,
            denied: result.denied,
            ...(result.messageId ? { messageId: result.messageId } : {}),
          }
        : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    await safely('run record', () => this.#save(finished));
    await safely('report', () => this.#report(run, bot, result, outcome));
    await safely('audit', () =>
      safeAudit(
        this.hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined,
        request.userId,
        'run.finished',
        {
          runId: run.id,
          origin: request.origin,
          background: request.background,
          status: finished.status,
          outcome: outcome.status,
          steps: result?.steps,
          toolCalls: result?.toolCalls,
          denied: result?.denied.length,
          depth: run.depth,
        },
        request.botId,
      ),
    );
  }

  /** A failed run posts a short notice into the conversation and notifies the user; some other endings notify too. */
  async #report(run: PendingRun, bot: Bot | undefined, result: RunResult | undefined, outcome: RunOutcome): Promise<void> {
    if (!bot) return;
    const { request } = run;
    const name = bot.name;
    if (outcome.status === 'failed') {
      const reason = outcome.error ?? 'Something went wrong.';
      await this.deps.conversations.appendMessage({
        userId: request.userId,
        conversationId: run.conversationId,
        authorKind: 'system',
        authorId: bot.id,
        parts: [{ type: 'text', text: `${name} could not finish: ${reason}` }],
        origin: 'system',
      });
      await this.deps.notifications.notify({
        userId: request.userId,
        botId: bot.id,
        kind: 'error',
        title: `${name} ran into a problem`,
        body: reason,
      });
    } else if (result?.status === 'needs_input') {
      await this.deps.notifications.notify({
        userId: request.userId,
        botId: bot.id,
        kind: 'done',
        title: `${name} has a question`,
        body: truncate(result.text, 300),
      });
    } else if (outcome.status === 'succeeded' && request.background) {
      await this.deps.notifications.notify({
        userId: request.userId,
        botId: bot.id,
        kind: 'done',
        title: `${name} finished`,
        body: truncate(outcome.summary ?? 'The task is done.', 300),
      });
    }
  }

  #save(record: RunRecord): Promise<unknown> {
    return this.hub.store.put(RUNS_COLLECTION, record, { ttlSeconds: RETENTION_SECONDS });
  }
}

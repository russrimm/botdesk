import { BotdeskError, LIMITS, newId, nowIso, type Id, type ScreenState, type Takeover } from '@botdesk/shared';
import type { RunContext, TakeoverOutcome, TakeoverPort, TakeoverSpec, TakeoverTicket } from '@botdesk/agent';
import type { HubContext } from '../context';
import { AbortedError, KeyedQueue, deferred, type Deferred } from '../util/async';
import { getOwned, truncate } from '../util/docs';
import { safeAudit } from './audit';
import type { BotsServiceImpl } from './bots';
import type { ComputerManager } from './computers/manager';
import type { NotificationsServiceImpl } from './notifications';
import { SERVICE_KEYS, type AuditService, type TakeoverService } from './types';

export const TAKEOVERS_COLLECTION = 'takeovers';
const LIST_LIMIT = 200;
const STATUSES: readonly Takeover['status'][] = ['requested', 'active', 'done', 'cancelled', 'expired'];

interface Runtime {
  runId: Id;
  outcome: Deferred<TakeoverOutcome>;
  timer?: ReturnType<typeof setTimeout>;
  detach?: () => void;
}

export function isTakeoverStatus(value: string): value is Takeover['status'] {
  return (STATUSES as readonly string[]).includes(value);
}

/**
 * Human take-over of a screen. A bot asks (`requested`), the human accepts (`active`: the screen controller becomes
 * `human` and the agent pauses), clicks "I'm done" (`done`: control goes back, the bot continues with the note), or
 * cancels. Background requests expire after `LIMITS.autoReview.backgroundApprovalTtlMs`. The human can also take control
 * proactively, with no request.
 */
export class TakeoversServiceImpl implements TakeoverPort, TakeoverService {
  readonly #runtime = new Map<Id, Runtime>();
  readonly #writes = new KeyedQueue();

  constructor(
    private readonly hub: HubContext,
    private readonly deps: { computers: ComputerManager; bots: BotsServiceImpl; notifications: NotificationsServiceImpl },
  ) {}

  // -- REST ------------------------------------------------------------------------------------------------------

  /** Newest first. */
  list(userId: Id, status?: Takeover['status']): Promise<Takeover[]> {
    return this.hub.store.list<Takeover>(TAKEOVERS_COLLECTION, {
      userId,
      ...(status ? { where: { status } } : {}),
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: LIST_LIMIT,
    });
  }

  get(userId: Id, takeoverId: Id): Promise<Takeover> {
    return getOwned<Takeover>(this.hub.store, TAKEOVERS_COLLECTION, userId, takeoverId, 'Take-over');
  }

  /** The human accepts the request and gets control of the screen; the agent pauses on it. */
  accept(userId: Id, takeoverId: Id): Promise<Takeover> {
    return this.#writes.run(takeoverId, async () => {
      const takeover = await this.get(userId, takeoverId);
      if (takeover.status !== 'requested') throw new BotdeskError('conflict', `This take-over is already ${takeover.status}.`, 409);
      if (!(await this.deps.computers.getScreen(userId, takeover.screenId))) {
        await this.#close(takeover, 'cancelled', 'cancelled');
        throw new BotdeskError('conflict', 'The screen is no longer available.', 409);
      }
      await this.deps.computers.setController(userId, takeover.screenId, 'human');
      const next: Takeover = { ...takeover, status: 'active', acceptedAt: nowIso() };
      await this.hub.store.put(TAKEOVERS_COLLECTION, next);
      const rt = this.#runtime.get(takeoverId);
      if (rt?.timer) clearTimeout(rt.timer);
      this.hub.bus.publish(userId, { type: 'takeover.updated', takeover: next });
      void this.#audit(userId, 'takeover.accepted', { takeoverId, screenId: takeover.screenId, kind: takeover.kind }, takeover.botId);
      return next;
    });
  }

  /** "I'm done": control goes back to the agent (or idle) and the bot's run continues with the note. */
  done(userId: Id, takeoverId: Id, note?: string): Promise<Takeover> {
    return this.#writes.run(takeoverId, async () => {
      const takeover = await this.get(userId, takeoverId);
      if (takeover.status !== 'active') throw new BotdeskError('conflict', `This take-over is ${takeover.status}, not active.`, 409);
      return this.#finishActive(takeover, note);
    });
  }

  cancel(userId: Id, takeoverId: Id): Promise<Takeover> {
    return this.#writes.run(takeoverId, async () => {
      const takeover = await this.get(userId, takeoverId);
      if (takeover.status !== 'requested' && takeover.status !== 'active') {
        throw new BotdeskError('conflict', `This take-over is already ${takeover.status}.`, 409);
      }
      if (takeover.status === 'active') await this.#handBack(takeover);
      return this.#close(takeover, 'cancelled', 'cancelled');
    });
  }

  // -- TakeoverService (proactive control) ------------------------------------------------------------------------

  /** Takes control of a screen. A pending take-over request for the screen is accepted by the same click. */
  async takeControl(userId: Id, screenId: Id): Promise<ScreenState> {
    if (!(await this.deps.computers.getScreen(userId, screenId))) throw new BotdeskError('not_found', 'Screen not found', 404);
    const pending = (await this.list(userId, 'requested')).find((t) => t.screenId === screenId);
    if (pending) await this.accept(userId, pending.id);
    return this.deps.computers.setController(userId, screenId, 'human');
  }

  /** Hands the screen back. An active take-over on it is completed (without a note). */
  async releaseControl(userId: Id, screenId: Id): Promise<ScreenState> {
    const screen = await this.deps.computers.getScreen(userId, screenId);
    if (!screen) throw new BotdeskError('not_found', 'Screen not found', 404);
    const active = (await this.list(userId, 'active')).find((t) => t.screenId === screenId);
    if (active) {
      await this.done(userId, active.id);
      return (await this.deps.computers.getScreen(userId, screenId)) ?? screen;
    }
    if (screen.controller !== 'human') return screen;
    return this.deps.computers.setController(userId, screenId, this.deps.computers.hasLease(userId, screenId) ? 'agent' : 'idle');
  }

  // -- TakeoverPort ------------------------------------------------------------------------------------------------

  async request(ctx: RunContext, spec: TakeoverSpec): Promise<TakeoverTicket> {
    if (ctx.signal.aborted) throw new AbortedError();
    if (!(await this.deps.computers.getScreen(ctx.userId, spec.screenId))) {
      throw new BotdeskError('not_found', 'That screen is not available.', 404);
    }
    const takeover: Takeover = {
      id: newId('tko'),
      userId: ctx.userId,
      botId: ctx.botId,
      conversationId: ctx.conversationId,
      screenId: spec.screenId,
      runId: ctx.runId,
      kind: spec.kind,
      reason: truncate(spec.reason, 300),
      status: 'requested',
      background: ctx.background,
      createdAt: nowIso(),
    };
    const outcome = deferred<TakeoverOutcome>();
    const rt: Runtime = { runId: ctx.runId, outcome };
    this.#runtime.set(takeover.id, rt);
    if (ctx.background) {
      // Nobody is watching: an unanswered background request must not hold the run (and the screen) forever.
      rt.timer = setTimeout(() => {
        void this.#writes.run(takeover.id, async () => {
          const current = await this.hub.store.get<Takeover>(TAKEOVERS_COLLECTION, takeover.id);
          if (current?.status === 'requested') await this.#close(current, 'expired', 'expired');
        });
      }, LIMITS.autoReview.backgroundApprovalTtlMs);
      rt.timer.unref?.();
    }
    const onAbort = (): void => {
      void this.#writes.run(takeover.id, async () => {
        const current = await this.hub.store.get<Takeover>(TAKEOVERS_COLLECTION, takeover.id);
        if (!current) return;
        if (current.status === 'active') await this.#handBack(current);
        if (current.status === 'requested' || current.status === 'active') await this.#close(current, 'cancelled', 'cancelled');
        else this.#forget(takeover.id);
      });
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    rt.detach = () => ctx.signal.removeEventListener('abort', onAbort);

    await this.hub.store.put(TAKEOVERS_COLLECTION, takeover);
    this.hub.bus.publish(ctx.userId, { type: 'takeover.updated', takeover });
    const bot = await this.deps.bots.get(ctx.userId, ctx.botId);
    void this.deps.notifications
      .notify({
        userId: ctx.userId,
        botId: ctx.botId,
        kind: 'needs_takeover',
        title: `${bot?.name ?? 'Your Bot'} needs you to take over`,
        body: takeover.reason,
      })
      .catch(() => undefined);
    void this.#audit(ctx.userId, 'takeover.requested', { takeoverId: takeover.id, screenId: spec.screenId, kind: spec.kind, background: ctx.background }, ctx.botId);
    return { takeoverId: takeover.id, outcome: outcome.promise };
  }

  // -- lifecycle ---------------------------------------------------------------------------------------------------

  /** After a restart nobody waits for old requests: close them. */
  async expireOrphans(): Promise<void> {
    for (const status of ['requested', 'active'] as const) {
      const open = await this.hub.store.list<Takeover>(TAKEOVERS_COLLECTION, { where: { status } });
      for (const takeover of open) {
        if (!this.#runtime.has(takeover.id)) await this.hub.store.put(TAKEOVERS_COLLECTION, { ...takeover, status: 'cancelled' });
      }
    }
  }

  close(): void {
    for (const id of [...this.#runtime.keys()]) this.#forget(id);
  }

  // -- internals ---------------------------------------------------------------------------------------------------

  async #finishActive(takeover: Takeover, note?: string): Promise<Takeover> {
    await this.#handBack(takeover);
    const cleaned = note?.trim() ? truncate(note.trim(), 1000) : undefined;
    const next: Takeover = { ...takeover, status: 'done', doneAt: nowIso(), ...(cleaned ? { note: cleaned } : {}) };
    await this.hub.store.put(TAKEOVERS_COLLECTION, next);
    this.#runtime.get(takeover.id)?.outcome.resolve({ status: 'done', ...(cleaned ? { note: cleaned } : {}) });
    this.#forget(takeover.id);
    this.hub.bus.publish(takeover.userId, { type: 'takeover.updated', takeover: next });
    void this.#audit(takeover.userId, 'takeover.done', { takeoverId: takeover.id, screenId: takeover.screenId, hasNote: Boolean(cleaned) }, takeover.botId);
    return next;
  }

  /** The human is finished (or gone): the agent gets the screen back if a run still holds it, else it goes idle. */
  async #handBack(takeover: Takeover): Promise<void> {
    const { computers } = this.deps;
    if (computers.controllerOf(takeover.userId, takeover.screenId) !== 'human') return;
    await computers.setController(takeover.userId, takeover.screenId, computers.hasLease(takeover.userId, takeover.screenId) ? 'agent' : 'idle');
  }

  async #close(takeover: Takeover, status: 'cancelled' | 'expired', outcome: 'cancelled' | 'expired'): Promise<Takeover> {
    const next: Takeover = { ...takeover, status };
    await this.hub.store.put(TAKEOVERS_COLLECTION, next);
    this.#runtime.get(takeover.id)?.outcome.resolve({ status: outcome });
    this.#forget(takeover.id);
    this.hub.bus.publish(takeover.userId, { type: 'takeover.updated', takeover: next });
    void this.#audit(takeover.userId, `takeover.${status}`, { takeoverId: takeover.id, screenId: takeover.screenId }, takeover.botId);
    return next;
  }

  #forget(takeoverId: Id): void {
    const rt = this.#runtime.get(takeoverId);
    if (!rt) return;
    if (rt.timer) clearTimeout(rt.timer);
    rt.detach?.();
    this.#runtime.delete(takeoverId);
  }

  #audit(userId: Id, kind: string, detail: Record<string, unknown>, botId?: Id): Promise<void> {
    return safeAudit(this.hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined, userId, kind, detail, botId);
  }
}

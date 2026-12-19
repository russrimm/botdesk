import {
  BotdeskError,
  LIMITS,
  inMs,
  newId,
  nowIso,
  type Approval,
  type ApprovalDecision,
  type ApprovalStatus,
  type Id,
} from '@botdesk/shared';
import type { ApprovalPort, ApprovalRequest, ApprovalResolution, ApprovalTicket, RunContext } from '@botdesk/agent';
import { redactUrl } from '@botdesk/agent';
import { hostnameOf } from '@botdesk/computer-core';
import type { HubContext } from '../context';
import { AbortedError, KeyedQueue } from '../util/async';
import { getOwned, truncate } from '../util/docs';
import { safeAudit, sanitizeAuditDetail } from './audit';
import type { BotsServiceImpl } from './bots';
import type { NotificationsServiceImpl } from './notifications';
import type { RulesServiceImpl } from './rules';
import { SERVICE_KEYS, type AuditService } from './types';

export const APPROVALS_COLLECTION = 'approvals';
const LIST_LIMIT = 200;

interface Waiter {
  runId: Id;
  resolve(resolution: ApprovalResolution): void;
  timer?: ReturnType<typeof setTimeout>;
  detach?: () => void;
}

/** The text of the Allow rule saved by "Always allow": what the bot asked to do, and where. */
function ruleTextFor(approval: Approval): string {
  const host = approval.action.target ? hostnameOf(approval.action.target) : null;
  const where = host && !approval.action.summary.includes(host) ? ` (on ${host})` : '';
  return truncate(`${approval.action.summary}${where}`, LIMITS.autoReview.maxRuleChars);
}

/**
 * Approval cards: the agent's `ApprovalPort.request` blocks a consequential action until the human decides. Decisions
 * are `allow_once`, `always_allow` (saves an Allow rule, replacing the oldest one at the cap) and `deny`. Cards raised by
 * background work expire after `LIMITS.autoReview.backgroundApprovalTtlMs`; a run that ends or is stopped expires its
 * pending cards.
 */
export class ApprovalsServiceImpl implements ApprovalPort {
  readonly #waiters = new Map<Id, Waiter>();
  readonly #writes = new KeyedQueue();

  constructor(
    private readonly hub: HubContext,
    private readonly deps: { rules: RulesServiceImpl; bots: BotsServiceImpl; notifications: NotificationsServiceImpl },
  ) {}

  // -- REST ------------------------------------------------------------------------------------------------------

  /** Newest first. */
  list(userId: Id, status?: ApprovalStatus): Promise<Approval[]> {
    return this.hub.store.list<Approval>(APPROVALS_COLLECTION, {
      userId,
      ...(status ? { where: { status } } : {}),
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: LIST_LIMIT,
    });
  }

  get(userId: Id, approvalId: Id): Promise<Approval> {
    return getOwned<Approval>(this.hub.store, APPROVALS_COLLECTION, userId, approvalId, 'Approval');
  }

  /** A deleted bot's cards go with it (its run was already stopped, which expired the pending ones). */
  async removeForBot(userId: Id, botId: Id): Promise<void> {
    await this.hub.store.deleteWhere(APPROVALS_COLLECTION, { userId, where: { botId } });
  }

  decide(userId: Id, approvalId: Id, decision: ApprovalDecision): Promise<Approval> {
    return this.#writes.run(approvalId, async () => {
      const approval = await this.get(userId, approvalId);
      if (approval.status !== 'pending') {
        throw new BotdeskError('conflict', `This approval was already ${approval.status}.`, 409);
      }
      if (decision === 'always_allow' && !approval.offerAlways) {
        throw new BotdeskError('bad_request', '"Always allow" is not available for this action.', 400);
      }
      if (decision === 'always_allow') await this.deps.rules.addAlwaysAllow(userId, ruleTextFor(approval));
      const next: Approval = {
        ...approval,
        status: decision === 'deny' ? 'denied' : 'allowed',
        decision,
        decidedAt: nowIso(),
      };
      await this.hub.store.put(APPROVALS_COLLECTION, next);
      this.hub.bus.publish(userId, { type: 'approval.updated', approval: next });
      this.#waiter(approvalId, (w) => w.resolve(decision));
      void this.#audit(
        userId,
        'approval.decided',
        { approvalId, decision, tool: approval.action.tool, summary: approval.action.summary, kind: approval.kind },
        approval.botId,
      );
      return next;
    });
  }

  // -- ApprovalPort ------------------------------------------------------------------------------------------------

  async request(ctx: RunContext, request: ApprovalRequest): Promise<ApprovalTicket> {
    if (ctx.signal.aborted) throw new AbortedError();
    const args = request.action.args ? sanitizeAuditDetail(request.action.args) : undefined;
    const approval: Approval = {
      id: newId('apr'),
      userId: ctx.userId,
      botId: ctx.botId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      kind: request.kind,
      action: {
        tool: truncate(request.action.tool, 100),
        summary: truncate(request.action.summary, 500),
        ...(args ? { args } : {}),
        ...(request.action.target ? { target: truncate(redactUrl(request.action.target), 500) } : {}),
      },
      warnings: [...request.warnings],
      ...(request.matchedRuleId ? { matchedRuleId: request.matchedRuleId } : {}),
      offerAlways: request.offerAlways,
      status: 'pending',
      background: request.background,
      createdAt: nowIso(),
      ...(request.background ? { expiresAt: inMs(LIMITS.autoReview.backgroundApprovalTtlMs) } : {}),
    };

    let resolve!: (resolution: ApprovalResolution) => void;
    const outcome = new Promise<{ decision: ApprovalResolution }>((res) => {
      resolve = (decision) => res({ decision });
    });
    const waiter: Waiter = { runId: ctx.runId, resolve };
    this.#waiters.set(approval.id, waiter);
    if (request.background) {
      waiter.timer = setTimeout(() => void this.#expire(approval.id), LIMITS.autoReview.backgroundApprovalTtlMs);
      waiter.timer.unref?.();
    }
    const onAbort = (): void => void this.#expire(approval.id);
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    waiter.detach = () => ctx.signal.removeEventListener('abort', onAbort);

    await this.hub.store.put(APPROVALS_COLLECTION, approval);
    this.hub.bus.publish(ctx.userId, { type: 'approval.updated', approval });
    const bot = await this.deps.bots.get(ctx.userId, ctx.botId);
    void this.deps.notifications
      .notify({
        userId: ctx.userId,
        botId: ctx.botId,
        kind: 'needs_approval',
        title: `${bot?.name ?? 'Your Bot'} needs your approval`,
        body: approval.action.summary,
      })
      .catch(() => undefined);
    void this.#audit(
      ctx.userId,
      'approval.requested',
      { approvalId: approval.id, tool: approval.action.tool, summary: approval.action.summary, kind: approval.kind, background: approval.background },
      ctx.botId,
    );
    return { approvalId: approval.id, outcome };
  }

  // -- lifecycle ---------------------------------------------------------------------------------------------------

  /** Expires every pending card of a run that ended (nobody is waiting for it any more). */
  async expireRun(runId: Id): Promise<void> {
    for (const [approvalId, waiter] of [...this.#waiters]) {
      if (waiter.runId === runId) await this.#expire(approvalId);
    }
  }

  /** After a restart nobody waits for old cards: close them. */
  async expireOrphans(): Promise<void> {
    const pending = await this.hub.store.list<Approval>(APPROVALS_COLLECTION, { where: { status: 'pending' } });
    for (const approval of pending) {
      if (!this.#waiters.has(approval.id)) await this.hub.store.put(APPROVALS_COLLECTION, { ...approval, status: 'expired' });
    }
  }

  close(): void {
    for (const approvalId of [...this.#waiters.keys()]) this.#waiter(approvalId, () => undefined);
  }

  // -- internals ---------------------------------------------------------------------------------------------------

  #expire(approvalId: Id): Promise<void> {
    return this.#writes.run(approvalId, async () => {
      const approval = await this.hub.store.get<Approval>(APPROVALS_COLLECTION, approvalId);
      if (approval && approval.status === 'pending') {
        const next: Approval = { ...approval, status: 'expired', decidedAt: nowIso() };
        await this.hub.store.put(APPROVALS_COLLECTION, next);
        this.hub.bus.publish(approval.userId, { type: 'approval.updated', approval: next });
        void this.#audit(approval.userId, 'approval.expired', { approvalId, tool: approval.action.tool }, approval.botId);
      }
      this.#waiter(approvalId, (w) => w.resolve('expired'));
    });
  }

  /** Runs `act` on the waiter (if any) and forgets it. */
  #waiter(approvalId: Id, act: (waiter: Waiter) => void): void {
    const waiter = this.#waiters.get(approvalId);
    if (!waiter) return;
    this.#waiters.delete(approvalId);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.detach?.();
    act(waiter);
  }

  #audit(userId: Id, kind: string, detail: Record<string, unknown>, botId?: Id): Promise<void> {
    return safeAudit(this.hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined, userId, kind, detail, botId);
  }
}

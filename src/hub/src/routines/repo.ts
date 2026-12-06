import { createHash } from 'node:crypto';
import {
  LIMITS,
  type Id,
  type Routine,
  type RoutineRun,
  type RoutineTrigger,
} from '@botdesk/shared';
import type { DocStore } from '../store/doc-store';

export const ROUTINE_COLLECTIONS = {
  routines: 'routines',
  runs: 'routine_runs',
  state: 'routine_state',
  secrets: 'routine_secrets',
} as const;

/** Stored routine: the public `Routine` plus the scheduler's index field. */
export interface RoutineDoc extends Routine {
  /** Earliest time the scheduler must look at this routine again (a schedule is due or a watch check is due). */
  dueAt?: string;
}

export interface RoutineRunDoc extends RoutineRun {
  userId: Id;
}

/** Scheduler and watch bookkeeping for one trigger. Reset whenever the trigger is edited (its key changes). */
export interface TriggerState {
  /** Schedule: next fire time. */
  nextAt?: string;
  /** Interval schedule: the grid origin (creation, resume or edit time). */
  anchor?: string;
  /** Watch: next check time. */
  nextCheckAt?: string;
  /** Watch: hash and excerpt of the last seen content (the baseline). */
  hash?: string;
  excerpt?: string;
  baselineAt?: string;
  /** App watch: the tool the query resolved to. */
  resolved?: { tool: string; args: Record<string, unknown> };
  errorCount?: number;
  lastError?: string;
}

export interface RoutineStateDoc {
  id: Id;
  userId: Id;
  triggers: Record<string, TriggerState>;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookSecretDoc {
  id: Id;
  userId: Id;
  /** SHA-256 of the webhook key. The key itself is shown once, when it is created, and never stored. */
  keyHash: string;
  createdAt: string;
  rotatedAt: string;
}

export const publicRoutine = (doc: RoutineDoc): Routine => ({
  id: doc.id,
  userId: doc.userId,
  botId: doc.botId,
  name: doc.name,
  instruction: doc.instruction,
  skillIds: doc.skillIds,
  triggers: doc.triggers,
  paused: doc.paused,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
  ...(doc.lastRunAt ? { lastRunAt: doc.lastRunAt } : {}),
  ...(doc.nextRunAt ? { nextRunAt: doc.nextRunAt } : {}),
});

export const publicRun = (doc: RoutineRunDoc): RoutineRun => ({
  id: doc.id,
  routineId: doc.routineId,
  botId: doc.botId,
  trigger: doc.trigger,
  status: doc.status,
  startedAt: doc.startedAt,
  ...(doc.finishedAt ? { finishedAt: doc.finishedAt } : {}),
  ...(doc.summary ? { summary: doc.summary } : {}),
  ...(doc.error ? { error: doc.error } : {}),
  test: doc.test,
});

/** Stable key per trigger (content fingerprint, plus a counter for identical twins). Editing a trigger gives it a new key. */
export function triggerKeys(triggers: readonly RoutineTrigger[]): string[] {
  const seen = new Map<string, number>();
  return triggers.map((trigger) => {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(trigger))
      .digest('hex')
      .slice(0, 12);
    const n = seen.get(fingerprint) ?? 0;
    seen.set(fingerprint, n + 1);
    return n === 0 ? fingerprint : `${fingerprint}#${n}`;
  });
}

export class RoutineRepo {
  constructor(readonly store: DocStore) {}

  getRoutine(id: Id): Promise<RoutineDoc | undefined> {
    return this.store.get<RoutineDoc>(ROUTINE_COLLECTIONS.routines, id);
  }

  async requireRoutine(userId: Id, id: Id): Promise<RoutineDoc | undefined> {
    const doc = await this.getRoutine(id);
    return doc && doc.userId === userId ? doc : undefined;
  }

  listRoutines(userId: Id, botId?: Id): Promise<RoutineDoc[]> {
    return this.store.list<RoutineDoc>(ROUTINE_COLLECTIONS.routines, {
      userId,
      ...(botId ? { where: { botId } } : {}),
      orderBy: { field: 'createdAt' },
      limit: 1000,
    });
  }

  countForBot(botId: Id): Promise<number> {
    return this.store.count(ROUTINE_COLLECTIONS.routines, { where: { botId } });
  }

  saveRoutine(doc: RoutineDoc): Promise<RoutineDoc> {
    return this.store.put(ROUTINE_COLLECTIONS.routines, doc);
  }

  async getState(routineId: Id): Promise<RoutineStateDoc | undefined> {
    return this.store.get<RoutineStateDoc>(ROUTINE_COLLECTIONS.state, routineId);
  }

  saveState(doc: RoutineStateDoc): Promise<RoutineStateDoc> {
    return this.store.put(ROUTINE_COLLECTIONS.state, doc);
  }

  async deleteRoutine(id: Id): Promise<void> {
    await this.store.delete(ROUTINE_COLLECTIONS.routines, id);
    await this.store.delete(ROUTINE_COLLECTIONS.state, id);
    await this.store.delete(ROUTINE_COLLECTIONS.secrets, id);
    await this.store.deleteWhere(ROUTINE_COLLECTIONS.runs, { where: { routineId: id } });
  }

  // --- runs -----------------------------------------------------------------

  getRun(id: Id): Promise<RoutineRunDoc | undefined> {
    return this.store.get<RoutineRunDoc>(ROUTINE_COLLECTIONS.runs, id);
  }

  saveRun(doc: RoutineRunDoc): Promise<RoutineRunDoc> {
    return this.store.put(ROUTINE_COLLECTIONS.runs, doc);
  }

  /** Newest first. */
  listRuns(
    routineId: Id,
    limit: number = LIMITS.routines.runRecordsKept,
  ): Promise<RoutineRunDoc[]> {
    return this.store.list<RoutineRunDoc>(ROUTINE_COLLECTIONS.runs, {
      where: { routineId },
      orderBy: { field: 'startedAt', dir: 'desc' },
      limit,
    });
  }

  /** Keep only the newest `LIMITS.routines.runRecordsKept` run records of a routine. */
  async pruneRuns(routineId: Id): Promise<void> {
    const keep = LIMITS.routines.runRecordsKept;
    const all = await this.listRuns(routineId, keep + 50);
    for (const stale of all.slice(keep))
      await this.store.delete(ROUTINE_COLLECTIONS.runs, stale.id);
  }

  // --- webhook keys ---------------------------------------------------------

  getSecret(routineId: Id): Promise<WebhookSecretDoc | undefined> {
    return this.store.get<WebhookSecretDoc>(ROUTINE_COLLECTIONS.secrets, routineId);
  }

  saveSecret(doc: WebhookSecretDoc): Promise<WebhookSecretDoc> {
    return this.store.put(ROUTINE_COLLECTIONS.secrets, doc);
  }

  deleteSecret(routineId: Id): Promise<boolean> {
    return this.store.delete(ROUTINE_COLLECTIONS.secrets, routineId);
  }
}

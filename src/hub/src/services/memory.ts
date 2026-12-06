import { BotdeskError, newId, type Id, type MemoryEntry, type MemoryKind } from '@botdesk/shared';
import { validateMemoryText } from '@botdesk/agent';
import type { HubContext } from '../context';
import { createMonotonicClock, getOwned } from '../util/docs';

export const MEMORY_COLLECTION = 'memory';
const MAX_ENTRIES_PER_SCOPE = 500;
const MAX_WORKLOG_PER_BOT = 100;

/** Per-bot and per-user memory entries (`memory` collection). Text is validated like the agent's `remember` tool does. */
export class MemoryServiceImpl {
  readonly #clock = createMonotonicClock();

  constructor(private readonly hub: HubContext) {}

  /** Entries visible to a bot: its own plus the user-level ones. Without `botId`, only user-level entries. Oldest first. */
  async list(userId: Id, botId?: Id): Promise<MemoryEntry[]> {
    const all = await this.hub.store.list<MemoryEntry>(MEMORY_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
    return all.filter((entry) => entry.scope === 'user' || (botId !== undefined && entry.botId === botId));
  }

  async add(
    userId: Id,
    entry: { scope: 'bot' | 'user'; botId?: Id; kind: MemoryKind; text: string; source: 'bot' | 'user' },
  ): Promise<MemoryEntry> {
    const check = validateMemoryText(entry.text);
    if (!check.ok) throw new BotdeskError('bad_request', check.reason, 400);
    if (entry.scope === 'bot' && !entry.botId) throw new BotdeskError('bad_request', 'A bot memory needs a bot', 400);
    const existing = await this.hub.store.list<MemoryEntry>(MEMORY_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
    const sameScope = existing.filter((e) => (entry.scope === 'user' ? e.scope === 'user' : e.botId === entry.botId));
    if (entry.kind !== 'worklog' && sameScope.filter((e) => e.kind !== 'worklog').length >= MAX_ENTRIES_PER_SCOPE) {
      throw new BotdeskError('limit_exceeded', `At most ${MAX_ENTRIES_PER_SCOPE} memories can be saved. Forget some first.`, 422);
    }
    const doc: MemoryEntry = {
      id: newId('mem'),
      userId,
      scope: entry.scope,
      ...(entry.scope === 'bot' && entry.botId ? { botId: entry.botId } : {}),
      kind: entry.kind,
      text: check.text,
      createdAt: this.#clock(),
      source: entry.source,
    };
    await this.hub.store.put(MEMORY_COLLECTION, doc);
    if (entry.kind === 'worklog') {
      // The work log is a rolling window, not an archive.
      const logs = sameScope.filter((e) => e.kind === 'worklog');
      for (const old of logs.slice(0, Math.max(0, logs.length + 1 - MAX_WORKLOG_PER_BOT))) {
        await this.hub.store.delete(MEMORY_COLLECTION, old.id);
      }
    }
    this.#changed(userId, doc);
    return doc;
  }

  /** Removes an entry. With `visibleTo`, only entries that bot may see (its own or user-level) can be removed. */
  async remove(userId: Id, entryId: Id, visibleTo?: Id): Promise<boolean> {
    const entry = await this.hub.store.get<MemoryEntry>(MEMORY_COLLECTION, entryId);
    if (!entry || entry.userId !== userId) return false;
    if (visibleTo !== undefined && entry.scope === 'bot' && entry.botId !== visibleTo) return false;
    await this.hub.store.delete(MEMORY_COLLECTION, entryId);
    this.#changed(userId, entry);
    return true;
  }

  async require(userId: Id, entryId: Id): Promise<MemoryEntry> {
    return getOwned<MemoryEntry>(this.hub.store, MEMORY_COLLECTION, userId, entryId, 'Memory');
  }

  /** Copies the lasting memories (not the work log) of one bot to another (Duplicate). */
  async copyBot(userId: Id, fromBotId: Id, toBotId: Id): Promise<void> {
    const entries = await this.hub.store.list<MemoryEntry>(MEMORY_COLLECTION, {
      userId,
      where: { botId: fromBotId },
      orderBy: { field: 'createdAt' },
    });
    for (const entry of entries) {
      if (entry.kind === 'worklog') continue;
      await this.hub.store.put<MemoryEntry>(MEMORY_COLLECTION, { ...entry, id: newId('mem'), botId: toBotId, createdAt: this.#clock() });
    }
    this.hub.bus.publish(userId, { type: 'memory.changed', botId: toBotId });
  }

  async removeForBot(userId: Id, botId: Id): Promise<void> {
    await this.hub.store.deleteWhere(MEMORY_COLLECTION, { userId, where: { botId } });
  }

  #changed(userId: Id, entry: MemoryEntry): void {
    this.hub.bus.publish(userId, { type: 'memory.changed', ...(entry.scope === 'bot' && entry.botId ? { botId: entry.botId } : {}) });
  }
}

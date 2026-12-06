import { BotdeskError, newId, nowIso, type Group, type Id } from '@botdesk/shared';
import type { HubContext } from '../context';
import { KeyedQueue } from '../util/async';
import { getOwned } from '../util/docs';
import { BOTS_COLLECTION, type ConversationsServiceImpl } from './conversations';

export const GROUPS_COLLECTION = 'groups';
export const MAX_GROUPS_PER_USER = 50;
export const MAX_GROUP_MEMBERS = 30;

function validateName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) throw new BotdeskError('bad_request', 'A group needs a name', 400);
  if (name.length > 60) throw new BotdeskError('bad_request', 'A group name can be at most 60 characters', 400);
  return name;
}

/** Group chats: a named set of the user's bots with one shared conversation. */
export class GroupsServiceImpl {
  readonly #queue = new KeyedQueue();

  constructor(
    private readonly hub: HubContext,
    private readonly conversations: ConversationsServiceImpl,
  ) {}

  list(userId: Id): Promise<Group[]> {
    return this.hub.store.list<Group>(GROUPS_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
  }

  require(userId: Id, groupId: Id): Promise<Group> {
    return getOwned<Group>(this.hub.store, GROUPS_COLLECTION, userId, groupId, 'Group');
  }

  create(userId: Id, input: { name: string; botIds: Id[] }): Promise<Group> {
    return this.#queue.run(userId, async () => {
      const name = validateName(input.name);
      const existing = await this.list(userId);
      if (existing.length >= MAX_GROUPS_PER_USER) {
        throw new BotdeskError('limit_exceeded', `You can have at most ${MAX_GROUPS_PER_USER} groups`, 422);
      }
      this.#assertNameFree(existing, name);
      const botIds = await this.#validateMembers(userId, input.botIds);
      const id = newId('grp');
      const group: Group = {
        id,
        userId,
        name,
        botIds,
        conversationId: await this.conversations.createGroupConversation(userId, id),
        createdAt: nowIso(),
      };
      await this.hub.store.put(GROUPS_COLLECTION, group);
      return group;
    });
  }

  update(userId: Id, groupId: Id, patch: { name?: string; botIds?: Id[] }): Promise<Group> {
    return this.#queue.run(userId, async () => {
      const group = await this.require(userId, groupId);
      const next: Group = { ...group };
      if (patch.name !== undefined) {
        next.name = validateName(patch.name);
        this.#assertNameFree((await this.list(userId)).filter((g) => g.id !== groupId), next.name);
      }
      if (patch.botIds !== undefined) next.botIds = await this.#validateMembers(userId, patch.botIds);
      await this.hub.store.put(GROUPS_COLLECTION, next);
      return next;
    });
  }

  delete(userId: Id, groupId: Id): Promise<void> {
    return this.#queue.run(userId, async () => {
      const group = await this.require(userId, groupId);
      await this.conversations.deleteConversation(userId, group.conversationId);
      await this.hub.store.delete(GROUPS_COLLECTION, groupId);
    });
  }

  /** A deleted bot leaves every group it was in. */
  removeBot(userId: Id, botId: Id): Promise<void> {
    return this.#queue.run(userId, async () => {
      for (const group of await this.list(userId)) {
        if (!group.botIds.includes(botId)) continue;
        await this.hub.store.put(GROUPS_COLLECTION, { ...group, botIds: group.botIds.filter((id) => id !== botId) });
      }
    });
  }

  #assertNameFree(others: Group[], name: string): void {
    if (others.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
      throw new BotdeskError('conflict', `You already have a group named "${name}"`, 409);
    }
  }

  async #validateMembers(userId: Id, ids: Id[]): Promise<Id[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) throw new BotdeskError('bad_request', 'A group needs at least one Bot', 400);
    if (unique.length > MAX_GROUP_MEMBERS) {
      throw new BotdeskError('limit_exceeded', `A group can have at most ${MAX_GROUP_MEMBERS} Bots`, 422);
    }
    for (const id of unique) {
      const bot = await this.hub.store.get<{ userId: string }>(BOTS_COLLECTION, id);
      if (!bot || bot.userId !== userId) throw new BotdeskError('bad_request', `Unknown Bot "${id}"`, 400);
    }
    return unique;
  }
}

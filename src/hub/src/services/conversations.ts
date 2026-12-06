import {
  BotdeskError,
  newId,
  type Bot,
  type Conversation,
  type Id,
  type Message,
  type MessagePart,
  type Paged,
} from '@botdesk/shared';
import type { HubContext } from '../context';
import { createMonotonicClock, getOwned } from '../util/docs';
import { KeyedQueue } from '../util/async';
import type { ConversationService } from './types';

export const CONVERSATIONS_COLLECTION = 'conversations';
export const MESSAGES_COLLECTION = 'messages';
export const BOTS_COLLECTION = 'bots';

/** Messages are stored with their owner so the document store can partition and filter by user. */
type StoredMessage = Message & { userId: Id };

const ISO_CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const MAX_PARTS = 200;
const MAX_REACTIONS = 100;

function toMessage(doc: StoredMessage): Message {
  const { userId: _userId, ...message } = doc;
  return message;
}

/** Conversations and messages. Every write publishes `message.created` / `message.updated` on the bus. */
export class ConversationsServiceImpl implements ConversationService {
  readonly #clock = createMonotonicClock();
  readonly #writes = new KeyedQueue();

  constructor(private readonly hub: HubContext) {}

  get #store() {
    return this.hub.store;
  }

  /** The 1:1 conversation of a bot (`conv_<botId>`), created on first use. */
  async botConversationId(userId: Id, botId: Id): Promise<Id> {
    const bot = await this.#store.get<Bot>(BOTS_COLLECTION, botId);
    if (!bot || bot.userId !== userId) throw new BotdeskError('not_found', 'Bot not found', 404);
    const id = `conv_${botId}`;
    const existing = await this.#store.get<Conversation>(CONVERSATIONS_COLLECTION, id);
    if (existing) {
      if (existing.userId !== userId) throw new BotdeskError('not_found', 'Conversation not found', 404);
      return id;
    }
    await this.#store.put<Conversation>(CONVERSATIONS_COLLECTION, {
      id,
      userId,
      kind: 'bot',
      botId,
      updatedAt: this.#clock(),
      unread: 0,
    });
    return id;
  }

  async createGroupConversation(userId: Id, groupId: Id): Promise<Id> {
    const id = `conv_${groupId}`;
    await this.#store.put<Conversation>(CONVERSATIONS_COLLECTION, {
      id,
      userId,
      kind: 'group',
      groupId,
      updatedAt: this.#clock(),
      unread: 0,
    });
    return id;
  }

  async requireConversation(userId: Id, conversationId: Id): Promise<Conversation> {
    return getOwned<Conversation>(this.#store, CONVERSATIONS_COLLECTION, userId, conversationId, 'Conversation');
  }

  async appendMessage(args: Parameters<ConversationService['appendMessage']>[0]): Promise<Message> {
    const conversation = await this.requireConversation(args.userId, args.conversationId);
    if (args.parts.length === 0 || args.parts.length > MAX_PARTS) {
      throw new BotdeskError('bad_request', 'A message needs between 1 and 200 parts', 400);
    }
    const now = this.#clock();
    const doc: StoredMessage = {
      id: newId('msg'),
      userId: args.userId,
      conversationId: conversation.id,
      authorKind: args.authorKind,
      authorId: args.authorId,
      parts: args.parts,
      origin: args.origin,
      ...(args.replyToId ? { replyToId: args.replyToId } : {}),
      reactions: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.#store.put(MESSAGES_COLLECTION, doc);
    await this.#store.put<Conversation>(CONVERSATIONS_COLLECTION, { ...conversation, updatedAt: now });
    const message = toMessage(doc);
    this.hub.bus.publish(args.userId, { type: 'message.created', message });
    return message;
  }

  /**
   * Replace the parts of a message (streaming tool activity, task progress). Writes to one message are serialized and each
   * one re-reads the stored document, so a reaction added meanwhile is never lost.
   */
  updateMessage(userId: Id, messageId: Id, parts: MessagePart[], options: { authorId?: Id } = {}): Promise<Message> {
    if (parts.length === 0 || parts.length > MAX_PARTS) {
      return Promise.reject(new BotdeskError('bad_request', 'A message needs between 1 and 200 parts', 400));
    }
    return this.#mutate(userId, messageId, (doc) => {
      if (options.authorId !== undefined && doc.authorId !== options.authorId) {
        throw new BotdeskError('forbidden', 'That message was written by someone else', 403);
      }
      return { ...doc, parts };
    });
  }

  /** Toggles the user's reaction (`emoji`) on a message. */
  react(userId: Id, messageId: Id, emoji: string): Promise<Message> {
    return this.#mutate(userId, messageId, (doc) => {
      const has = doc.reactions.some((r) => r.emoji === emoji && r.by === userId);
      if (!has && doc.reactions.length >= MAX_REACTIONS) {
        throw new BotdeskError('limit_exceeded', 'This message has too many reactions', 422);
      }
      return {
        ...doc,
        reactions: has
          ? doc.reactions.filter((r) => !(r.emoji === emoji && r.by === userId))
          : [...doc.reactions, { emoji, by: userId }],
      };
    });
  }

  #mutate(userId: Id, messageId: Id, change: (doc: StoredMessage) => StoredMessage): Promise<Message> {
    return this.#writes.run(messageId, async () => {
      const current = await getOwned<StoredMessage>(this.#store, MESSAGES_COLLECTION, userId, messageId, 'Message');
      const next: StoredMessage = { ...change(current), updatedAt: this.#clock() };
      await this.#store.put(MESSAGES_COLLECTION, next);
      const message = toMessage(next);
      this.hub.bus.publish(userId, { type: 'message.updated', message });
      return message;
    });
  }

  async getMessage(userId: Id, messageId: Id): Promise<Message> {
    return toMessage(await getOwned<StoredMessage>(this.#store, MESSAGES_COLLECTION, userId, messageId, 'Message'));
  }

  /**
   * Keyset page of a conversation, newest page first; items are oldest to newest. `nextCursor` (the `createdAt` of the
   * oldest item) goes back in as `before` for the next, older page.
   */
  async page(
    userId: Id,
    conversationId: Id,
    options: { before?: string; limit: number },
  ): Promise<Paged<Message>> {
    await this.requireConversation(userId, conversationId);
    if (options.before !== undefined && !ISO_CURSOR.test(options.before)) {
      throw new BotdeskError('bad_request', '"before" is not a valid cursor', 400);
    }
    const docs = await this.#store.list<StoredMessage>(MESSAGES_COLLECTION, {
      userId,
      where: { conversationId },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: options.limit + 1,
      ...(options.before ? { before: options.before } : {}),
    });
    const hasMore = docs.length > options.limit;
    const items = docs.slice(0, options.limit).reverse().map(toMessage);
    const oldest = items[0];
    return { items, ...(hasMore && oldest ? { nextCursor: oldest.createdAt } : {}) };
  }

  /** The newest `limit` messages strictly before `beforeMessageId` (or all of them), oldest first. Used to build run history. */
  async recent(userId: Id, conversationId: Id, options: { beforeMessageId?: Id; limit: number }): Promise<Message[]> {
    let before: string | undefined;
    if (options.beforeMessageId) {
      const anchor = await this.#store.get<StoredMessage>(MESSAGES_COLLECTION, options.beforeMessageId);
      if (anchor && anchor.userId === userId && anchor.conversationId === conversationId) before = anchor.createdAt;
    }
    const docs = await this.#store.list<StoredMessage>(MESSAGES_COLLECTION, {
      userId,
      where: { conversationId },
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: options.limit,
      ...(before ? { before } : {}),
    });
    return docs.reverse().map(toMessage);
  }

  async deleteConversation(userId: Id, conversationId: Id): Promise<void> {
    await this.#store.deleteWhere(MESSAGES_COLLECTION, { userId, where: { conversationId } });
    await this.#store.delete(CONVERSATIONS_COLLECTION, conversationId);
  }
}

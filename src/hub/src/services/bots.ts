import {
  BotdeskError,
  newId,
  type Bot,
  type BotAvatar,
  type BotStatus,
  type CreateBotRequest,
  type Id,
  type Skill,
  type UpdateBotRequest,
} from '@botdesk/shared';
import type { HubContext } from '../context';
import { KeyedQueue } from '../util/async';
import { cleanText, getOwned } from '../util/docs';
import { BOTS_COLLECTION, type ConversationsServiceImpl } from './conversations';
import type { BotService } from './types';

export const MAX_BOTS_PER_USER = 50;
export const MAX_BOT_NAME = 40;
const SKILLS_COLLECTION = 'skills';
const SHAPES: BotAvatar['shape'][] = ['circle', 'square', 'hex', 'diamond', 'star'];
const PALETTE = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#14b8a6'];

type DeletionListener = (bot: Bot) => void | Promise<void>;

function hash(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return h;
}

export function defaultAvatar(name: string): BotAvatar {
  const h = hash(name);
  return { shape: SHAPES[h % SHAPES.length] ?? 'circle', color: PALETTE[(h >>> 3) % PALETTE.length] ?? '#4f46e5' };
}

/** Names are used in `@mentions`, so they are unique per user, single-line and never `everyone`. */
export function validateBotName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) throw new BotdeskError('bad_request', 'A Bot needs a name', 400);
  if (name.length > MAX_BOT_NAME) throw new BotdeskError('bad_request', `A Bot name can be at most ${MAX_BOT_NAME} characters`, 400);
  // eslint-disable-next-line no-control-regex
  if (/[@\u0000-\u001f]/.test(name)) throw new BotdeskError('bad_request', 'A Bot name cannot contain "@"', 400);
  if (name.toLowerCase() === 'everyone') throw new BotdeskError('bad_request', '"everyone" is reserved for @everyone', 400);
  return name;
}

function mergeAvatar(current: BotAvatar, patch: Partial<BotAvatar> | undefined): BotAvatar {
  if (!patch) return current;
  const next: BotAvatar = { ...current };
  if (patch.shape) next.shape = patch.shape;
  if (patch.color) next.color = patch.color;
  if (patch.imageUrl !== undefined) {
    if (patch.imageUrl === '') delete next.imageUrl;
    else if (patch.imageUrl.startsWith('/files/') || /^https:\/\//i.test(patch.imageUrl)) next.imageUrl = patch.imageUrl.slice(0, 2048);
    else throw new BotdeskError('bad_request', 'The avatar image must be an uploaded file or an https address', 400);
  }
  return next;
}

/** Bots (`bots` collection). The run status shown to clients is overlaid from live runs and never persisted. */
export class BotsServiceImpl implements BotService {
  readonly #status = new Map<Id, BotStatus>();
  readonly #queue = new KeyedQueue();
  readonly #deleting = new Set<DeletionListener>();
  readonly #deleted = new Set<DeletionListener>();

  constructor(
    private readonly hub: HubContext,
    private readonly conversations: ConversationsServiceImpl,
  ) {}

  #present(bot: Bot): Bot {
    return { ...bot, status: this.#status.get(bot.id) ?? 'idle' };
  }

  async get(userId: Id, botId: Id): Promise<Bot | undefined> {
    const bot = await this.hub.store.get<Bot>(BOTS_COLLECTION, botId);
    return bot && bot.userId === userId ? this.#present(bot) : undefined;
  }

  async require(userId: Id, botId: Id): Promise<Bot> {
    return this.#present(await getOwned<Bot>(this.hub.store, BOTS_COLLECTION, userId, botId, 'Bot'));
  }

  /** Primary first, then pinned, then oldest first. */
  async list(userId: Id): Promise<Bot[]> {
    const bots = await this.hub.store.list<Bot>(BOTS_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
    return bots
      .map((bot) => this.#present(bot))
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || Number(b.pinned) - Number(a.pinned));
  }

  async primary(userId: Id): Promise<Bot | undefined> {
    return (await this.list(userId)).find((bot) => bot.isPrimary);
  }

  create(userId: Id, input: CreateBotRequest): Promise<Bot> {
    return this.#queue.run(userId, async () => {
      const existing = await this.#raw(userId);
      if (existing.length >= MAX_BOTS_PER_USER) {
        throw new BotdeskError('limit_exceeded', `You can have at most ${MAX_BOTS_PER_USER} Bots`, 422);
      }
      const name = validateBotName(input.name);
      if (existing.some((b) => b.name.toLowerCase() === name.toLowerCase())) {
        throw new BotdeskError('conflict', `You already have a Bot named "${name}"`, 409);
      }
      const now = new Date().toISOString();
      const label = cleanText(input.label, 80);
      const job = cleanText(input.job, 1000);
      const bot: Bot = {
        id: newId('bot'),
        userId,
        name,
        ...(label ? { label } : {}),
        ...(job ? { job } : {}),
        avatar: mergeAvatar(defaultAvatar(name), input.avatar),
        isPrimary: existing.length === 0,
        pinned: false,
        hidden: false,
        notifications: true,
        draftsFirst: true,
        enabledSkillIds: [],
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      await this.hub.store.put(BOTS_COLLECTION, bot);
      await this.conversations.botConversationId(userId, bot.id);
      this.#publish(bot);
      return this.#present(bot);
    });
  }

  update(userId: Id, botId: Id, patch: UpdateBotRequest): Promise<Bot> {
    return this.#queue.run(userId, async () => {
      const bot = await getOwned<Bot>(this.hub.store, BOTS_COLLECTION, userId, botId, 'Bot');
      const next: Bot = { ...bot };
      if (patch.name !== undefined) {
        const name = validateBotName(patch.name);
        const others = (await this.#raw(userId)).filter((b) => b.id !== botId);
        if (others.some((b) => b.name.toLowerCase() === name.toLowerCase())) {
          throw new BotdeskError('conflict', `You already have a Bot named "${name}"`, 409);
        }
        next.name = name;
      }
      if (patch.label !== undefined) this.#setOptional(next, 'label', cleanText(patch.label, 80));
      if (patch.job !== undefined) this.#setOptional(next, 'job', cleanText(patch.job, 1000));
      if (patch.section !== undefined) this.#setOptional(next, 'section', patch.section === null ? undefined : cleanText(patch.section, 40));
      next.avatar = mergeAvatar(bot.avatar, patch.avatar);
      if (patch.pinned !== undefined) next.pinned = patch.pinned;
      if (patch.hidden !== undefined) next.hidden = patch.hidden;
      if (patch.notifications !== undefined) next.notifications = patch.notifications;
      if (patch.draftsFirst !== undefined) next.draftsFirst = patch.draftsFirst;
      if (patch.enabledSkillIds !== undefined) next.enabledSkillIds = await this.#validateSkills(userId, patch.enabledSkillIds);
      next.updatedAt = new Date().toISOString();
      await this.hub.store.put(BOTS_COLLECTION, next);
      this.#publish(next);
      return this.#present(next);
    });
  }

  makePrimary(userId: Id, botId: Id): Promise<Bot> {
    return this.#queue.run(userId, async () => {
      const bots = await this.#raw(userId);
      const target = bots.find((b) => b.id === botId);
      if (!target) throw new BotdeskError('not_found', 'Bot not found', 404);
      const now = new Date().toISOString();
      let updated = target;
      for (const bot of bots) {
        if (bot.isPrimary === (bot.id === botId)) continue;
        const next: Bot = { ...bot, isPrimary: bot.id === botId, updatedAt: now };
        await this.hub.store.put(BOTS_COLLECTION, next);
        this.#publish(next);
        if (next.id === botId) updated = next;
      }
      return this.#present(updated);
    });
  }

  /** A copy with the same job, avatar, skills and settings; a new name and an empty conversation. */
  duplicate(userId: Id, botId: Id): Promise<Bot> {
    return this.#queue.run(userId, async () => {
      const existing = await this.#raw(userId);
      const source = existing.find((b) => b.id === botId);
      if (!source) throw new BotdeskError('not_found', 'Bot not found', 404);
      if (existing.length >= MAX_BOTS_PER_USER) {
        throw new BotdeskError('limit_exceeded', `You can have at most ${MAX_BOTS_PER_USER} Bots`, 422);
      }
      const now = new Date().toISOString();
      const copy: Bot = {
        ...source,
        id: newId('bot'),
        name: this.#uniqueName(existing, `${source.name} (copy)`.slice(0, MAX_BOT_NAME)),
        avatar: { ...source.avatar },
        enabledSkillIds: [...source.enabledSkillIds],
        isPrimary: false,
        pinned: false,
        hidden: false,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      };
      await this.hub.store.put(BOTS_COLLECTION, copy);
      await this.conversations.botConversationId(userId, copy.id);
      this.#publish(copy);
      return this.#present(copy);
    });
  }

  /** Stops the bot's work, removes its conversation and screen state, and promotes another bot when it was primary. */
  delete(userId: Id, botId: Id): Promise<void> {
    return this.#queue.run(userId, async () => {
      const bot = await getOwned<Bot>(this.hub.store, BOTS_COLLECTION, userId, botId, 'Bot');
      for (const listener of this.#deleting) await this.#safely(listener, bot);
      await this.conversations.deleteConversation(userId, `conv_${botId}`);
      await this.hub.store.delete(BOTS_COLLECTION, botId);
      this.#status.delete(botId);
      if (bot.isPrimary) {
        const [oldest] = (await this.#raw(userId)).filter((b) => b.id !== botId);
        if (oldest) {
          const promoted: Bot = { ...oldest, isPrimary: true, updatedAt: new Date().toISOString() };
          await this.hub.store.put(BOTS_COLLECTION, promoted);
          this.#publish(promoted);
        }
      }
      this.hub.bus.publish(userId, { type: 'bot.deleted', botId });
      for (const listener of this.#deleted) await this.#safely(listener, bot);
    });
  }

  /** Adds a skill to the bot's enabled skills (no-op when the bot is gone or already has it). */
  enableSkill(userId: Id, botId: Id, skillId: Id): Promise<void> {
    return this.#queue.run(userId, async () => {
      const bot = await this.hub.store.get<Bot>(BOTS_COLLECTION, botId);
      if (!bot || bot.userId !== userId || bot.enabledSkillIds.includes(skillId)) return;
      const next: Bot = { ...bot, enabledSkillIds: [...bot.enabledSkillIds, skillId], updatedAt: new Date().toISOString() };
      await this.hub.store.put(BOTS_COLLECTION, next);
      this.#publish(next);
    });
  }

  /** Removes a (deleted) skill from every bot of the user. */
  removeSkillEverywhere(userId: Id, skillId: Id): Promise<void> {
    return this.#queue.run(userId, async () => {
      for (const bot of await this.#raw(userId)) {
        if (!bot.enabledSkillIds.includes(skillId)) continue;
        const next: Bot = {
          ...bot,
          enabledSkillIds: bot.enabledSkillIds.filter((id) => id !== skillId),
          updatedAt: new Date().toISOString(),
        };
        await this.hub.store.put(BOTS_COLLECTION, next);
        this.#publish(next);
      }
    });
  }

  /** In-memory run status (`thinking`, `working`, `waiting`); `idle` clears it. Publishes `bot.updated` when it changes. */
  async setRunStatus(userId: Id, botId: Id, status: BotStatus): Promise<void> {
    const before = this.#status.get(botId) ?? 'idle';
    if (before === status) return;
    if (status === 'idle') this.#status.delete(botId);
    else this.#status.set(botId, status);
    const bot = await this.hub.store.get<Bot>(BOTS_COLLECTION, botId);
    if (bot && bot.userId === userId) this.hub.bus.publish(userId, { type: 'bot.updated', bot: this.#present(bot) });
  }

  /** Runs before the bot's records are removed (stop its run, close its screen). */
  onDeleting(listener: DeletionListener): () => void {
    this.#deleting.add(listener);
    return () => this.#deleting.delete(listener);
  }

  /** Runs after the bot is gone (drop memory, group membership, pending cards). */
  onDeleted(listener: DeletionListener): () => void {
    this.#deleted.add(listener);
    return () => this.#deleted.delete(listener);
  }

  async #safely(listener: DeletionListener, bot: Bot): Promise<void> {
    try {
      await listener(bot);
    } catch (error) {
      this.hub.log.warn({ err: error instanceof Error ? error.message : String(error), botId: bot.id }, 'bot deletion hook failed');
    }
  }

  #raw(userId: Id): Promise<Bot[]> {
    return this.hub.store.list<Bot>(BOTS_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
  }

  #publish(bot: Bot): void {
    this.hub.bus.publish(bot.userId, { type: 'bot.updated', bot: this.#present(bot) });
  }

  #setOptional<K extends 'label' | 'job' | 'section'>(bot: Bot, key: K, value: string | undefined): void {
    if (value === undefined) delete bot[key];
    else bot[key] = value;
  }

  #uniqueName(existing: Bot[], wanted: string): string {
    const taken = new Set(existing.map((b) => b.name.toLowerCase()));
    if (!taken.has(wanted.toLowerCase())) return wanted;
    const base = wanted.replace(/ \(copy(?: \d+)?\)$/, '');
    for (let n = 1; n < 1000; n++) {
      const suffix = n === 1 ? ' (copy)' : ` (copy ${n})`;
      const candidate = `${base.slice(0, MAX_BOT_NAME - suffix.length)}${suffix}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    throw new BotdeskError('conflict', `You already have a Bot named "${wanted}"`, 409);
  }

  async #validateSkills(userId: Id, ids: Id[]): Promise<Id[]> {
    const unique = [...new Set(ids)];
    for (const id of unique) {
      const skill = await this.hub.store.get<Skill>(SKILLS_COLLECTION, id);
      if (!skill || skill.userId !== userId) throw new BotdeskError('bad_request', `Unknown skill "${id}"`, 400);
    }
    return unique;
  }
}

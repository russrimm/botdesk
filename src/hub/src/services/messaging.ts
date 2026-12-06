import { BotdeskError, type Bot, type Group, type Id, type MessageOrigin, type MessagePart } from '@botdesk/shared';
import type { BotPeer, GroupPeer, MessagingPort, RunContext } from '@botdesk/agent';
import { SlidingWindowLimiter } from '../util/async';
import { truncate } from '../util/docs';
import type { BotsServiceImpl } from './bots';
import type { ConversationsServiceImpl } from './conversations';
import type { GroupsServiceImpl } from './groups';
import type { NotificationsServiceImpl } from './notifications';
import { MAX_BOT_CHAIN_DEPTH, type RunServiceImpl } from './runs/service';

/** At most this many bot-to-bot runs may start for ONE target bot per minute, and from ONE sender per minute. */
export const BOT_MESSAGES_PER_MINUTE = 10;
const MAX_MESSAGE_CHARS = 4000;

/** `Research Bot` -> `ResearchBot`: what users type after `@`. Matching is case-insensitive. */
export const botHandle = (name: string): string => name.replace(/\s+/g, '');

const TRAILING = /[.,;:!?)\]}'"…-]+$/u;

export interface Mentions {
  everyone: boolean;
  /** Member ids that were mentioned by handle, in the order they first appear. */
  botIds: Id[];
}

/**
 * Finds `@handle` and `@everyone` in a message. A handle is a bot name with the spaces removed, matched
 * case-insensitively; it must start the text or follow whitespace or `(`, and trailing punctuation ("@Ada,") is ignored.
 */
export function parseMentions(text: string, members: readonly { id: Id; name: string }[]): Mentions {
  const byHandle = new Map<string, Id>();
  for (const member of members) byHandle.set(botHandle(member.name).toLowerCase(), member.id);
  const found: Id[] = [];
  let everyone = false;
  for (const match of text.matchAll(/(?:^|[\s(])@([^\s@]+)/gu)) {
    let token = (match[1] ?? '').toLowerCase();
    // Try the token as typed, then with trailing punctuation peeled off, then its leading handle-like run.
    const candidates = new Set<string>();
    while (token) {
      candidates.add(token);
      const peeled = token.replace(TRAILING, '');
      if (peeled === token) break;
      token = peeled;
    }
    const run = /^[\p{L}\p{N}_.-]+/u.exec(match[1]?.toLowerCase() ?? '')?.[0]?.replace(TRAILING, '');
    if (run) candidates.add(run);
    for (const candidate of candidates) {
      if (candidate === 'everyone') {
        everyone = true;
        break;
      }
      const id = byHandle.get(candidate);
      if (id) {
        if (!found.includes(id)) found.push(id);
        break;
      }
    }
  }
  return { everyone, botIds: found };
}

/** The member bots a group message starts runs for: `@everyone` -> all; `@handle`s -> those; no mention -> the first member. */
export function respondersFor(text: string, members: readonly Bot[]): Bot[] {
  const mentions = parseMentions(text, members);
  if (mentions.everyone) return [...members];
  const chosen = members.filter((m) => mentions.botIds.includes(m.id));
  return chosen.length > 0 ? chosen : members.slice(0, 1);
}

function findBot(bots: readonly Bot[], reference: string): Bot | undefined {
  const wanted = reference.trim().replace(/^@/, '').toLowerCase();
  return (
    bots.find((b) => b.id === reference) ??
    bots.find((b) => b.name.toLowerCase() === wanted) ??
    bots.find((b) => botHandle(b.name).toLowerCase() === botHandle(wanted))
  );
}

function findGroup(groups: readonly Group[], reference: string): Group | undefined {
  const wanted = reference.trim().replace(/^@/, '').toLowerCase();
  return (
    groups.find((g) => g.id === reference) ??
    groups.find((g) => g.name.toLowerCase() === wanted) ??
    groups.find((g) => botHandle(g.name).toLowerCase() === botHandle(wanted))
  );
}

export interface MessagingDeps {
  bots: BotsServiceImpl;
  groups: GroupsServiceImpl;
  conversations: ConversationsServiceImpl;
  notifications: NotificationsServiceImpl;
  /** Resolved lazily: runs build ports that include this service. */
  runs: () => RunServiceImpl;
}

/**
 * The agent's `MessagingPort`: the run's reply message, bot-to-bot messages and group posts.
 *
 * Loop protection: every bot-started run carries a chain depth (`RunService.depthOf`); a message that would make the chain
 * longer than `MAX_BOT_CHAIN_DEPTH` (4) is refused, and a per-bot rate limit stops fast ping-pong.
 */
export class MessagingServiceImpl implements MessagingPort {
  readonly #limiter = new SlidingWindowLimiter(BOT_MESSAGES_PER_MINUTE, 60_000);

  constructor(private readonly deps: MessagingDeps) {}

  async post(ctx: RunContext, parts: MessagePart[]): Promise<{ messageId: Id }> {
    const message = await this.deps.conversations.appendMessage({
      userId: ctx.userId,
      conversationId: ctx.conversationId,
      authorKind: 'bot',
      authorId: ctx.botId,
      parts,
      origin: ctx.trigger as MessageOrigin,
    });
    return { messageId: message.id };
  }

  async update(ctx: RunContext, messageId: Id, parts: MessagePart[]): Promise<void> {
    await this.deps.conversations.updateMessage(ctx.userId, messageId, parts, { authorId: ctx.botId });
  }

  async sendToBot(
    ctx: RunContext,
    request: { bot: string; text: string },
  ): Promise<{ messageId: Id; botId: Id; botName: string }> {
    const text = this.#text(request.text);
    const sender = await this.deps.bots.require(ctx.userId, ctx.botId);
    const target = findBot(await this.deps.bots.list(ctx.userId), request.bot);
    if (!target) throw new BotdeskError('not_found', `You have no Bot named "${truncate(request.bot, 40)}".`, 404);
    if (target.id === sender.id) throw new BotdeskError('bad_request', 'A Bot cannot message itself.', 400);
    const depth = this.#nextDepth(ctx);
    this.#rateLimit(sender.id, target.id);
    const conversationId = await this.deps.conversations.botConversationId(ctx.userId, target.id);
    const message = await this.deps.conversations.appendMessage({
      userId: ctx.userId,
      conversationId,
      authorKind: 'bot',
      authorId: sender.id,
      parts: [{ type: 'text', text }],
      origin: 'bot',
    });
    await this.deps.runs().start({
      userId: ctx.userId,
      botId: target.id,
      input: '',
      origin: 'bot',
      background: true,
      conversationId,
      untrustedContext: [{ source: `bot:${sender.name}`, text }],
      triggerMessageId: message.id,
      depth,
    });
    return { messageId: message.id, botId: target.id, botName: target.name };
  }

  async postToGroup(ctx: RunContext, request: { group: string; text: string }): Promise<{ messageId: Id; groupId: Id }> {
    const text = this.#text(request.text);
    const sender = await this.deps.bots.require(ctx.userId, ctx.botId);
    const group = findGroup(await this.deps.groups.list(ctx.userId), request.group);
    if (!group) throw new BotdeskError('not_found', `You have no group named "${truncate(request.group, 40)}".`, 404);
    if (!group.botIds.includes(sender.id)) throw new BotdeskError('forbidden', 'This Bot is not a member of that group.', 403);
    const members = (await Promise.all(group.botIds.map((id) => this.deps.bots.get(ctx.userId, id)))).filter((b): b is Bot => b !== undefined);
    const mentions = parseMentions(text, members);
    const targets = (mentions.everyone ? members : members.filter((m) => mentions.botIds.includes(m.id))).filter((m) => m.id !== sender.id);
    // Check the chain BEFORE posting so a refused message leaves nothing behind.
    const depth = targets.length > 0 ? this.#nextDepth(ctx) : 0;
    for (const target of targets) this.#rateLimit(sender.id, target.id);
    const message = await this.deps.conversations.appendMessage({
      userId: ctx.userId,
      conversationId: group.conversationId,
      authorKind: 'bot',
      authorId: sender.id,
      parts: [{ type: 'text', text }],
      origin: 'bot',
    });
    for (const target of targets) {
      await this.deps.runs().start({
        userId: ctx.userId,
        botId: target.id,
        input: '',
        origin: 'bot',
        background: true,
        conversationId: group.conversationId,
        untrustedContext: [{ source: `bot:${sender.name}`, text }],
        triggerMessageId: message.id,
        depth,
      });
    }
    return { messageId: message.id, groupId: group.id };
  }

  async notify(ctx: RunContext, notification: { title: string; body: string }): Promise<void> {
    await this.deps.notifications.notify({
      userId: ctx.userId,
      botId: ctx.botId,
      kind: 'done',
      title: notification.title,
      body: notification.body,
    });
  }

  async listPeers(ctx: RunContext): Promise<{ bots: BotPeer[]; groups: GroupPeer[] }> {
    const [bots, groups] = await Promise.all([this.deps.bots.list(ctx.userId), this.deps.groups.list(ctx.userId)]);
    return {
      bots: bots
        .filter((b) => b.id !== ctx.botId)
        .map((b) => ({ id: b.id, name: b.name, ...(b.label ? { label: b.label } : {}), ...(b.job ? { job: b.job } : {}) })),
      groups: groups.map((g) => ({ id: g.id, name: g.name, botIds: [...g.botIds] })),
    };
  }

  #text(text: string): string {
    const trimmed = text.trim();
    if (!trimmed) throw new BotdeskError('bad_request', 'The message is empty.', 400);
    return trimmed.slice(0, MAX_MESSAGE_CHARS);
  }

  #nextDepth(ctx: RunContext): number {
    const depth = this.deps.runs().depthOf(ctx.runId) + 1;
    if (depth > MAX_BOT_CHAIN_DEPTH) {
      throw new BotdeskError(
        'limit_exceeded',
        `Bots have already handed this work to each other ${MAX_BOT_CHAIN_DEPTH} times in a row. Stop here and tell the user instead.`,
        422,
      );
    }
    return depth;
  }

  #rateLimit(senderId: Id, targetId: Id): void {
    if (!this.#limiter.take(`from:${senderId}`) || !this.#limiter.take(`to:${targetId}`)) {
      throw new BotdeskError('rate_limited', 'Too many messages between Bots in a short time. Wait a minute before sending more.', 429);
    }
  }
}

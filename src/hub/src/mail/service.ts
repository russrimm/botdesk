import {
  BotdeskError,
  LIMITS,
  newId,
  type Draft,
  type Id,
  type MailAddress,
  type MailMessage,
} from '@botdesk/shared';
import type { MailSearchQuery } from '@botdesk/agent';
import type { HubContext } from '../context';
import type { MailService } from '../services/types';
import { artifactService, audit, getBot, publish } from '../ports/features/core-services';
import {
  addressOf,
  isoAt,
  Mutex,
  oneLine,
  sha256Hex,
  stripControlChars,
  systemNow,
  truncate,
  type Now,
} from '../ports/features/util';
import { formatAddress, nameProblem, normalizeName, parseRecipient } from './address';
import { planAttachments, safeFileName, type DroppedAttachment } from './attachments';
import { bouncedRecipients, isUnsubscribeRequest } from './learn';
import type { InboundMail, InboundSink, MailProvider, OutboundMail } from './provider';

export const MAIL_COLLECTIONS = {
  addresses: 'mail_addresses',
  tombstones: 'mail_tombstones',
  messages: 'mail_messages',
  drafts: 'mail_drafts',
  suppressions: 'mail_suppressions',
} as const;

const MAX_TEXT_CHARS = 200_000;
const MAX_SUBJECT_CHARS = 500;
const MAX_DRAFT_BODY = 100_000;
const SEND_LOCK_MS = 2 * 60_000;

interface AddressDoc extends MailAddress {
  id: string;
  name: string;
  createdAt: string;
}

interface TombstoneDoc {
  id: string;
  name: string;
  formerUserId: Id;
  releasedAt: string;
  createdAt: string;
}

/** Stored message: the public `MailMessage` plus bookkeeping that never leaves the hub. */
interface MessageDoc extends MailMessage {
  createdAt: string;
  /** Hash of (user, Message-ID) so a re-delivered copy is ignored. */
  messageKey?: string;
  /** The body and attachments were withheld because the sender could not be authenticated. */
  withheld?: boolean;
  dropped?: DroppedAttachment[];
}

interface DraftDoc extends Draft {
  sendingSince?: string;
}

interface SuppressionDoc {
  id: string;
  userId: Id;
  address: string;
  reason: 'bounce' | 'unsubscribe' | 'manual';
  createdAt: string;
}

export interface EmailHandlerArgs {
  userId: Id;
  /** The stored (public) message. For unauthenticated mail its text is empty. */
  message: MailMessage;
  /** The text as received; held in memory only, never persisted for unauthenticated mail. */
  content: { text: string; authenticated: boolean };
}

export type EmailHandler = (args: EmailHandlerArgs) => Promise<void>;

export interface OutgoingMessage {
  userId: Id;
  botId: Id;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  attachments?: Draft['attachments'];
}

export interface MailServiceOptions {
  provider: MailProvider;
  /** Mail domain (`MAIL_DOMAIN`). */
  domain: string;
  now?: Now;
}

/** Shown instead of the body of mail whose sender could not be verified (the body itself is never stored). */
export const WITHHELD_TEXT =
  '[The text of this message is not shown because the sender could not be verified.]';

const publicMessage = (doc: MessageDoc): MailMessage => ({
  id: doc.id,
  userId: doc.userId,
  direction: doc.direction,
  from: doc.from,
  to: doc.to,
  cc: doc.cc,
  subject: doc.subject,
  text: doc.withheld ? WITHHELD_TEXT : doc.text,
  ...(doc.alias ? { alias: doc.alias } : {}),
  authentication: doc.authentication,
  attachments: doc.attachments,
  receivedAt: doc.receivedAt,
});

const publicDraft = (doc: DraftDoc): Draft => ({
  id: doc.id,
  userId: doc.userId,
  botId: doc.botId,
  kind: doc.kind,
  to: doc.to,
  cc: doc.cc,
  subject: doc.subject,
  body: doc.body,
  attachments: doc.attachments,
  status: doc.status,
  origin: doc.origin,
  createdAt: doc.createdAt,
});

const publicAddress = (doc: AddressDoc): MailAddress => ({
  userId: doc.userId,
  address: doc.address,
  claimedAt: doc.claimedAt,
});

const cleanLine = (value: string, max: number): string =>
  truncate(stripControlChars(value, ' ').replace(/ {2,}/g, ' ').trim(), max);

function artifactIdOf(url: string): string | undefined {
  try {
    return new URL(url, 'http://hub.invalid').pathname.split('/').filter(Boolean).pop();
  } catch {
    return undefined;
  }
}

export class MailServiceImpl implements MailService, InboundSink {
  readonly #ctx: HubContext;
  readonly #provider: MailProvider;
  readonly #domain: string;
  readonly #now: Now;
  readonly #claimLock = new Mutex();
  readonly #sending = new Set<Id>();
  #emailHandler?: EmailHandler;

  constructor(ctx: HubContext, options: MailServiceOptions) {
    this.#ctx = ctx;
    this.#provider = options.provider;
    this.#domain = options.domain.toLowerCase();
    this.#now = options.now ?? systemNow;
  }

  get domain(): string {
    return this.#domain;
  }

  get provider(): MailProvider {
    return this.#provider;
  }

  /** Routines register here to receive inbound mail for their email triggers. */
  setEmailHandler(handler: EmailHandler | undefined): void {
    this.#emailHandler = handler;
  }

  async start(): Promise<void> {
    await this.#provider.start(this);
  }

  async stop(): Promise<void> {
    await this.#provider.stop();
  }

  // --- address --------------------------------------------------------------

  async getAddress(userId: Id): Promise<MailAddress | null> {
    const [doc] = await this.#ctx.store.list<AddressDoc>(MAIL_COLLECTIONS.addresses, {
      userId,
      limit: 1,
    });
    return doc ? publicAddress(doc) : null;
  }

  async claimAddress(userId: Id, rawName: string): Promise<MailAddress> {
    const problem = nameProblem(rawName);
    if (problem) throw new BotdeskError('bad_request', problem, 400);
    const name = normalizeName(rawName);
    return this.#claimLock.run(async () => {
      const store = this.#ctx.store;
      const existing = await this.getAddress(userId);
      if (existing) {
        throw new BotdeskError(
          'conflict',
          `You already have the address ${existing.address}. There is one address per user.`,
          409,
        );
      }
      if (await store.get(MAIL_COLLECTIONS.tombstones, name)) {
        throw new BotdeskError(
          'conflict',
          `"${name}" was used before and cannot be issued again. Pick another name.`,
          409,
        );
      }
      if (await store.get(MAIL_COLLECTIONS.addresses, name)) {
        throw new BotdeskError('conflict', `"${name}" is already taken. Pick another name.`, 409);
      }
      const at = isoAt(this.#now());
      const doc: AddressDoc = {
        id: name,
        name,
        userId,
        address: formatAddress(name, this.#domain),
        claimedAt: at,
        createdAt: at,
      };
      await store.put(MAIL_COLLECTIONS.addresses, doc);
      // The store has no compare-and-set: re-read so a concurrent claim from another replica cannot go unnoticed.
      const stored = await store.get<AddressDoc>(MAIL_COLLECTIONS.addresses, name);
      if (stored?.userId !== userId) {
        throw new BotdeskError('conflict', `"${name}" is already taken. Pick another name.`, 409);
      }
      await audit(this.#ctx, userId, 'mail.address.claimed', { name });
      return publicAddress(doc);
    });
  }

  /** Release a user's address. The name is tombstoned and is never issued again (to anyone). */
  async releaseAddress(userId: Id): Promise<void> {
    const [doc] = await this.#ctx.store.list<AddressDoc>(MAIL_COLLECTIONS.addresses, {
      userId,
      limit: 1,
    });
    if (!doc) return;
    const at = isoAt(this.#now());
    await this.#ctx.store.put<TombstoneDoc>(MAIL_COLLECTIONS.tombstones, {
      id: doc.name,
      name: doc.name,
      formerUserId: userId,
      releasedAt: at,
      createdAt: at,
    });
    await this.#ctx.store.delete(MAIL_COLLECTIONS.addresses, doc.id);
    await audit(this.#ctx, userId, 'mail.address.released', { name: doc.name });
  }

  async isKnownRecipient(address: string): Promise<boolean> {
    const parsed = parseRecipient(address, this.#domain);
    return parsed
      ? (await this.#ctx.store.get(MAIL_COLLECTIONS.addresses, parsed.name)) !== undefined
      : false;
  }

  // --- inbound --------------------------------------------------------------

  async receive(mail: InboundMail): Promise<MailMessage[]> {
    const targets = new Map<Id, { alias?: string }>();
    for (const recipient of mail.recipients) {
      const parsed = parseRecipient(recipient, this.#domain);
      if (!parsed) continue;
      const doc = await this.#ctx.store.get<AddressDoc>(MAIL_COLLECTIONS.addresses, parsed.name);
      if (!doc) continue;
      const known = targets.get(doc.userId);
      if (!known || (!known.alias && parsed.alias))
        targets.set(doc.userId, { ...(parsed.alias ? { alias: parsed.alias } : {}) });
    }
    const delivered: MailMessage[] = [];
    for (const [userId, target] of targets)
      delivered.push(await this.#deliver(userId, target.alias, mail));
    return delivered;
  }

  async #deliver(userId: Id, alias: string | undefined, mail: InboundMail): Promise<MailMessage> {
    const store = this.#ctx.store;
    const messageKey = mail.messageId ? sha256Hex(`${userId}\n${mail.messageId}`) : undefined;
    if (messageKey) {
      const [seen] = await store.list<MessageDoc>(MAIL_COLLECTIONS.messages, {
        userId,
        where: { messageKey },
        limit: 1,
      });
      if (seen) return publicMessage(seen);
    }
    const authenticated = mail.authentication.passed;
    const text = truncate(mail.text, MAX_TEXT_CHARS);
    const attachments: MailMessage['attachments'] = [];
    let dropped: DroppedAttachment[] = [];
    if (authenticated) {
      const plan = planAttachments(mail.attachments);
      dropped = plan.dropped;
      const artifacts = artifactService(this.#ctx);
      for (const attachment of plan.accepted) {
        const saved = await artifacts.save(
          userId,
          attachment.data,
          attachment.mime,
          attachment.name,
        );
        attachments.push({
          name: attachment.name,
          mime: attachment.mime,
          size: attachment.data.length,
          url: saved.url,
        });
      }
    }
    const receivedAt =
      mail.receivedAt && !Number.isNaN(Date.parse(mail.receivedAt))
        ? new Date(mail.receivedAt).toISOString()
        : isoAt(this.#now());
    const doc: MessageDoc = {
      id: newId('mail'),
      userId,
      direction: 'in',
      from: cleanLine(mail.from, 320),
      to: mail.to.map((a) => cleanLine(a, 320)).slice(0, LIMITS.mail.maxRecipients),
      cc: mail.cc.map((a) => cleanLine(a, 320)).slice(0, LIMITS.mail.maxRecipients),
      subject: cleanLine(mail.subject, MAX_SUBJECT_CHARS),
      // Mail that cannot be authenticated is stored without its body and attachments.
      text: authenticated ? text : '',
      ...(alias ? { alias } : {}),
      authentication: {
        passed: authenticated,
        ...(mail.authentication.details
          ? { details: cleanLine(mail.authentication.details, 200) }
          : {}),
      },
      attachments,
      receivedAt,
      createdAt: receivedAt,
      ...(messageKey ? { messageKey } : {}),
      ...(authenticated ? {} : { withheld: true }),
      ...(dropped.length > 0 ? { dropped } : {}),
    };
    await store.put(MAIL_COLLECTIONS.messages, doc);
    const message = publicMessage(doc);
    publish(this.#ctx, userId, { type: 'mail.received', message });
    await audit(this.#ctx, userId, 'mail.received', {
      authenticated,
      attachments: attachments.length,
      droppedAttachments: dropped.length,
      ...(alias ? { alias } : {}),
    });
    if (authenticated) await this.#learn(userId, doc);
    if (this.#emailHandler) {
      try {
        await this.#emailHandler({ userId, message, content: { text, authenticated } });
      } catch (err) {
        this.#ctx.log.warn({ err: (err as Error).message }, 'email trigger handling failed');
      }
    }
    return message;
  }

  /** Bounces and "unsubscribe" replies feed the suppression list (authenticated mail only). */
  async #learn(userId: Id, doc: MessageDoc): Promise<void> {
    const sender = addressOf(doc.from);
    const fromOwnDomain = (address: string): boolean => address.endsWith(`@${this.#domain}`);
    for (const address of bouncedRecipients(doc.from, doc.subject, doc.text)) {
      if (!fromOwnDomain(address)) await this.suppress(userId, address, 'bounce');
    }
    if (sender && !fromOwnDomain(sender) && isUnsubscribeRequest(doc.subject, doc.text)) {
      await this.suppress(userId, sender, 'unsubscribe');
    }
  }

  // --- suppression ----------------------------------------------------------

  async suppress(userId: Id, rawAddress: string, reason: SuppressionDoc['reason']): Promise<void> {
    const address = addressOf(rawAddress);
    if (!address) return;
    await this.#ctx.store.put<SuppressionDoc>(MAIL_COLLECTIONS.suppressions, {
      id: `${userId}:${address}`,
      userId,
      address,
      reason,
      createdAt: isoAt(this.#now()),
    });
    await audit(this.#ctx, userId, 'mail.suppressed', { reason });
  }

  async suppressedAmong(userId: Id, addresses: string[]): Promise<string[]> {
    const rows = await this.#ctx.store.list<SuppressionDoc>(MAIL_COLLECTIONS.suppressions, {
      userId,
      limit: 5000,
    });
    const set = new Set(rows.map((r) => r.address));
    return addresses.filter((a) => set.has(a));
  }

  async unsuppress(userId: Id, rawAddress: string): Promise<boolean> {
    const address = addressOf(rawAddress);
    return address
      ? this.#ctx.store.delete(MAIL_COLLECTIONS.suppressions, `${userId}:${address}`)
      : false;
  }

  // --- reading --------------------------------------------------------------

  async listMessages(userId: Id, limit = 50): Promise<MailMessage[]> {
    const docs = await this.#ctx.store.list<MessageDoc>(MAIL_COLLECTIONS.messages, {
      userId,
      orderBy: { field: 'receivedAt', dir: 'desc' },
      limit: Math.min(200, Math.max(1, Math.floor(limit))),
    });
    return docs.map(publicMessage);
  }

  async searchMessages(userId: Id, query: MailSearchQuery = {}): Promise<MailMessage[]> {
    const docs = await this.#ctx.store.list<MessageDoc>(MAIL_COLLECTIONS.messages, {
      userId,
      orderBy: { field: 'receivedAt', dir: 'desc' },
      limit: 500,
    });
    const terms = (query.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const from = query.from?.toLowerCase();
    const subject = query.subject?.toLowerCase();
    const since = query.since ? Date.parse(query.since) : Number.NaN;
    const limit = Math.min(50, Math.max(1, Math.floor(query.limit ?? 10)));
    return docs
      .filter((doc) => {
        if (!Number.isNaN(since) && Date.parse(doc.receivedAt) <= since) return false;
        if (from && !doc.from.toLowerCase().includes(from)) return false;
        if (subject && !doc.subject.toLowerCase().includes(subject)) return false;
        const haystack = `${doc.subject}\n${doc.from}\n${doc.text}`.toLowerCase();
        return terms.every((t) => haystack.includes(t));
      })
      .slice(0, limit)
      .map(publicMessage);
  }

  async search(userId: Id, query: string, limit?: number): Promise<MailMessage[]> {
    return this.searchMessages(userId, { text: query, ...(limit ? { limit } : {}) });
  }

  async read(userId: Id, messageId: Id): Promise<MailMessage | undefined> {
    const doc = await this.#ctx.store.get<MessageDoc>(MAIL_COLLECTIONS.messages, messageId);
    return doc && doc.userId === userId ? publicMessage(doc) : undefined;
  }

  // --- drafts ---------------------------------------------------------------

  #recipients(
    to: readonly string[],
    cc: readonly string[],
    requireTo: boolean,
  ): { to: string[]; cc: string[] } {
    const normalize = (list: readonly string[]): string[] => {
      const out: string[] = [];
      for (const raw of list) {
        const address = addressOf(raw);
        if (!address)
          throw new BotdeskError(
            'bad_request',
            `"${oneLine(raw, 60)}" is not a valid email address.`,
            400,
          );
        if (!out.includes(address)) out.push(address);
      }
      return out;
    };
    const toList = normalize(to);
    const ccList = normalize(cc).filter((a) => !toList.includes(a));
    if (requireTo && toList.length === 0)
      throw new BotdeskError('bad_request', 'At least one recipient is required.', 400);
    if (toList.length + ccList.length > LIMITS.mail.maxRecipients) {
      throw new BotdeskError(
        'limit_exceeded',
        `At most ${LIMITS.mail.maxRecipients} recipients are allowed.`,
        400,
      );
    }
    return { to: toList, cc: ccList };
  }

  #checkAttachments(attachments: Draft['attachments']): void {
    if (attachments.length > LIMITS.mail.maxAttachments) {
      throw new BotdeskError(
        'limit_exceeded',
        `At most ${LIMITS.mail.maxAttachments} attachments are allowed.`,
        400,
      );
    }
    let total = 0;
    for (const attachment of attachments) {
      if (attachment.size > LIMITS.mail.maxAttachmentBytes) {
        throw new BotdeskError(
          'limit_exceeded',
          `"${attachment.name}" is larger than ${LIMITS.mail.maxAttachmentBytes / 1024 / 1024} MB.`,
          400,
        );
      }
      total += attachment.size;
    }
    if (total > LIMITS.mail.maxTotalAttachmentBytes) {
      throw new BotdeskError(
        'limit_exceeded',
        `Attachments may total at most ${LIMITS.mail.maxTotalAttachmentBytes / 1024 / 1024} MB.`,
        400,
      );
    }
  }

  #checkContent(subject: string, body: string): void {
    if (!subject.trim()) throw new BotdeskError('bad_request', 'A subject is required.', 400);
    if (subject.length > MAX_SUBJECT_CHARS)
      throw new BotdeskError('bad_request', 'The subject is too long.', 400);
    if (body.length > MAX_DRAFT_BODY)
      throw new BotdeskError('bad_request', 'The message body is too long.', 400);
  }

  /** Save a draft. Nothing is sent: mail written by a bot always waits here until a human presses Send. */
  async createDraft(args: {
    userId: Id;
    botId: Id;
    kind: Draft['kind'];
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    origin: Draft['origin'];
    attachments?: Draft['attachments'];
  }): Promise<Draft> {
    const { to, cc } = this.#recipients(args.to, args.cc ?? [], args.kind === 'email');
    this.#checkContent(args.subject, args.body);
    const attachments = args.attachments ?? [];
    this.#checkAttachments(attachments);
    const doc: DraftDoc = {
      id: newId('drf'),
      userId: args.userId,
      botId: args.botId,
      kind: args.kind,
      to,
      cc,
      subject: cleanLine(args.subject, MAX_SUBJECT_CHARS),
      body: args.body,
      attachments,
      status: 'pending',
      origin: args.origin,
      createdAt: isoAt(this.#now()),
    };
    await this.#ctx.store.put(MAIL_COLLECTIONS.drafts, doc);
    const draft = publicDraft(doc);
    publish(this.#ctx, args.userId, { type: 'draft.updated', draft });
    await audit(
      this.#ctx,
      args.userId,
      'mail.draft.created',
      { origin: args.origin, recipients: to.length + cc.length },
      args.botId,
    );
    return draft;
  }

  async listDrafts(userId: Id, status?: Draft['status']): Promise<Draft[]> {
    const docs = await this.#ctx.store.list<DraftDoc>(MAIL_COLLECTIONS.drafts, {
      userId,
      ...(status ? { where: { status } } : {}),
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 200,
    });
    return docs.map(publicDraft);
  }

  async #draftDoc(userId: Id, draftId: Id): Promise<DraftDoc> {
    const doc = await this.#ctx.store.get<DraftDoc>(MAIL_COLLECTIONS.drafts, draftId);
    if (!doc || doc.userId !== userId) throw new BotdeskError('not_found', 'Draft not found', 404);
    return doc;
  }

  async getDraft(userId: Id, draftId: Id): Promise<Draft> {
    return publicDraft(await this.#draftDoc(userId, draftId));
  }

  async updateDraft(
    userId: Id,
    draftId: Id,
    patch: Partial<Pick<Draft, 'to' | 'cc' | 'subject' | 'body'>>,
  ): Promise<Draft> {
    const doc = await this.#draftDoc(userId, draftId);
    if (doc.status !== 'pending')
      throw new BotdeskError('conflict', `This draft was already ${doc.status}.`, 409);
    const { to, cc } = this.#recipients(
      patch.to ?? doc.to,
      patch.cc ?? doc.cc,
      doc.kind === 'email',
    );
    const subject = patch.subject ?? doc.subject;
    const body = patch.body ?? doc.body;
    this.#checkContent(subject, body);
    const next: DraftDoc = { ...doc, to, cc, subject: cleanLine(subject, MAX_SUBJECT_CHARS), body };
    await this.#ctx.store.put(MAIL_COLLECTIONS.drafts, next);
    const draft = publicDraft(next);
    publish(this.#ctx, userId, { type: 'draft.updated', draft });
    return draft;
  }

  async discardDraft(userId: Id, draftId: Id): Promise<Draft> {
    const doc = await this.#draftDoc(userId, draftId);
    if (doc.status !== 'pending')
      throw new BotdeskError('conflict', `This draft was already ${doc.status}.`, 409);
    const next: DraftDoc = { ...doc, status: 'discarded' };
    await this.#ctx.store.put(MAIL_COLLECTIONS.drafts, next);
    const draft = publicDraft(next);
    publish(this.#ctx, userId, { type: 'draft.updated', draft });
    await audit(this.#ctx, userId, 'mail.draft.discarded', {}, doc.botId);
    return draft;
  }

  /** The human pressed Send: the only path by which a draft written by a routine or incoming mail leaves the hub. */
  async sendDraft(userId: Id, draftId: Id): Promise<Draft> {
    const doc = await this.#draftDoc(userId, draftId);
    if (doc.status !== 'pending')
      throw new BotdeskError('conflict', `This draft was already ${doc.status}.`, 409);
    if (doc.kind !== 'email')
      throw new BotdeskError('bad_request', 'Only email drafts can be sent from here.', 400);
    const lockedAt = doc.sendingSince ? Date.parse(doc.sendingSince) : 0;
    if (this.#sending.has(doc.id) || this.#now() - lockedAt < SEND_LOCK_MS) {
      throw new BotdeskError('conflict', 'This draft is already being sent.', 409);
    }
    this.#sending.add(doc.id);
    await this.#ctx.store.put(MAIL_COLLECTIONS.drafts, {
      ...doc,
      sendingSince: isoAt(this.#now()),
    });
    try {
      await this.#send({
        userId,
        botId: doc.botId,
        to: doc.to,
        cc: doc.cc,
        subject: doc.subject,
        body: doc.body,
        attachments: doc.attachments,
      });
    } catch (err) {
      const { sendingSince: _unlock, ...unlocked } = doc;
      await this.#ctx.store.put(MAIL_COLLECTIONS.drafts, unlocked);
      throw err;
    } finally {
      this.#sending.delete(doc.id);
    }
    const { sendingSince: _done, ...rest } = doc;
    const sent: DraftDoc = { ...rest, status: 'sent' };
    await this.#ctx.store.put(MAIL_COLLECTIONS.drafts, sent);
    const draft = publicDraft(sent);
    publish(this.#ctx, userId, { type: 'draft.updated', draft });
    await audit(
      this.#ctx,
      userId,
      'mail.draft.sent',
      { recipients: doc.to.length + doc.cc.length },
      doc.botId,
    );
    return draft;
  }

  /**
   * Send an email right now (no draft). Only for foreground work of a bot that is allowed to send; the agent port enforces
   * that policy, and this method still enforces recipient, attachment and suppression limits.
   */
  async sendMessage(args: OutgoingMessage): Promise<{ messageId: Id }> {
    return this.#send(args);
  }

  async #send(args: OutgoingMessage): Promise<{ messageId: Id }> {
    const { to, cc } = this.#recipients(args.to, args.cc ?? [], true);
    this.#checkContent(args.subject, args.body);
    const attachments = args.attachments ?? [];
    this.#checkAttachments(attachments);
    const address = await this.getAddress(args.userId);
    if (!address)
      throw new BotdeskError('conflict', 'Claim a bot email address before sending mail.', 409);
    const suppressed = await this.suppressedAmong(args.userId, [...to, ...cc]);
    if (suppressed.length > 0) {
      throw new BotdeskError(
        'policy_denied',
        `Not sent: ${suppressed.join(', ')} asked not to be emailed or bounced earlier. Remove ${suppressed.length === 1 ? 'that address' : 'those addresses'} and send again.`,
        403,
      );
    }
    const files = [];
    for (const attachment of attachments) {
      const id = artifactIdOf(attachment.url);
      const file = id ? await artifactService(this.#ctx).read(args.userId, id) : undefined;
      if (!file)
        throw new BotdeskError(
          'bad_request',
          `The attachment "${attachment.name}" is no longer available.`,
          400,
        );
      files.push({ name: safeFileName(attachment.name), mime: attachment.mime, data: file.bytes });
    }
    const bot = await getBot(this.#ctx, args.userId, args.botId);
    const outbound: OutboundMail = {
      from: address.address,
      ...(bot?.name ? { fromName: bot.name } : {}),
      to,
      cc,
      subject: cleanLine(args.subject, MAX_SUBJECT_CHARS),
      text: args.body,
      attachments: files,
    };
    try {
      await this.#provider.send(outbound);
    } catch (err) {
      if (err instanceof BotdeskError) throw err;
      throw new BotdeskError(
        'internal',
        'The mail provider could not send the message. Try again later.',
        502,
      );
    }
    const at = isoAt(this.#now());
    const doc: MessageDoc = {
      id: newId('mail'),
      userId: args.userId,
      direction: 'out',
      from: address.address,
      to,
      cc,
      subject: outbound.subject,
      text: args.body,
      authentication: { passed: true },
      attachments,
      receivedAt: at,
      createdAt: at,
    };
    await this.#ctx.store.put(MAIL_COLLECTIONS.messages, doc);
    await audit(
      this.#ctx,
      args.userId,
      'mail.sent',
      { recipients: to.length + cc.length, attachments: attachments.length },
      args.botId,
    );
    return { messageId: doc.id };
  }
}

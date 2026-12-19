import { z } from 'zod';
import {
  BotdeskError,
  LIMITS,
  type Bot,
  type Id,
  type MessagePart,
  type SendMessageRequest,
} from '@botdesk/shared';
import type { HubContext } from '../context';
import { safeAudit } from '../services/audit';
import { respondersFor } from '../services/messaging';
import { core } from '../services/registry';
import { errorText } from '../util/async';
import { parseLimit } from '../util/docs';
import type { RouteTable } from './define';
import { IdSchema } from './schemas';

const MAX_TEXT_CHARS = 20_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const SendMessageSchema: z.ZodType<SendMessageRequest> = z.object({
  text: z.string().max(MAX_TEXT_CHARS),
  attachments: z
    .array(
      z.object({
        name: z.string().min(1).max(255),
        mime: z.string().max(200),
        dataBase64: z.string(),
      }),
    )
    .max(LIMITS.mail.maxAttachments + 5)
    .optional(),
  replyToId: IdSchema.optional(),
});

const GroupInputSchema: z.ZodType<{ name: string; botIds: Id[] }> = z.object({
  name: z.string().min(1).max(200),
  botIds: z.array(IdSchema).max(100),
});
const GroupPatchSchema: z.ZodType<{ name?: string; botIds?: Id[] }> = z.object({
  name: z.string().min(1).max(200).optional(),
  botIds: z.array(IdSchema).max(100).optional(),
});

/** Room for the largest attachment total as base64 plus the message text. Everything else keeps the 1 MiB default. */
const MESSAGE_BODY_LIMIT = Math.ceil((LIMITS.mail.maxTotalAttachmentBytes * 4) / 3) + 2 * 1024 * 1024;

interface PreparedMessage {
  text: string;
  parts: MessagePart[];
  attachments: { name: string; mime: string; url: string; size: number }[];
}

/** Validates the text and attachments of a user message and stores the files as per-user artifacts. */
async function prepareMessage(hub: HubContext, userId: Id, request: SendMessageRequest): Promise<PreparedMessage> {
  const text = request.text.trim();
  const incoming = request.attachments ?? [];
  if (!text && incoming.length === 0) throw new BotdeskError('bad_request', 'Write a message or attach a file.', 400);
  if (incoming.length > LIMITS.mail.maxAttachments) {
    throw new BotdeskError('limit_exceeded', `You can attach up to ${LIMITS.mail.maxAttachments} files.`, 422);
  }
  const files: { name: string; mime: string; bytes: Buffer }[] = [];
  let total = 0;
  for (const file of incoming) {
    // Reject by length first so an oversized payload is never decoded.
    if (file.dataBase64.length > Math.ceil((LIMITS.mail.maxAttachmentBytes * 4) / 3) + 8) {
      throw new BotdeskError('limit_exceeded', `${file.name} is larger than ${LIMITS.mail.maxAttachmentBytes / (1024 * 1024)} MB.`, 422);
    }
    const clean = file.dataBase64.replace(/\s+/g, '');
    if (!BASE64.test(clean)) throw new BotdeskError('bad_request', `${file.name} is not valid base64 data.`, 400);
    const bytes = Buffer.from(clean, 'base64');
    if (bytes.length > LIMITS.mail.maxAttachmentBytes) {
      throw new BotdeskError('limit_exceeded', `${file.name} is larger than ${LIMITS.mail.maxAttachmentBytes / (1024 * 1024)} MB.`, 422);
    }
    total += bytes.length;
    if (total > LIMITS.mail.maxTotalAttachmentBytes) {
      throw new BotdeskError('limit_exceeded', `Attachments can total at most ${LIMITS.mail.maxTotalAttachmentBytes / (1024 * 1024)} MB.`, 422);
    }
    files.push({ name: file.name, mime: file.mime, bytes });
  }
  const parts: MessagePart[] = text ? [{ type: 'text', text }] : [];
  const attachments: PreparedMessage['attachments'] = [];
  for (const file of files) {
    const saved = await core(hub).artifacts.save(userId, file.bytes, file.mime, file.name);
    const attachment = { name: file.name, mime: file.mime || 'application/octet-stream', url: saved.url, size: file.bytes.length };
    attachments.push(attachment);
    parts.push({ type: 'attachment', ...attachment });
  }
  return { text, parts, attachments };
}

async function checkReplyTo(hub: HubContext, userId: Id, conversationId: Id, replyToId: Id | undefined): Promise<void> {
  if (!replyToId) return;
  const target = await core(hub).conversations.getMessage(userId, replyToId).catch(() => undefined);
  if (!target || target.conversationId !== conversationId) {
    throw new BotdeskError('bad_request', 'The message you are replying to is not in this conversation.', 400);
  }
}

/** Messages, reactions, stop, and group chats with `@mentions`. */
export function conversationRoutes(): RouteTable {
  return {
    'GET /api/bots/:botId/messages': {
      handler: async ({ hub, user, params, query }) => {
        const s = core(hub);
        const bot = await s.bots.require(user.id, params['botId'] as string);
        const conversationId = await s.conversations.botConversationId(user.id, bot.id);
        return s.conversations.page(user.id, conversationId, {
          ...(query.before ? { before: query.before } : {}),
          limit: parseLimit(query.limit, 50, 200),
        });
      },
    },
    'POST /api/bots/:botId/messages': {
      body: SendMessageSchema,
      bodyLimit: MESSAGE_BODY_LIMIT,
      handler: async ({ hub, user, params, body, req }) => {
        const s = core(hub);
        const bot = await s.bots.require(user.id, params['botId'] as string);
        const { chatMode } = z.object({ chatMode: z.enum(['fast', 'agent']).optional() }).parse(req.body);
        if (chatMode === 'fast') {
          if (!hub.config.chat.enabled || hub.config.modelMode !== 'foundry' || !hub.config.foundryEndpoint) {
            throw new BotdeskError('model_error', 'Fast chat is not configured on this hub.', 503);
          }
          if (body.attachments?.length) throw new BotdeskError('bad_request', 'Use Computer agent for attachments.', 400);
        }
        const conversationId = await s.conversations.botConversationId(user.id, bot.id);
        await checkReplyTo(hub, user.id, conversationId, body.replyToId);
        const prepared = await prepareMessage(hub, user.id, body);
        const message = await s.conversations.appendMessage({
          userId: user.id,
          conversationId,
          authorKind: 'user',
          authorId: user.id,
          parts: prepared.parts,
          origin: 'user',
          ...(body.replyToId ? { replyToId: body.replyToId } : {}),
        });
        void safeAudit(s.audit, user.id, 'message.sent', { botId: bot.id, chars: prepared.text.length, attachments: prepared.attachments.length }, bot.id);
        // The reply is a run. A message sent while the bot is working redirects it (the run service aborts the current run).
        void s.runs
          .start({
            userId: user.id,
            botId: bot.id,
            input: prepared.text,
            origin: 'user',
            background: false,
            conversationId,
            triggerMessageId: message.id,
            ...(chatMode ? { chatMode } : {}),
            ...(prepared.attachments.length ? { attachments: prepared.attachments } : {}),
          })
          .catch((error: unknown) => hub.log.warn({ err: errorText(error), botId: bot.id }, 'could not start a run'));
        return { message };
      },
    },
    'POST /api/bots/:botId/stop': {
      handler: async ({ hub, user, params }) => {
        const s = core(hub);
        const bot = await s.bots.require(user.id, params['botId'] as string);
        await s.runs.stop(user.id, bot.id);
        void safeAudit(s.audit, user.id, 'run.stop_requested', { botId: bot.id }, bot.id);
        return { ok: true as const };
      },
    },
    'POST /api/messages/:messageId/reactions': {
      body: z.object({ emoji: z.string().min(1).max(32) }),
      handler: async ({ hub, user, params, body }) => ({
        message: await core(hub).conversations.react(user.id, params['messageId'] as string, body.emoji),
      }),
    },

    'GET /api/groups': {
      handler: async ({ hub, user }) => ({ groups: await core(hub).groups.list(user.id) }),
    },
    'POST /api/groups': {
      body: GroupInputSchema,
      handler: async ({ hub, user, body }) => ({ group: await core(hub).groups.create(user.id, body) }),
    },
    'PATCH /api/groups/:groupId': {
      body: GroupPatchSchema,
      handler: async ({ hub, user, params, body }) => ({
        group: await core(hub).groups.update(user.id, params['groupId'] as string, body),
      }),
    },
    'DELETE /api/groups/:groupId': {
      handler: async ({ hub, user, params }) => {
        await core(hub).groups.delete(user.id, params['groupId'] as string);
        return { ok: true as const };
      },
    },
    'GET /api/groups/:groupId/messages': {
      handler: async ({ hub, user, params, query }) => {
        const s = core(hub);
        const group = await s.groups.require(user.id, params['groupId'] as string);
        return s.conversations.page(user.id, group.conversationId, {
          ...(query.before ? { before: query.before } : {}),
          limit: parseLimit(query.limit, 50, 200),
        });
      },
    },
    'POST /api/groups/:groupId/messages': {
      body: SendMessageSchema,
      bodyLimit: MESSAGE_BODY_LIMIT,
      handler: async ({ hub, user, params, body }) => {
        const s = core(hub);
        const group = await s.groups.require(user.id, params['groupId'] as string);
        await checkReplyTo(hub, user.id, group.conversationId, body.replyToId);
        const prepared = await prepareMessage(hub, user.id, body);
        const message = await s.conversations.appendMessage({
          userId: user.id,
          conversationId: group.conversationId,
          authorKind: 'user',
          authorId: user.id,
          parts: prepared.parts,
          origin: 'user',
          ...(body.replyToId ? { replyToId: body.replyToId } : {}),
        });
        const members = (await Promise.all(group.botIds.map((id) => s.bots.get(user.id, id)))).filter((b): b is Bot => b !== undefined);
        const responders = respondersFor(prepared.text, members);
        void safeAudit(s.audit, user.id, 'message.sent', { groupId: group.id, chars: prepared.text.length, responders: responders.length });
        // `@everyone` / `@handle` decide who answers; user-originated group messages are foreground work.
        for (const bot of responders) {
          void s.runs
            .start({
              userId: user.id,
              botId: bot.id,
              input: prepared.text,
              origin: 'user',
              background: false,
              conversationId: group.conversationId,
              triggerMessageId: message.id,
              ...(prepared.attachments.length ? { attachments: prepared.attachments } : {}),
            })
            .catch((error: unknown) => hub.log.warn({ err: errorText(error), botId: bot.id }, 'could not start a run'));
        }
        return { message };
      },
    },
  };
}

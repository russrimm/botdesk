import { z } from 'zod';
import { BotdeskError, type Draft } from '@botdesk/shared';
import type { RouteTable } from '../routes/define';
import { getService, SERVICE_KEYS } from '../services/types';
import { parseRecipient } from './address';
import type { MailServiceImpl } from './service';

const ClaimSchema = z.object({ name: z.string().max(200) });

const DevInboundSchema = z.object({
  from: z.string().min(3).max(320),
  to: z.string().max(320).optional(),
  subject: z.string().max(500),
  text: z.string().max(100_000),
  authenticated: z.boolean().optional(),
});

const DraftPatchSchema = z.object({
  to: z.array(z.string().max(320)).max(200).optional(),
  cc: z.array(z.string().max(320)).max(200).optional(),
  subject: z.string().max(500).optional(),
  body: z.string().max(200_000).optional(),
});

const DRAFT_STATUSES: readonly Draft['status'][] = ['pending', 'sent', 'discarded'];

function limitOf(raw: string | undefined): number {
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(200, Math.max(1, Math.floor(n))) : 50;
}

export function mailRoutes(): RouteTable {
  const mail = (hub: Parameters<typeof getService>[0]): MailServiceImpl =>
    getService<MailServiceImpl>(hub, SERVICE_KEYS.mail);
  return {
    'GET /api/mail/address': {
      handler: async ({ hub, user }) => ({ address: await mail(hub).getAddress(user.id) }),
    },
    'POST /api/mail/address': {
      body: ClaimSchema as never,
      handler: async ({ hub, user, body }) => ({
        address: await mail(hub).claimAddress(user.id, body.name),
      }),
    },
    'GET /api/mail/messages': {
      handler: async ({ hub, user, query }) => ({
        messages: await mail(hub).listMessages(user.id, limitOf(query.limit)),
      }),
    },
    'POST /api/dev/mail/inbound': {
      body: DevInboundSchema as never,
      handler: async ({ hub, user, body }) => {
        if (hub.config.authMode !== 'dev') throw new BotdeskError('not_found', 'Not found', 404);
        const service = mail(hub);
        const own = await service.getAddress(user.id);
        if (!own) throw new BotdeskError('conflict', 'Claim a bot email address first.', 409);
        const target = body.to ?? own.address;
        const parsed = parseRecipient(target, service.domain);
        if (!parsed || parsed.name !== own.address.split('@')[0]) {
          throw new BotdeskError(
            'bad_request',
            'Simulated mail can only be delivered to your own address.',
            400,
          );
        }
        const [message] = await service.receive({
          from: body.from,
          recipients: [target],
          to: [target],
          cc: [],
          subject: body.subject,
          text: body.text,
          attachments: [],
          authentication: {
            passed: body.authenticated !== false,
            details:
              body.authenticated === false
                ? 'Marked unauthenticated by the sender of this test message'
                : 'Simulated by /api/dev/mail/inbound',
          },
        });
        if (!message) throw new BotdeskError('internal', 'The message was not delivered.', 500);
        return { message };
      },
    },
    'GET /api/drafts': {
      handler: async ({ hub, user, query }) => {
        const status = query.status as Draft['status'] | undefined;
        if (status !== undefined && !DRAFT_STATUSES.includes(status)) {
          throw new BotdeskError('bad_request', 'status must be pending, sent or discarded.', 400);
        }
        return { drafts: await mail(hub).listDrafts(user.id, status) };
      },
    },
    'PATCH /api/drafts/:draftId': {
      body: DraftPatchSchema as never,
      handler: async ({ hub, user, params, body }) => ({
        draft: await mail(hub).updateDraft(user.id, params['draftId'] ?? '', body),
      }),
    },
    'POST /api/drafts/:draftId/send': {
      handler: async ({ hub, user, params }) => ({
        draft: await mail(hub).sendDraft(user.id, params['draftId'] ?? ''),
      }),
    },
    'POST /api/drafts/:draftId/discard': {
      handler: async ({ hub, user, params }) => ({
        draft: await mail(hub).discardDraft(user.id, params['draftId'] ?? ''),
      }),
    },
  };
}

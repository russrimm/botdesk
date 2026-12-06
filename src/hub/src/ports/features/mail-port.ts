import { BotdeskError, type Draft, type MailAddress, type MailMessage } from '@botdesk/shared';
import type {
  MailPort,
  MailSearchQuery,
  OutgoingMail,
  RunContext,
  RunTrigger,
} from '@botdesk/agent';
import type { HubContext } from '../../context';
import type { MailServiceImpl } from '../../mail/service';
import { getBot } from './core-services';

export function draftOrigin(trigger: RunTrigger): Draft['origin'] {
  if (trigger === 'user') return 'chat';
  if (trigger === 'email') return 'incoming';
  return 'routine';
}

/**
 * The agent's `MailPort` over `MailServiceImpl`. Drafts-first is enforced here as well as in the tool: only a foreground
 * run of a bot whose `draftsFirst` is explicitly false can send. Anything else becomes a draft and the call fails with a
 * message the model can act on, so a routine or inbound-mail run can never send silently.
 */
export function createMailPort(hub: HubContext, mail: () => MailServiceImpl): MailPort {
  return {
    getAddress(ctx: RunContext): Promise<MailAddress | null> {
      return mail().getAddress(ctx.userId);
    },
    claimAddress(ctx: RunContext, name: string): Promise<MailAddress> {
      return mail().claimAddress(ctx.userId, name);
    },
    search(ctx: RunContext, query: MailSearchQuery): Promise<MailMessage[]> {
      return mail().searchMessages(ctx.userId, query);
    },
    async read(ctx: RunContext, messageId: string): Promise<MailMessage | null> {
      return (await mail().read(ctx.userId, messageId)) ?? null;
    },
    createDraft(
      ctx: RunContext,
      outgoing: OutgoingMail & { origin: Draft['origin'] },
    ): Promise<Draft> {
      return mail().createDraft({
        userId: ctx.userId,
        botId: ctx.botId,
        kind: 'email',
        to: outgoing.to,
        ...(outgoing.cc ? { cc: outgoing.cc } : {}),
        subject: outgoing.subject,
        body: outgoing.body,
        origin: outgoing.origin,
      });
    },
    async send(ctx: RunContext, outgoing: OutgoingMail): Promise<{ messageId: string }> {
      const bot = await getBot(hub, ctx.userId, ctx.botId);
      const foreground = !ctx.background && ctx.trigger === 'user';
      if (!foreground || bot?.draftsFirst !== false) {
        const draft = await mail().createDraft({
          userId: ctx.userId,
          botId: ctx.botId,
          kind: 'email',
          to: outgoing.to,
          ...(outgoing.cc ? { cc: outgoing.cc } : {}),
          subject: outgoing.subject,
          body: outgoing.body,
          origin: draftOrigin(ctx.trigger),
        });
        throw new BotdeskError(
          'policy_denied',
          `Not sent. This bot cannot send email on its own here, so the message was saved as a draft (id ${draft.id}). The user reviews it and presses Send.`,
          403,
        );
      }
      return mail().sendMessage({
        userId: ctx.userId,
        botId: ctx.botId,
        to: outgoing.to,
        ...(outgoing.cc ? { cc: outgoing.cc } : {}),
        subject: outgoing.subject,
        body: outgoing.body,
      });
    },
  };
}

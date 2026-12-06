/**
 * Microsoft Graph mail provider (UNVALIDATED against a live tenant; implemented against the documented Graph v1.0 APIs and
 * exercised against a local fake in tests).
 *
 * The bot mailbox is one Exchange Online mailbox (`GRAPH_MAILBOX`). The hub reads its inbox by polling and sends with
 * `sendMail`, using an app-only token for `https://graph.microsoft.com/.default` (the hub's managed identity in Azure).
 *
 * Required Graph APPLICATION permissions (admin consent): `Mail.Read` (messages incl. bodies and headers) and `Mail.Send`.
 * Scope them to that single mailbox, otherwise the app can reach EVERY mailbox in the tenant:
 *  - current approach: Exchange Online RBAC for Applications (`New-ServicePrincipal`, `New-ManagementScope`,
 *    `New-ManagementRoleAssignment -App <sp> -Role "Application Mail.Read"` and `"Application Mail.Send"` with a custom
 *    resource scope for the bot mailbox, verified with `Test-ServicePrincipalAuthorization`). Do not ALSO grant the unscoped
 *    Graph permission in Entra ID: the union removes the scoping.
 *  - legacy approach: an Exchange Application Access Policy (`New-ApplicationAccessPolicy`) for a mail-enabled security
 *    group that contains the mailbox. Microsoft recommends RBAC for Applications for new configurations.
 *
 * Addressing assumptions: the Exchange side must deliver mail for `*@MAIL_DOMAIN` (and `name+alias@`, which needs plus
 * addressing enabled in the organization) into this mailbox, for example with a mail flow rule on a dedicated accepted
 * domain. Without `GRAPH_SEND_AS_ALIAS=1` outgoing mail is sent from the mailbox's primary address with `Reply-To` set to the
 * bot address; with it, `from` is set to the bot address (the address must be a proxy address of the mailbox).
 * Attachments are sent inline in the JSON request, which Graph limits to roughly 3 MB per file.
 */
import { BotdeskError } from '@botdesk/shared';
import type { InboundAttachment } from '../attachments';
import type { InboundMail, InboundSink, MailProvider, OutboundMail } from '../provider';
import { errorMessage, type Now, systemNow } from '../../ports/features/util';

const GRAPH_ATTACHMENT_LIMIT = 3 * 1024 * 1024;
const MAX_PAGES_PER_POLL = 4;
const FILE_ATTACHMENT = '#microsoft.graph.fileAttachment';

export const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';

interface GraphRecipient {
  emailAddress?: { address?: string; name?: string };
}

interface GraphMessage {
  id: string;
  internetMessageId?: string;
  subject?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  body?: { contentType?: string; content?: string };
  receivedDateTime?: string;
  hasAttachments?: boolean;
  internetMessageHeaders?: { name: string; value: string }[];
}

interface GraphAttachment {
  id: string;
  '@odata.type'?: string;
  name?: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
  contentBytes?: string;
}

/** SPF/DKIM/DMARC verdict from the topmost `Authentication-Results` header (the one Exchange Online added). */
export function authenticationFromHeaders(headers: { name: string; value: string }[] | undefined): {
  passed: boolean;
  details: string;
} {
  const top = headers?.find((h) => h.name.toLowerCase() === 'authentication-results')?.value ?? '';
  const verdict = (name: string): string =>
    new RegExp(`\\b${name}=(\\w+)`, 'i').exec(top)?.[1]?.toLowerCase() ?? 'none';
  const spf = verdict('spf');
  const dkim = verdict('dkim');
  const dmarc = verdict('dmarc');
  return {
    passed: dmarc === 'pass' || (spf === 'pass' && dkim === 'pass'),
    details: `spf=${spf} dkim=${dkim} dmarc=${dmarc}`,
  };
}

export interface GraphCursorStore {
  get(): Promise<string | undefined>;
  set(cursor: string): Promise<void>;
}

export interface GraphMailOptions {
  /** Mailbox user principal name or object id. */
  mailbox: string;
  /** App-only access token for Microsoft Graph. */
  tokenProvider: () => Promise<string>;
  /** Default `https://graph.microsoft.com/v1.0` (tests point this at a fake server). */
  baseUrl?: string;
  pollSeconds: number;
  /** Poll right after `start` (default true). Tests turn it off and call `poll()` themselves. */
  pollOnStart?: boolean;
  sendAsAlias?: boolean;
  cursor: GraphCursorStore;
  /** Resolves true when this replica may poll (a lease across hub replicas). Default: always. */
  leader?: () => Promise<boolean>;
  fetch?: typeof fetch;
  now?: Now;
  log?: { warn(obj: unknown, message: string): void };
}

export class GraphMailProvider implements MailProvider {
  readonly kind = 'graph' as const;
  readonly #o: GraphMailOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #now: Now;
  #timer?: ReturnType<typeof setInterval>;
  #sink?: InboundSink;
  #polling = false;

  constructor(options: GraphMailOptions) {
    this.#o = options;
    this.#base = (options.baseUrl ?? 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? systemNow;
  }

  async start(sink: InboundSink): Promise<void> {
    if (this.#timer) return;
    this.#sink = sink;
    this.#timer = setInterval(
      () => void this.poll().catch(() => undefined),
      this.#o.pollSeconds * 1000,
    );
    this.#timer.unref();
    if (this.#o.pollOnStart !== false) void this.poll().catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** One polling round. Returns how many messages were handed to the sink. Public for tests. */
  async poll(): Promise<number> {
    const sink = this.#sink;
    if (!sink || this.#polling) return 0;
    this.#polling = true;
    try {
      // With several hub replicas only the leader reads the mailbox.
      if (this.#o.leader && !(await this.#o.leader())) return 0;
      // The first run starts "now": history is not imported.
      let cursor = (await this.#o.cursor.get()) ?? new Date(this.#now()).toISOString();
      const select =
        'id,internetMessageId,subject,from,toRecipients,ccRecipients,body,receivedDateTime,hasAttachments,internetMessageHeaders';
      let url: string | undefined =
        `${this.#base}/users/${encodeURIComponent(this.#o.mailbox)}/mailFolders/inbox/messages` +
        `?$filter=${encodeURIComponent(`receivedDateTime ge ${cursor}`)}&$orderby=receivedDateTime asc&$top=25&$select=${select}`;
      let handed = 0;
      for (let page = 0; url && page < MAX_PAGES_PER_POLL; page += 1) {
        const body = (await this.#json(url, { prefer: 'outlook.body-content-type="text"' })) as {
          value?: GraphMessage[];
          '@odata.nextLink'?: string;
        };
        for (const message of body.value ?? []) {
          try {
            await sink.receive(await this.#toInbound(message));
            handed += 1;
          } catch (err) {
            // A bad message must not wedge the cursor forever; it is skipped and logged without its content.
            this.#o.log?.warn({ err: errorMessage(err, 120) }, 'graph mail: message skipped');
          }
          if (message.receivedDateTime && message.receivedDateTime > cursor)
            cursor = message.receivedDateTime;
        }
        url = body['@odata.nextLink'];
      }
      await this.#o.cursor.set(cursor);
      return handed;
    } finally {
      this.#polling = false;
    }
  }

  async send(mail: OutboundMail): Promise<{ providerMessageId?: string }> {
    for (const attachment of mail.attachments) {
      if (attachment.data.length > GRAPH_ATTACHMENT_LIMIT) {
        throw new BotdeskError(
          'limit_exceeded',
          `"${attachment.name}" is too large to send through Microsoft Graph (3 MB per attachment).`,
          400,
        );
      }
    }
    const recipient = (address: string): GraphRecipient => ({ emailAddress: { address } });
    const message = {
      subject: mail.subject,
      body: { contentType: 'Text', content: mail.text },
      toRecipients: mail.to.map(recipient),
      ccRecipients: mail.cc.map(recipient),
      replyTo: [
        { emailAddress: { address: mail.from, ...(mail.fromName ? { name: mail.fromName } : {}) } },
      ],
      ...(this.#o.sendAsAlias
        ? {
            from: {
              emailAddress: {
                address: mail.from,
                ...(mail.fromName ? { name: mail.fromName } : {}),
              },
            },
          }
        : {}),
      ...(mail.attachments.length > 0
        ? {
            attachments: mail.attachments.map((a) => ({
              '@odata.type': FILE_ATTACHMENT,
              name: a.name,
              contentType: a.mime,
              contentBytes: Buffer.from(a.data).toString('base64'),
            })),
          }
        : {}),
    };
    const response = await this.#fetch(
      `${this.#base}/users/${encodeURIComponent(this.#o.mailbox)}/sendMail`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await this.#o.tokenProvider()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ message, saveToSentItems: true }),
      },
    );
    if (response.status !== 202) {
      throw new BotdeskError(
        'internal',
        `Microsoft Graph rejected the message (HTTP ${response.status}).`,
        502,
      );
    }
    return {};
  }

  async #json(url: string, extra: Record<string, string> = {}): Promise<unknown> {
    const response = await this.#fetch(url, {
      headers: {
        authorization: `Bearer ${await this.#o.tokenProvider()}`,
        accept: 'application/json',
        ...extra,
      },
    });
    if (!response.ok) throw new Error(`Microsoft Graph returned HTTP ${response.status}`);
    return response.json();
  }

  async #toInbound(message: GraphMessage): Promise<InboundMail> {
    const addresses = (list: GraphRecipient[] | undefined): string[] =>
      (list ?? []).map((r) => r.emailAddress?.address).filter((a): a is string => Boolean(a));
    const to = addresses(message.toRecipients);
    const cc = addresses(message.ccRecipients);
    const headerValues = (name: string): string[] =>
      (message.internetMessageHeaders ?? [])
        .filter((h) => h.name.toLowerCase() === name)
        .map((h) => h.value);
    const from = message.from?.emailAddress;
    return {
      from: from?.address ? (from.name ? `${from.name} <${from.address}>` : from.address) : '',
      recipients: [
        ...new Set([
          ...to,
          ...cc,
          ...headerValues('x-original-to'),
          ...headerValues('delivered-to'),
        ]),
      ],
      to,
      cc,
      subject: message.subject ?? '',
      text: message.body?.content ?? '',
      attachments: message.hasAttachments ? await this.#attachments(message.id) : [],
      authentication: authenticationFromHeaders(message.internetMessageHeaders),
      ...(message.receivedDateTime ? { receivedAt: message.receivedDateTime } : {}),
      ...(message.internetMessageId ? { messageId: message.internetMessageId } : {}),
    };
  }

  async #attachments(messageId: string): Promise<InboundAttachment[]> {
    const base = `${this.#base}/users/${encodeURIComponent(this.#o.mailbox)}/messages/${encodeURIComponent(messageId)}/attachments`;
    const list = (await this.#json(base)) as { value?: GraphAttachment[] };
    const out: InboundAttachment[] = [];
    for (const attachment of list.value ?? []) {
      if (attachment['@odata.type'] !== FILE_ATTACHMENT) continue;
      let bytes: Uint8Array | undefined = attachment.contentBytes
        ? Buffer.from(attachment.contentBytes, 'base64')
        : undefined;
      if (!bytes) {
        // Larger files are not inlined in the list response; fetch the raw content.
        const raw = await this.#fetch(`${base}/${encodeURIComponent(attachment.id)}/$value`, {
          headers: { authorization: `Bearer ${await this.#o.tokenProvider()}` },
        });
        if (raw.ok) bytes = new Uint8Array(await raw.arrayBuffer());
      }
      if (bytes) {
        out.push({
          name: attachment.name ?? 'attachment',
          mime: attachment.contentType ?? 'application/octet-stream',
          data: bytes,
        });
      }
    }
    return out;
  }
}

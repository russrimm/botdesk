/**
 * Local mail provider for development and tests: an SMTP sink (`smtp-server` + `mailparser`) that receives mail for the
 * hub's mailboxes, and an outbox directory where outgoing mail is written as `.eml` files (nothing leaves the machine).
 *
 * Authentication: a local SMTP sink cannot verify SPF/DKIM/DMARC, so it treats mail as authenticated ONLY when the
 * message carries the dev header `X-BotDesk-Authenticated: pass`. Anyone who can reach the port can send that header, so the
 * sink binds to 127.0.0.1 by default and is meant for development; production uses the Graph provider.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { SMTPServer, type SMTPServerSession } from 'smtp-server';
import { LIMITS } from '@botdesk/shared';
import type { InboundAttachment } from '../attachments';
import { buildMime } from '../mime';
import type { InboundMail, InboundSink, MailProvider, OutboundMail } from '../provider';

export const DEV_AUTH_HEADER = 'x-botdesk-authenticated';

/** Largest message the sink accepts: all attachments plus room for the text and MIME overhead (base64 is ~4/3). */
const MAX_MESSAGE_BYTES =
  Math.ceil((LIMITS.mail.maxTotalAttachmentBytes * 4) / 3) + 2 * 1024 * 1024;

export interface LocalMailOptions {
  host: string;
  /** 0 picks a free port (tests). */
  port: number;
  /** Directory receiving one `.eml` file per sent message. */
  outboxDir: string;
  log?: { warn(obj: unknown, message: string): void };
}

function addressList(value: AddressObject | AddressObject[] | undefined): string[] {
  if (!value) return [];
  const objects = Array.isArray(value) ? value : [value];
  return objects.flatMap((o) =>
    o.value.map((a) => a.address).filter((a): a is string => Boolean(a)),
  );
}

function headerText(parsed: ParsedMail, name: string): string | undefined {
  const value = parsed.headers.get(name);
  return typeof value === 'string' ? value.trim() : undefined;
}

export function toInboundMail(
  parsed: ParsedMail,
  session: Pick<SMTPServerSession, 'envelope'>,
): InboundMail {
  const authHeader = headerText(parsed, DEV_AUTH_HEADER)?.toLowerCase();
  const passed = authHeader === 'pass' || authHeader === 'true';
  const header = addressList(parsed.to);
  const envelope = session.envelope.rcptTo.map((a) => a.address);
  return {
    from: parsed.from?.text ?? (session.envelope.mailFrom ? session.envelope.mailFrom.address : ''),
    recipients: envelope.length > 0 ? envelope : header,
    to: header,
    cc: addressList(parsed.cc),
    subject: parsed.subject ?? '',
    text: parsed.text ?? '',
    attachments: parsed.attachments.map(
      (a): InboundAttachment => ({
        name: a.filename ?? 'attachment',
        mime: a.contentType || 'application/octet-stream',
        data: a.content,
      }),
    ),
    authentication: {
      passed,
      details: passed
        ? 'Accepted by the local SMTP sink (dev header)'
        : 'Not verified (local SMTP sink)',
    },
    ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
    ...(parsed.date ? { receivedAt: parsed.date.toISOString() } : {}),
  };
}

export class LocalMailProvider implements MailProvider {
  readonly kind = 'local' as const;
  readonly #options: LocalMailOptions;
  #server?: SMTPServer;
  #port?: number;

  constructor(options: LocalMailOptions) {
    this.#options = options;
  }

  /** The bound port once started. */
  get port(): number | undefined {
    return this.#port;
  }

  async start(sink: InboundSink): Promise<void> {
    if (this.#server) return;
    const server = new SMTPServer({
      banner: 'BotDesk local mail sink',
      authOptional: true,
      disabledCommands: ['AUTH', 'STARTTLS'],
      size: MAX_MESSAGE_BYTES,
      maxClients: 20,
      socketTimeout: 60_000,
      closeTimeout: 1000,
      onRcptTo: (address, _session, callback) => {
        sink.isKnownRecipient(address.address).then(
          (known) => {
            if (known) return callback();
            const error = Object.assign(new Error('Mailbox unavailable'), { responseCode: 550 });
            return callback(error);
          },
          () => callback(Object.assign(new Error('Try again later'), { responseCode: 451 })),
        );
      },
      onData: (stream, session, callback) => {
        simpleParser(stream).then(
          async (parsed) => {
            if (stream.sizeExceeded) {
              return callback(
                Object.assign(new Error('Message exceeds the size limit'), { responseCode: 552 }),
              );
            }
            try {
              await sink.receive(toInboundMail(parsed, session));
              return callback();
            } catch (err) {
              this.#options.log?.warn(
                { err: (err as Error).message },
                'inbound mail processing failed',
              );
              return callback(
                Object.assign(new Error('Could not process the message'), { responseCode: 451 }),
              );
            }
          },
          () =>
            callback(Object.assign(new Error('Could not read the message'), { responseCode: 451 })),
        );
      },
    });
    // Before listening: a busy port is re-emitted by the server itself and would crash the process without a listener.
    server.on('error', (err) => this.#options.log?.warn({ err: err.message }, 'smtp sink error'));
    await new Promise<void>((resolve, reject) => {
      server.server.once('error', reject);
      server.listen(this.#options.port, this.#options.host, () => {
        server.server.off('error', reject);
        resolve();
      });
    });
    this.#server = server;
    this.#port = (server.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    this.#port = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async send(mail: OutboundMail): Promise<{ providerMessageId?: string }> {
    mkdirSync(this.#options.outboxDir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.eml`;
    writeFileSync(join(this.#options.outboxDir, name), buildMime(mail), 'utf8');
    return { providerMessageId: name };
  }
}

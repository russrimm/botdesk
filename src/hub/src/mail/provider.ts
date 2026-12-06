import type { InboundAttachment } from './attachments';

/** A message arriving from a provider (SMTP sink, Microsoft Graph poller, dev endpoint). */
export interface InboundMail {
  /** Raw `From` value (`Name <addr@host>` or a bare address). */
  from: string;
  /** Envelope recipients (or header recipients): every address the mail was delivered to. */
  recipients: string[];
  /** Header recipients, kept for display. */
  to: string[];
  cc: string[];
  subject: string;
  /** Plain text body (providers convert HTML to text; HTML is never stored). */
  text: string;
  attachments: InboundAttachment[];
  authentication: { passed: boolean; details?: string };
  receivedAt?: string;
  /** RFC 5322 Message-ID, used to ignore re-delivered copies. */
  messageId?: string;
}

export interface OutboundMail {
  /** Bare address of the bot mailbox. */
  from: string;
  /** Display name of the sender (the bot's name). */
  fromName?: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  attachments: InboundAttachment[];
}

/** What a provider calls when mail arrives. */
export interface InboundSink {
  /** True when `address` is a mailbox of this hub (lets an SMTP server refuse unknown recipients). */
  isKnownRecipient(address: string): Promise<boolean>;
  receive(mail: InboundMail): Promise<unknown>;
}

export interface MailProvider {
  readonly kind: 'local' | 'graph';
  /** Begin receiving (listen on a port / poll a mailbox). Idempotent. */
  start(sink: InboundSink): Promise<void>;
  stop(): Promise<void>;
  send(mail: OutboundMail): Promise<{ providerMessageId?: string }>;
}

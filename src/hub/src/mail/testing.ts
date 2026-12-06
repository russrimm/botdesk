/** Fixtures for the mail tests: a recording provider, a raw SMTP client and a service wired to fakes. */
import { createConnection } from 'node:net';
import { registerService, SERVICE_KEYS } from '../services/types';
import type { HubConfig } from '../config';
import { makeFeatureEnv, type FeatureTestEnv } from '../ports/features/testing';
import type { InboundMail, InboundSink, MailProvider, OutboundMail } from './provider';
import { MailServiceImpl, type EmailHandlerArgs } from './service';

export class RecordingMailProvider implements MailProvider {
  readonly kind = 'local' as const;
  readonly sent: OutboundMail[] = [];
  failNext?: Error;
  sink?: InboundSink;

  async start(sink: InboundSink): Promise<void> {
    this.sink = sink;
  }

  async stop(): Promise<void> {
    this.sink = undefined;
  }

  async send(mail: OutboundMail): Promise<{ providerMessageId?: string }> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    this.sent.push(mail);
    return { providerMessageId: `msg-${this.sent.length}` };
  }
}

export interface MailTestEnv extends FeatureTestEnv {
  mail: MailServiceImpl;
  provider: RecordingMailProvider;
  /** Calls the mail service made to the routine email handler. */
  emailEvents: EmailHandlerArgs[];
  domain: string;
}

export async function makeMailEnv(config: Partial<HubConfig> = {}): Promise<MailTestEnv> {
  const env = await makeFeatureEnv({
    mail: { provider: 'local', domain: 'mail.botdesk.test' },
    ...config,
  });
  const provider = new RecordingMailProvider();
  const mail = new MailServiceImpl(env.ctx, { provider, domain: env.ctx.config.mail.domain });
  registerService(env.ctx, SERVICE_KEYS.mail, mail);
  const emailEvents: EmailHandlerArgs[] = [];
  mail.setEmailHandler(async (args) => {
    emailEvents.push(args);
  });
  return {
    ...env,
    mail,
    provider,
    emailEvents,
    domain: env.ctx.config.mail.domain,
    close: env.close,
  };
}

export const inbound = (
  overrides: Partial<InboundMail> & Pick<InboundMail, 'recipients'>,
): InboundMail => ({
  from: 'Alice <alice@example.com>',
  to: overrides.recipients,
  cc: [],
  subject: 'Hello',
  text: 'Hi there',
  attachments: [],
  authentication: { passed: true },
  ...overrides,
});

export interface SmtpResult {
  /** Reply code per RCPT TO, in order. */
  rcpt: { address: string; code: number }[];
  /** Reply code to the end of DATA (undefined when no recipient was accepted). */
  dataCode?: number;
}

/** A minimal SMTP client over a raw socket: MAIL FROM, RCPT TO..., DATA, QUIT. */
export async function smtpSend(
  port: number,
  tx: { from: string; recipients: string[]; data: string },
): Promise<SmtpResult> {
  const socket = createConnection({ port, host: '127.0.0.1' });
  let buffer = '';
  const waiting: (() => void)[] = [];
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (const wake of waiting.splice(0)) wake();
  });
  const reply = async (): Promise<number> => {
    for (;;) {
      const lines = buffer.split('\r\n');
      const complete = lines.slice(0, -1);
      const last = complete[complete.length - 1];
      if (last && /^\d{3} /.test(last)) {
        buffer = '';
        return Number(last.slice(0, 3));
      }
      await new Promise<void>((resolve, reject) => {
        waiting.push(resolve);
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('connection closed')));
      });
    }
  };
  const command = async (line: string): Promise<number> => {
    socket.write(`${line}\r\n`);
    return reply();
  };
  try {
    await reply();
    await command('EHLO client.test');
    await command(`MAIL FROM:<${tx.from}>`);
    const rcpt: SmtpResult['rcpt'] = [];
    for (const address of tx.recipients)
      rcpt.push({ address, code: await command(`RCPT TO:<${address}>`) });
    let dataCode: number | undefined;
    if (rcpt.some((r) => r.code === 250)) {
      await command('DATA');
      socket.write(`${tx.data.replace(/\r?\n/g, '\r\n')}\r\n.\r\n`);
      dataCode = await reply();
    }
    await command('QUIT').catch(() => undefined);
    return { rcpt, ...(dataCode !== undefined ? { dataCode } : {}) };
  } finally {
    socket.destroy();
  }
}

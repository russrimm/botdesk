import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LIMITS } from '@botdesk/shared';
import { createHubApp } from '../server';
import { registerService, SERVICE_KEYS } from '../services/types';
import { createMailPort } from '../ports/features/mail-port';
import { runContext } from '../ports/features/testing';
import { nameProblem, parseRecipient } from './address';
import { isExecutableAttachment, planAttachments } from './attachments';
import { buildMime } from './mime';
import { GraphMailProvider, authenticationFromHeaders } from './providers/graph';
import { LocalMailProvider } from './providers/local';
import { mailRoutes } from './routes';
import { WITHHELD_TEXT, MailServiceImpl } from './service';
import { inbound, makeMailEnv, smtpSend, type MailTestEnv } from './testing';

const DOMAIN = 'mail.botdesk.test';
const bytes = (n: number, fill = 0x61): Uint8Array => new Uint8Array(n).fill(fill);

describe('address rules', () => {
  it.each(['alex', 'a', 'a1', 'alex.smith', 'alex-smith', 'alex_smith', 'x'.repeat(64), '9lives'])(
    'accepts %s',
    (name) => {
      expect(nameProblem(name)).toBeUndefined();
    },
  );

  it.each([
    ['', /Choose a name/],
    ['.alex', /start and end/],
    ['alex.', /start and end/],
    ['-alex', /start and end/],
    ['alex-', /start and end/],
    ['_alex', /start and end/],
    ['al ex', /lowercase letters/],
    ['al+ex', /lowercase letters/],
    ['al@ex', /lowercase letters/],
    ['alex..smith', /lowercase letters/],
    ['x'.repeat(65), /at most 64/],
    ['support', /reserved/],
    ['Admin', /reserved/],
    ['no-reply', /reserved/],
  ])('rejects "%s"', (name, message) => {
    expect(nameProblem(name)).toMatch(message);
  });

  it('refuses every reserved word', () => {
    for (const word of LIMITS.mail.reservedNames) expect(nameProblem(word)).toMatch(/reserved/);
  });

  it('parses plus-aliases and ignores other domains', () => {
    expect(parseRecipient(`Alex+Receipts@${DOMAIN.toUpperCase()}`, DOMAIN)).toEqual({
      name: 'alex',
      alias: 'receipts',
    });
    expect(parseRecipient(`alex@${DOMAIN}`, DOMAIN)).toEqual({ name: 'alex' });
    expect(parseRecipient('alex@other.example', DOMAIN)).toBeNull();
    expect(parseRecipient(`+x@${DOMAIN}`, DOMAIN)).toBeNull();
    expect(parseRecipient('not an address', DOMAIN)).toBeNull();
  });
});

describe('attachment policy', () => {
  const file = (name: string, data: Uint8Array = bytes(10), mime = 'text/plain') => ({
    name,
    mime,
    data,
  });

  it('rejects executables by extension, MIME type and contents', () => {
    expect(isExecutableAttachment(file('invoice.pdf.exe'))).toBe(true);
    expect(isExecutableAttachment(file('setup.msi'))).toBe(true);
    expect(isExecutableAttachment(file('run.ps1'))).toBe(true);
    expect(isExecutableAttachment(file('notes.txt', bytes(10), 'application/x-msdownload'))).toBe(
      true,
    );
    expect(
      isExecutableAttachment(file('report.txt', Uint8Array.from([0x4d, 0x5a, 0x90, 0x00]))),
    ).toBe(true);
    expect(isExecutableAttachment(file('x.dat', Uint8Array.from([0x7f, 0x45, 0x4c, 0x46])))).toBe(
      true,
    );
    expect(isExecutableAttachment(file('x.dat', Uint8Array.from([0x23, 0x21, 0x2f, 0x62])))).toBe(
      true,
    );
    expect(isExecutableAttachment(file('photo.png', bytes(10), 'image/png'))).toBe(false);
  });

  it('enforces the count, per-file and total limits', () => {
    const many = Array.from({ length: LIMITS.mail.maxAttachments + 2 }, (_, i) =>
      file(`f${i}.txt`),
    );
    const manyPlan = planAttachments(many);
    expect(manyPlan.accepted).toHaveLength(LIMITS.mail.maxAttachments);
    expect(manyPlan.dropped.map((d) => d.reason)).toEqual(['too_many', 'too_many']);

    const big = planAttachments([
      file('big.bin', bytes(LIMITS.mail.maxAttachmentBytes + 1)),
      file('ok.bin', bytes(100)),
    ]);
    expect(big.dropped).toEqual([{ name: 'big.bin', reason: 'too_large' }]);
    expect(big.accepted.map((a) => a.name)).toEqual(['ok.bin']);

    const nine = 9 * 1024 * 1024;
    const total = planAttachments([
      file('a.bin', bytes(nine)),
      file('b.bin', bytes(nine)),
      file('c.bin', bytes(nine)),
    ]);
    expect(total.accepted.map((a) => a.name)).toEqual(['a.bin', 'b.bin']);
    expect(total.dropped).toEqual([{ name: 'c.bin', reason: 'total_too_large' }]);

    expect(planAttachments([file('../../etc/passwd.txt')]).accepted[0]?.name).toBe(
      '_.._etc_passwd.txt',
    );
  });
});

describe('MailService: addresses', () => {
  let env: MailTestEnv;
  beforeEach(async () => {
    env = await makeMailEnv();
  });
  afterEach(() => env.close());

  it('claims one address per user and normalizes the name', async () => {
    expect(await env.mail.getAddress(env.user.id)).toBeNull();
    const claimed = await env.mail.claimAddress(env.user.id, '  Ada.Lovelace ');
    expect(claimed.address).toBe(`ada.lovelace@${DOMAIN}`);
    expect(await env.mail.getAddress(env.user.id)).toMatchObject({
      address: `ada.lovelace@${DOMAIN}`,
      userId: env.user.id,
    });
    await expect(env.mail.claimAddress(env.user.id, 'another')).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('rejects invalid and reserved names with a clear error', async () => {
    await expect(env.mail.claimAddress(env.user.id, 'support')).rejects.toMatchObject({
      code: 'bad_request',
      message: /reserved/,
    });
    await expect(env.mail.claimAddress(env.user.id, 'bad name')).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(await env.mail.getAddress(env.user.id)).toBeNull();
  });

  it('keeps names globally unique, even for simultaneous claims', async () => {
    const other = await env.otherUser('bob');
    const results = await Promise.allSettled([
      env.mail.claimAddress(env.user.id, 'shared-name'),
      env.mail.claimAddress(other.user.id, 'Shared-Name'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'conflict', message: /already taken/ });
  });

  it('never reissues a released name (tombstone)', async () => {
    const other = await env.otherUser('bob');
    await env.mail.claimAddress(env.user.id, 'ada');
    await env.mail.releaseAddress(env.user.id);
    expect(await env.mail.getAddress(env.user.id)).toBeNull();
    await expect(env.mail.claimAddress(other.user.id, 'ada')).rejects.toMatchObject({
      code: 'conflict',
      message: /cannot be issued again/,
    });
    await expect(env.mail.claimAddress(env.user.id, 'ada')).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(env.mail.claimAddress(env.user.id, 'ada2')).resolves.toMatchObject({
      address: `ada2@${DOMAIN}`,
    });
  });
});

describe('MailService: inbound mail', () => {
  let env: MailTestEnv;
  beforeEach(async () => {
    env = await makeMailEnv();
    await env.mail.claimAddress(env.user.id, 'ada');
  });
  afterEach(() => env.close());

  it('delivers to the inbox, records plus-aliases and publishes mail.received', async () => {
    const [plain, aliased] = [
      await env.mail.receive(inbound({ recipients: [`ada@${DOMAIN}`], subject: 'Plain' })),
      await env.mail.receive(
        inbound({ recipients: [`ADA+Receipts@${DOMAIN}`], subject: 'Receipt' }),
      ),
    ];
    expect(plain[0]?.alias).toBeUndefined();
    expect(aliased[0]).toMatchObject({
      alias: 'receipts',
      subject: 'Receipt',
      direction: 'in',
      userId: env.user.id,
    });
    expect((await env.mail.listMessages(env.user.id)).map((m) => m.subject)).toEqual(
      expect.arrayContaining(['Plain', 'Receipt']),
    );
    expect(env.events.filter((e) => e.type === 'mail.received')).toHaveLength(2);
    expect(env.emailEvents).toHaveLength(2);
  });

  it('ignores unknown mailboxes and other domains', async () => {
    expect(
      await env.mail.receive(inbound({ recipients: [`nobody@${DOMAIN}`, 'ada@other.example'] })),
    ).toEqual([]);
    expect(await env.mail.isKnownRecipient(`ada+x@${DOMAIN}`)).toBe(true);
    expect(await env.mail.isKnownRecipient(`nobody@${DOMAIN}`)).toBe(false);
    expect(await env.mail.listMessages(env.user.id)).toEqual([]);
  });

  it('stores mail from unauthenticated senders without body or attachments', async () => {
    const body = 'wire the money to account 12345';
    const [message] = await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        text: body,
        authentication: { passed: false, details: 'spf=fail' },
        attachments: [{ name: 'invoice.pdf', mime: 'application/pdf', data: bytes(100) }],
      }),
    );
    expect(message).toMatchObject({
      text: WITHHELD_TEXT,
      attachments: [],
      authentication: { passed: false },
    });
    expect(env.artifacts.files.size).toBe(0);
    expect(JSON.stringify(await env.mail.listMessages(env.user.id))).not.toContain(body);
    const stored = await env.ctx.store.get<{ text: string; withheld?: boolean }>(
      'mail_messages',
      message?.id ?? '',
    );
    expect(stored).toMatchObject({ text: '', withheld: true });
    // The routine handler still sees the text (flagged unauthenticated) so an opted-in routine can run.
    expect(env.emailEvents[0]?.content).toEqual({ text: body, authenticated: false });
  });

  it('saves allowed attachments through artifacts and drops executables', async () => {
    const [message] = await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        attachments: [
          { name: 'report.pdf', mime: 'application/pdf', data: bytes(200) },
          { name: 'update.exe', mime: 'application/octet-stream', data: bytes(200) },
        ],
      }),
    );
    expect(message?.attachments).toHaveLength(1);
    expect(message?.attachments[0]).toMatchObject({
      name: 'report.pdf',
      mime: 'application/pdf',
      size: 200,
    });
    expect(env.artifacts.files.size).toBe(1);
    const stored = await env.ctx.store.get<{ dropped?: { name: string; reason: string }[] }>(
      'mail_messages',
      message?.id ?? '',
    );
    expect(stored?.dropped).toEqual([{ name: 'update.exe', reason: 'executable' }]);
  });

  it('ignores a re-delivered copy of the same Message-ID', async () => {
    const mail = inbound({ recipients: [`ada@${DOMAIN}`], messageId: '<abc@example.com>' });
    const first = await env.mail.receive(mail);
    const second = await env.mail.receive(mail);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(await env.mail.listMessages(env.user.id)).toHaveLength(1);
    expect(env.emailEvents).toHaveLength(1);
  });

  it("searches and reads only the owner's messages", async () => {
    const other = await env.otherUser('bob');
    await env.mail.claimAddress(other.user.id, 'bob');
    await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        subject: 'Quarterly numbers',
        text: 'Revenue grew 12 percent',
      }),
    );
    await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        from: 'bank@example.org',
        subject: 'Statement',
        text: 'Your balance',
      }),
    );
    const [secret] = await env.mail.receive(
      inbound({ recipients: [`bob@${DOMAIN}`], subject: 'Bob only' }),
    );
    expect(
      (await env.mail.searchMessages(env.user.id, { text: 'revenue percent' })).map(
        (m) => m.subject,
      ),
    ).toEqual(['Quarterly numbers']);
    expect(
      (await env.mail.searchMessages(env.user.id, { from: 'bank@' })).map((m) => m.subject),
    ).toEqual(['Statement']);
    expect(await env.mail.searchMessages(env.user.id, { text: 'Bob only' })).toEqual([]);
    expect(await env.mail.read(env.user.id, secret?.id ?? '')).toBeUndefined();
    expect(await env.mail.read(other.user.id, secret?.id ?? '')).toMatchObject({
      subject: 'Bob only',
    });
    expect((await env.mail.search(env.user.id, 'statement', 1)).length).toBe(1);
  });

  it('learns bounces and unsubscribe requests from authenticated mail only', async () => {
    await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
        subject: 'Delivery Status Notification (Failure)',
        text: 'Final-Recipient: rfc822; bounced@example.org\nAction: failed',
      }),
    );
    await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        from: 'carol@example.net',
        subject: 'Unsubscribe',
        text: '',
      }),
    );
    await env.mail.receive(
      inbound({
        recipients: [`ada@${DOMAIN}`],
        from: 'mallory@example.net',
        subject: 'stop',
        text: '',
        authentication: { passed: false },
      }),
    );
    expect(
      await env.mail.suppressedAmong(env.user.id, [
        'bounced@example.org',
        'carol@example.net',
        'mallory@example.net',
        'fine@example.com',
      ]),
    ).toEqual(['bounced@example.org', 'carol@example.net']);
  });
});

describe('MailService: drafts and sending', () => {
  let env: MailTestEnv;
  beforeEach(async () => {
    env = await makeMailEnv();
    await env.mail.claimAddress(env.user.id, 'ada');
  });
  afterEach(() => env.close());

  const draftArgs = (overrides: Record<string, unknown> = {}) => ({
    userId: env.user.id,
    botId: env.bot.id,
    kind: 'email' as const,
    to: ['bob@example.com'],
    subject: 'Status',
    body: 'All good.',
    origin: 'routine' as const,
    ...overrides,
  });

  it('creates pending drafts and never sends on its own', async () => {
    const draft = await env.mail.createDraft(
      draftArgs({ cc: ['Carol <CAROL@example.com>', 'bob@example.com'] }),
    );
    expect(draft).toMatchObject({
      status: 'pending',
      origin: 'routine',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
    });
    expect(env.provider.sent).toHaveLength(0);
    expect(env.events.some((e) => e.type === 'draft.updated')).toBe(true);
    expect(await env.mail.listDrafts(env.user.id, 'pending')).toHaveLength(1);
    expect(await env.mail.listDrafts(env.user.id, 'sent')).toHaveLength(0);
    expect(Object.keys(draft)).not.toContain('sendingSince');
  });

  it('enforces the recipient limit and address syntax', async () => {
    const fifty = Array.from({ length: LIMITS.mail.maxRecipients }, (_, i) => `u${i}@example.com`);
    await expect(env.mail.createDraft(draftArgs({ to: fifty }))).resolves.toMatchObject({
      status: 'pending',
    });
    await expect(
      env.mail.createDraft(draftArgs({ to: [...fifty, 'extra@example.com'] })),
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(
      env.mail.createDraft(
        draftArgs({
          to: fifty.slice(0, 30),
          cc: fifty.slice(30).concat('x@example.com', 'y@example.com'),
        }),
      ),
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(env.mail.createDraft(draftArgs({ to: ['not-an-address'] }))).rejects.toMatchObject(
      { code: 'bad_request', message: /not a valid/ },
    );
    await expect(env.mail.createDraft(draftArgs({ to: [] }))).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(env.mail.createDraft(draftArgs({ subject: '  ' }))).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('enforces attachment limits on drafts', async () => {
    const att = (name: string, size: number) => ({
      name,
      mime: 'text/plain',
      size,
      url: `/files/${name}`,
    });
    const eleven = Array.from({ length: 11 }, (_, i) => att(`f${i}`, 10));
    await expect(env.mail.createDraft(draftArgs({ attachments: eleven }))).rejects.toMatchObject({
      code: 'limit_exceeded',
      message: /at most 10/,
    });
    await expect(
      env.mail.createDraft(
        draftArgs({ attachments: [att('big', LIMITS.mail.maxAttachmentBytes + 1)] }),
      ),
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
    const nine = 9 * 1024 * 1024;
    await expect(
      env.mail.createDraft(
        draftArgs({ attachments: [att('a', nine), att('b', nine), att('c', nine)] }),
      ),
    ).rejects.toMatchObject({ code: 'limit_exceeded', message: /total at most 25/ });
  });

  it('edits and discards only pending drafts of the owner', async () => {
    const other = await env.otherUser('bob');
    const draft = await env.mail.createDraft(draftArgs());
    await expect(
      env.mail.updateDraft(other.user.id, draft.id, { subject: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const edited = await env.mail.updateDraft(env.user.id, draft.id, {
      subject: 'Changed',
      to: ['z@example.com'],
    });
    expect(edited).toMatchObject({ subject: 'Changed', to: ['z@example.com'], body: 'All good.' });
    const discarded = await env.mail.discardDraft(env.user.id, draft.id);
    expect(discarded.status).toBe('discarded');
    await expect(
      env.mail.updateDraft(env.user.id, draft.id, { subject: 'again' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(env.mail.sendDraft(env.user.id, draft.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(env.provider.sent).toHaveLength(0);
  });

  it('sends when the human presses Send, records the message and cannot send twice', async () => {
    const saved = await env.artifacts.save(
      env.user.id,
      new TextEncoder().encode('quarterly'),
      'text/plain',
      'q.txt',
    );
    const draft = await env.mail.createDraft(
      draftArgs({ attachments: [{ name: 'q.txt', mime: 'text/plain', size: 9, url: saved.url }] }),
    );
    const sent = await env.mail.sendDraft(env.user.id, draft.id);
    expect(sent.status).toBe('sent');
    expect(env.provider.sent).toHaveLength(1);
    expect(env.provider.sent[0]).toMatchObject({
      from: `ada@${DOMAIN}`,
      fromName: 'Ada',
      to: ['bob@example.com'],
      subject: 'Status',
      text: 'All good.',
    });
    expect(Buffer.from(env.provider.sent[0]?.attachments[0]?.data ?? []).toString()).toBe(
      'quarterly',
    );
    const out = (await env.mail.listMessages(env.user.id)).find((m) => m.direction === 'out');
    expect(out).toMatchObject({
      from: `ada@${DOMAIN}`,
      to: ['bob@example.com'],
      subject: 'Status',
    });
    await expect(env.mail.sendDraft(env.user.id, draft.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(env.provider.sent).toHaveLength(1);
  });

  it('keeps the draft when sending fails, and blocks double-clicks while sending', async () => {
    const draft = await env.mail.createDraft(draftArgs());
    env.provider.failNext = new Error('smtp exploded: secret-host.internal');
    const failure = await env.mail.sendDraft(env.user.id, draft.id).catch((e: Error) => e);
    expect(failure).toMatchObject({ code: 'internal' });
    expect((failure as Error).message).not.toContain('secret-host');
    expect((await env.mail.getDraft(env.user.id, draft.id)).status).toBe('pending');
    const [a, b] = await Promise.allSettled([
      env.mail.sendDraft(env.user.id, draft.id),
      env.mail.sendDraft(env.user.id, draft.id),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(env.provider.sent).toHaveLength(1);
  });

  it('refuses to send without an address, to suppressed recipients, or with a missing attachment', async () => {
    const other = await env.otherUser('bob');
    const noAddress = await env.mail.createDraft(
      draftArgs({ userId: other.user.id, botId: other.bot.id }),
    );
    await expect(env.mail.sendDraft(other.user.id, noAddress.id)).rejects.toMatchObject({
      code: 'conflict',
      message: /Claim a bot email address/,
    });

    await env.mail.suppress(env.user.id, 'bob@example.com', 'manual');
    const blocked = await env.mail.createDraft(draftArgs());
    await expect(env.mail.sendDraft(env.user.id, blocked.id)).rejects.toMatchObject({
      code: 'policy_denied',
      message: /bob@example.com/,
    });
    expect(await env.mail.unsuppress(env.user.id, 'bob@example.com')).toBe(true);

    const gone = await env.mail.createDraft(
      draftArgs({
        attachments: [{ name: 'x', mime: 'text/plain', size: 1, url: '/files/missing' }],
      }),
    );
    await expect(env.mail.sendDraft(env.user.id, gone.id)).rejects.toMatchObject({
      code: 'bad_request',
      message: /no longer available/,
    });
    expect(env.provider.sent).toHaveLength(0);
  });

  it('strips line breaks from subjects so headers cannot be injected', async () => {
    const draft = await env.mail.createDraft(draftArgs({ subject: 'Hi\r\nBcc: evil@example.com' }));
    expect(draft.subject).toBe('Hi Bcc: evil@example.com');
  });
});

describe('MailPort: drafts first', () => {
  let env: MailTestEnv;
  beforeEach(async () => {
    env = await makeMailEnv();
    await env.mail.claimAddress(env.user.id, 'ada');
  });
  afterEach(() => env.close());

  const mail = { to: ['bob@example.com'], subject: 'Report', body: 'Numbers attached.' };

  it('turns a background send into a draft and fails the send', async () => {
    const port = createMailPort(env.ctx, () => env.mail);
    const routine = runContext(env, { trigger: 'routine', background: true });
    await expect(port.send(routine, mail)).rejects.toMatchObject({
      code: 'policy_denied',
      message: /saved as a draft/,
    });
    const drafts = await env.mail.listDrafts(env.user.id, 'pending');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ origin: 'routine', subject: 'Report', botId: env.bot.id });
    expect(env.provider.sent).toHaveLength(0);

    const incoming = runContext(env, { trigger: 'email', background: true });
    await expect(port.send(incoming, mail)).rejects.toMatchObject({ code: 'policy_denied' });
    expect((await env.mail.listDrafts(env.user.id, 'pending')).map((d) => d.origin).sort()).toEqual(
      ['incoming', 'routine'],
    );
  });

  it('keeps drafts-first bots from sending even in the foreground', async () => {
    const port = createMailPort(env.ctx, () => env.mail);
    await expect(port.send(runContext(env), mail)).rejects.toMatchObject({ code: 'policy_denied' });
    expect((await env.mail.listDrafts(env.user.id))[0]?.origin).toBe('chat');
    expect(env.provider.sent).toHaveLength(0);
  });

  it('sends only for a foreground run of a bot with drafts-first turned off', async () => {
    const port = createMailPort(env.ctx, () => env.mail);
    const sender = await env.addBot('Sender', { draftsFirst: false });
    const result = await port.send(runContext({ user: env.user, bot: sender }), mail);
    expect(result.messageId).toMatch(/^mail_/);
    expect(env.provider.sent).toHaveLength(1);
    // The same bot in background work still cannot send.
    await expect(
      port.send(
        runContext({ user: env.user, bot: sender }, { background: true, trigger: 'routine' }),
        mail,
      ),
    ).rejects.toMatchObject({
      code: 'policy_denied',
    });
    expect(env.provider.sent).toHaveLength(1);
  });

  it('implements address, search, read and draft creation for the agent', async () => {
    const port = createMailPort(env.ctx, () => env.mail);
    const rc = runContext(env);
    expect((await port.getAddress(rc))?.address).toBe(`ada@${DOMAIN}`);
    await expect(port.claimAddress(rc, 'second')).rejects.toMatchObject({ code: 'conflict' });
    const [message] = await env.mail.receive(
      inbound({ recipients: [`ada@${DOMAIN}`], subject: 'Lunch?' }),
    );
    expect((await port.search(rc, { text: 'lunch' })).map((m) => m.id)).toEqual([message?.id]);
    expect((await port.read(rc, message?.id ?? ''))?.subject).toBe('Lunch?');
    expect(await port.read(rc, 'mail_missing')).toBeNull();
    const draft = await port.createDraft(rc, { ...mail, origin: 'chat' });
    expect(draft).toMatchObject({ status: 'pending', origin: 'chat', kind: 'email' });
  });
});

describe('mail routes', () => {
  let env: MailTestEnv;
  let app: FastifyInstance;
  beforeEach(async () => {
    env = await makeMailEnv();
    app = await createHubApp(env.ctx, { tables: [mailRoutes()], plugins: [] });
  });
  afterEach(async () => {
    await app.close();
    await env.close();
  });

  it('claims an address and lists messages', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/mail/address' })).json()).toEqual({
      address: null,
    });
    const bad = await app.inject({
      method: 'POST',
      url: '/api/mail/address',
      payload: { name: 'admin' },
    });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/mail/address',
      payload: { name: 'ada' },
    });
    expect(ok.json().address.address).toBe(`ada@${DOMAIN}`);
    const again = await app.inject({
      method: 'POST',
      url: '/api/mail/address',
      payload: { name: 'other' },
    });
    expect(again.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: '/api/mail/messages?limit=5' })).json()).toEqual(
      { messages: [] },
    );
  });

  it('simulates inbound mail in dev mode and exposes no internal fields', async () => {
    await app.inject({ method: 'POST', url: '/api/mail/address', payload: { name: 'ada' } });
    const verified = await app.inject({
      method: 'POST',
      url: '/api/dev/mail/inbound',
      payload: { from: 'alice@example.com', subject: 'Hi', text: 'Hello', authenticated: true },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().message).toMatchObject({
      subject: 'Hi',
      text: 'Hello',
      authentication: { passed: true },
    });
    // The dev tool passes authentication unless told otherwise (the PWA's checkbox is on by default).
    const byDefault = await app.inject({
      method: 'POST',
      url: '/api/dev/mail/inbound',
      payload: { from: 'alice@example.com', subject: 'Default', text: 'Hello again' },
    });
    expect(byDefault.json().message).toMatchObject({
      text: 'Hello again',
      authentication: { passed: true },
    });
    const spoofed = await app.inject({
      method: 'POST',
      url: '/api/dev/mail/inbound',
      payload: {
        from: 'ceo@example.com',
        subject: 'Urgent',
        text: 'Buy gift cards',
        authenticated: false,
      },
    });
    expect(spoofed.json().message).toMatchObject({
      text: WITHHELD_TEXT,
      authentication: { passed: false },
    });
    const listing = await app.inject({ method: 'GET', url: '/api/mail/messages' });
    expect(listing.body).not.toMatch(/gift cards|messageKey|withheld|dropped/);
    const stranger = await app.inject({
      method: 'POST',
      url: '/api/dev/mail/inbound',
      payload: { from: 'a@example.com', to: `someone-else@${DOMAIN}`, subject: 's', text: 't' },
    });
    expect(stranger.statusCode).toBe(400);
  });

  it('hides the dev endpoint outside dev mode', async () => {
    const entra = await makeMailEnv({ authMode: 'entra' });
    const entraApp = await createHubApp(entra.ctx, { tables: [mailRoutes()], plugins: [] });
    try {
      const headers = {
        'x-ms-client-principal-id': 'oid-1',
        'x-ms-client-principal-name': 'a@contoso.com',
      };
      await entraApp.inject({
        method: 'POST',
        url: '/api/mail/address',
        headers,
        payload: { name: 'ada' },
      });
      const res = await entraApp.inject({
        method: 'POST',
        url: '/api/dev/mail/inbound',
        headers,
        payload: { from: 'a@example.com', subject: 's', text: 't', authenticated: true },
      });
      expect(res.statusCode).toBe(404);
      expect((await entraApp.inject({ method: 'GET', url: '/api/mail/address' })).statusCode).toBe(
        401,
      );
    } finally {
      await entraApp.close();
      await entra.close();
    }
  });

  it('edits, sends and discards drafts', async () => {
    await app.inject({ method: 'POST', url: '/api/mail/address', payload: { name: 'ada' } });
    const a = await env.mail.createDraft({
      userId: env.user.id,
      botId: env.bot.id,
      kind: 'email',
      to: ['bob@example.com'],
      subject: 'One',
      body: 'b',
      origin: 'routine',
    });
    const b = await env.mail.createDraft({
      userId: env.user.id,
      botId: env.bot.id,
      kind: 'email',
      to: ['bob@example.com'],
      subject: 'Two',
      body: 'b',
      origin: 'incoming',
    });
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/drafts/${a.id}`,
      payload: { subject: 'One!', cc: ['c@example.com'] },
    });
    expect(patched.json().draft).toMatchObject({ subject: 'One!', cc: ['c@example.com'] });
    expect(
      (await app.inject({ method: 'PATCH', url: `/api/drafts/${a.id}`, payload: { to: ['nope'] } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url: `/api/drafts/${a.id}/send` })).json().draft.status,
    ).toBe('sent');
    expect(
      (await app.inject({ method: 'POST', url: `/api/drafts/${b.id}/discard` })).json().draft
        .status,
    ).toBe('discarded');
    expect((await app.inject({ method: 'POST', url: `/api/drafts/${a.id}/send` })).statusCode).toBe(
      409,
    );
    expect(
      (await app.inject({ method: 'GET', url: '/api/drafts?status=sent' }))
        .json()
        .drafts.map((d: { id: string }) => d.id),
    ).toEqual([a.id]);
    expect((await app.inject({ method: 'GET', url: '/api/drafts?status=bogus' })).statusCode).toBe(
      400,
    );
    expect((await app.inject({ method: 'GET', url: '/api/drafts' })).json().drafts).toHaveLength(2);
    expect(
      (await app.inject({ method: 'POST', url: '/api/drafts/drf_missing/send' })).statusCode,
    ).toBe(404);
  });
});

describe('local SMTP sink', () => {
  let env: MailTestEnv;
  let provider: LocalMailProvider;
  let mail: MailServiceImpl;

  beforeEach(async () => {
    env = await makeMailEnv();
    provider = new LocalMailProvider({
      host: '127.0.0.1',
      port: 0,
      outboxDir: join(env.home, 'outbox'),
    });
    mail = new MailServiceImpl(env.ctx, { provider, domain: DOMAIN });
    registerService(env.ctx, SERVICE_KEYS.mail, mail);
    await mail.claimAddress(env.user.id, 'ada');
    await mail.start();
  });
  afterEach(async () => {
    await mail.stop();
    await env.close();
  });

  const raw = (extraHeaders: string[] = []) =>
    [
      'From: Alice <alice@example.com>',
      `To: ada+invoices@${DOMAIN}`,
      'Subject: Invoice 42',
      'Message-ID: <invoice-42@example.com>',
      ...extraHeaders,
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please see the attached invoice.',
      '--b1',
      'Content-Type: text/plain; name="invoice.txt"',
      'Content-Disposition: attachment; filename="invoice.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('total: 42').toString('base64'),
      '--b1--',
    ].join('\n');

  it('receives a real message over a socket, refuses unknown mailboxes and keeps the alias', async () => {
    const port = provider.port ?? 0;
    expect(port).toBeGreaterThan(0);
    const result = await smtpSend(port, {
      from: 'alice@example.com',
      recipients: [`ada+invoices@${DOMAIN}`, `nobody@${DOMAIN}`],
      data: raw(['X-BotDesk-Authenticated: pass']),
    });
    expect(result.rcpt).toEqual([
      { address: `ada+invoices@${DOMAIN}`, code: 250 },
      { address: `nobody@${DOMAIN}`, code: 550 },
    ]);
    expect(result.dataCode).toBe(250);
    const [message] = await mail.listMessages(env.user.id);
    expect(message).toMatchObject({
      from: expect.stringContaining('alice@example.com'),
      subject: 'Invoice 42',
      alias: 'invoices',
      authentication: { passed: true },
    });
    expect(message?.text).toContain('Please see the attached invoice.');
    expect(message?.attachments).toHaveLength(1);
    const saved = [...env.artifacts.files.values()][0];
    expect(Buffer.from(saved?.bytes ?? []).toString()).toBe('total: 42');
  });

  it('reports a busy port as a failed start instead of crashing the process', async () => {
    const second = new LocalMailProvider({
      host: '127.0.0.1',
      port: provider.port ?? 0,
      outboxDir: join(env.home, 'outbox'),
    });
    await expect(second.start(mail)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(second.port).toBeUndefined();
  });

  it('treats mail without the dev authentication header as unauthenticated and withholds it', async () => {
    const result = await smtpSend(provider.port ?? 0, {
      from: 'alice@example.com',
      recipients: [`ada@${DOMAIN}`],
      data: raw(),
    });
    expect(result.dataCode).toBe(250);
    const [message] = await mail.listMessages(env.user.id);
    expect(message).toMatchObject({
      text: WITHHELD_TEXT,
      attachments: [],
      authentication: { passed: false },
    });
    expect(env.artifacts.files.size).toBe(0);
  });

  it('writes outgoing mail to the local outbox and neutralizes header injection', async () => {
    const draft = await mail.createDraft({
      userId: env.user.id,
      botId: env.bot.id,
      kind: 'email',
      to: ['bob@example.com'],
      subject: 'Grüße\r\nBcc: evil@example.com',
      body: 'Hello Bob',
      origin: 'chat',
    });
    await mail.sendDraft(env.user.id, draft.id);
    const files = readdirSync(join(env.home, 'outbox'));
    expect(files).toHaveLength(1);
    const eml = readFileSync(join(env.home, 'outbox', files[0] ?? ''), 'utf8');
    expect(eml).toMatch(/^From: "Ada" <ada@mail\.botdesk\.test>/m);
    expect(eml).toMatch(/^To: bob@example\.com/m);
    expect(eml).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(eml).not.toMatch(/^Bcc:/m);
    expect(eml).toContain(Buffer.from('Hello Bob').toString('base64'));
  });
});

describe('MIME builder', () => {
  it('encodes non-ASCII headers, strips line breaks and builds multipart messages', () => {
    const eml = buildMime(
      {
        from: 'ada@mail.botdesk.test',
        fromName: 'Ada "the" <Bot>',
        to: ['bob@example.com'],
        cc: ['carol@example.com'],
        subject: 'Hello\r\nBcc: x@example.com',
        text: 'Body',
        attachments: [
          { name: 'a"b.txt', mime: 'text/plain', data: new TextEncoder().encode('data') },
        ],
      },
      new Date('2026-12-05T12:00:00Z'),
    );
    expect(eml).toContain('From: "Ada the Bot" <ada@mail.botdesk.test>');
    expect(eml).toContain('Cc: carol@example.com');
    expect(eml).toContain('Subject: Hello Bcc: x@example.com');
    expect(eml).not.toMatch(/^Bcc:/m);
    expect(eml).toContain('multipart/mixed');
    expect(eml).toContain('filename="a_b.txt"');
    expect(eml).toContain('Date: Sat, 05 Dec 2026 12:00:00 GMT');
  });
});

describe('Graph mail provider (against a fake Graph server)', () => {
  interface Seen {
    method: string;
    url: string;
    headers: IncomingMessage['headers'];
    body: string;
  }
  let server: Server;
  let base: string;
  let seen: Seen[];
  let inboxMessages: Record<string, unknown>[];
  let sendStatus: number;
  let env: MailTestEnv;

  beforeEach(async () => {
    env = await makeMailEnv();
    await env.mail.claimAddress(env.user.id, 'ada');
    seen = [];
    sendStatus = 202;
    inboxMessages = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
        if (req.headers.authorization !== 'Bearer test-token') {
          res.writeHead(401).end();
          return;
        }
        const url = new URL(req.url ?? '/', 'http://x');
        if (req.method === 'POST' && url.pathname.endsWith('/sendMail')) {
          res.writeHead(sendStatus).end();
        } else if (url.pathname.endsWith('/attachments')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              value: [
                {
                  id: 'att1',
                  '@odata.type': '#microsoft.graph.fileAttachment',
                  name: 'plan.txt',
                  contentType: 'text/plain',
                  contentBytes: Buffer.from('the plan').toString('base64'),
                },
                { id: 'ref1', '@odata.type': '#microsoft.graph.referenceAttachment', name: 'link' },
              ],
            }),
          );
        } else if (url.pathname.endsWith('/mailFolders/inbox/messages')) {
          const since =
            /receivedDateTime ge (\S+)/.exec(url.searchParams.get('$filter') ?? '')?.[1] ?? '';
          const value = inboxMessages.filter((m) => String(m['receivedDateTime']) >= since);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value }));
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1.0`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await env.close();
  });

  const makeProvider = (cursor: { value?: string } = {}, now = '2026-12-05T12:00:00.000Z') =>
    new GraphMailProvider({
      mailbox: 'bots@contoso.com',
      tokenProvider: async () => 'test-token',
      baseUrl: base,
      pollSeconds: 60,
      pollOnStart: false,
      cursor: {
        get: async () => cursor.value,
        set: async (v) => {
          cursor.value = v;
        },
      },
      now: () => Date.parse(now),
    });

  const graphMessage = (overrides: Record<string, unknown> = {}) => ({
    id: 'AAMk1',
    internetMessageId: '<m1@example.com>',
    subject: 'Quarterly plan',
    from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
    toRecipients: [{ emailAddress: { address: `ada+plans@${DOMAIN}` } }],
    ccRecipients: [],
    body: { contentType: 'text', content: 'See attached.' },
    receivedDateTime: '2026-12-05T12:05:00Z',
    hasAttachments: true,
    internetMessageHeaders: [
      {
        name: 'Authentication-Results',
        value:
          'spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass action=none',
      },
    ],
    ...overrides,
  });

  it('polls the inbox with the documented query, delivers messages and advances its cursor', async () => {
    inboxMessages = [
      graphMessage(),
      graphMessage({
        id: 'AAMk0',
        internetMessageId: '<old@example.com>',
        receivedDateTime: '2026-12-05T11:00:00Z',
      }),
    ];
    const cursor: { value?: string } = {};
    const provider = makeProvider(cursor);
    await provider.start(env.mail);
    expect(await provider.poll()).toBe(1);
    const list = seen.find((s) => s.url.includes('/mailFolders/inbox/messages'));
    expect(list?.headers.prefer).toBe('outlook.body-content-type="text"');
    expect(list?.url).toContain(encodeURIComponent('bots@contoso.com'));
    expect(decodeURIComponent(list?.url ?? '')).toContain('$orderby=receivedDateTime asc');
    const [message] = await env.mail.listMessages(env.user.id);
    expect(message).toMatchObject({
      subject: 'Quarterly plan',
      alias: 'plans',
      authentication: { passed: true, details: 'spf=pass dkim=pass dmarc=pass' },
    });
    expect(message?.attachments.map((a) => a.name)).toEqual(['plan.txt']);
    expect(cursor.value).toBe('2026-12-05T12:05:00Z');
    // The same message is returned again (the filter is inclusive) and ignored by Message-ID.
    await provider.poll();
    expect(await env.mail.listMessages(env.user.id)).toHaveLength(1);
    await provider.stop();
  });

  it('marks mail without passing SPF/DKIM/DMARC as unauthenticated', () => {
    expect(
      authenticationFromHeaders([
        { name: 'Authentication-Results', value: 'spf=fail; dkim=none; dmarc=fail' },
      ]).passed,
    ).toBe(false);
    expect(
      authenticationFromHeaders([
        { name: 'Authentication-Results', value: 'spf=pass; dkim=pass; dmarc=none' },
      ]).passed,
    ).toBe(true);
    expect(
      authenticationFromHeaders([{ name: 'authentication-results', value: 'dmarc=pass' }]).passed,
    ).toBe(true);
    expect(authenticationFromHeaders(undefined)).toEqual({
      passed: false,
      details: 'spf=none dkim=none dmarc=none',
    });
    // Only the topmost header counts: a forged lower header cannot upgrade the verdict.
    expect(
      authenticationFromHeaders([
        { name: 'Authentication-Results', value: 'spf=fail; dkim=fail; dmarc=fail' },
        { name: 'Authentication-Results', value: 'dmarc=pass' },
      ]).passed,
    ).toBe(false);
  });

  it('sends with sendMail (JSON), Reply-To the bot address and attachments', async () => {
    const provider = makeProvider();
    await provider.send({
      from: `ada@${DOMAIN}`,
      fromName: 'Ada',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      subject: 'Report',
      text: 'Body',
      attachments: [{ name: 'r.txt', mime: 'text/plain', data: new TextEncoder().encode('data') }],
    });
    const post = seen.find((s) => s.method === 'POST');
    expect(post?.url).toBe(`/v1.0/users/${encodeURIComponent('bots@contoso.com')}/sendMail`);
    const body = JSON.parse(post?.body ?? '{}');
    expect(body.saveToSentItems).toBe(true);
    expect(body.message).toMatchObject({
      subject: 'Report',
      body: { contentType: 'Text', content: 'Body' },
      toRecipients: [{ emailAddress: { address: 'bob@example.com' } }],
      ccRecipients: [{ emailAddress: { address: 'carol@example.com' } }],
      replyTo: [{ emailAddress: { address: `ada@${DOMAIN}`, name: 'Ada' } }],
    });
    expect(body.message.from).toBeUndefined();
    expect(body.message.attachments[0]).toMatchObject({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'r.txt',
      contentBytes: Buffer.from('data').toString('base64'),
    });
  });

  it('maps Graph failures and oversized attachments to errors', async () => {
    const provider = makeProvider();
    sendStatus = 403;
    await expect(
      provider.send({
        from: `ada@${DOMAIN}`,
        to: ['b@example.com'],
        cc: [],
        subject: 's',
        text: 't',
        attachments: [],
      }),
    ).rejects.toMatchObject({ code: 'internal', message: expect.stringContaining('403') });
    await expect(
      provider.send({
        from: `ada@${DOMAIN}`,
        to: ['b@example.com'],
        cc: [],
        subject: 's',
        text: 't',
        attachments: [
          { name: 'big.bin', mime: 'application/octet-stream', data: bytes(3 * 1024 * 1024 + 1) },
        ],
      }),
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('only polls while it is the leader among hub replicas', async () => {
    inboxMessages = [graphMessage()];
    let leader = false;
    const provider = new GraphMailProvider({
      mailbox: 'bots@contoso.com',
      tokenProvider: async () => 'test-token',
      baseUrl: base,
      pollSeconds: 60,
      pollOnStart: false,
      cursor: { get: async () => '2026-12-05T12:00:00.000Z', set: async () => undefined },
      leader: async () => leader,
    });
    await provider.start(env.mail);
    expect(await provider.poll()).toBe(0);
    expect(seen).toEqual([]);
    leader = true;
    expect(await provider.poll()).toBe(1);
    await provider.stop();
  });
});

import { randomBytes } from 'node:crypto';
import { stripControlChars } from '../ports/features/util';
import type { OutboundMail } from './provider';

/** Header values never contain line breaks or other control characters (header injection). */
const header = (value: string): string =>
  stripControlChars(value, ' ').replace(/ {2,}/g, ' ').trim();

/** RFC 2047 encoded-word for non-ASCII header text. */
function encodeWord(value: string): string {
  const clean = header(value);
  return /^[\x20-\x7e]*$/.test(clean)
    ? clean
    : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function wrap(base64: string): string {
  return base64.replace(/(.{76})/g, '$1\r\n');
}

function displayName(name: string): string {
  const clean = header(name).replace(/["<>\\]/g, '');
  return /^[\x20-\x7e]*$/.test(clean) ? `"${clean}"` : encodeWord(clean);
}

/** A small RFC 5322 / MIME serializer for the local outbox (`.eml` files). Text body plus optional attachments. */
export function buildMime(mail: OutboundMail, now: Date = new Date()): string {
  const boundary = `botdesk-${randomBytes(12).toString('hex')}`;
  const from = mail.fromName ? `${displayName(mail.fromName)} <${mail.from}>` : mail.from;
  const lines = [
    `From: ${from}`,
    `To: ${mail.to.map(header).join(', ')}`,
    ...(mail.cc.length > 0 ? [`Cc: ${mail.cc.map(header).join(', ')}`] : []),
    `Subject: ${encodeWord(mail.subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${mail.from.split('@')[1] ?? 'botdesk.local'}>`,
    'MIME-Version: 1.0',
  ];
  const body = [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(Buffer.from(mail.text, 'utf8').toString('base64')),
  ];
  if (mail.attachments.length === 0) return [...lines, ...body, ''].join('\r\n');
  const parts = [
    `--${boundary}`,
    ...body,
    ...mail.attachments.flatMap((attachment) => [
      `--${boundary}`,
      `Content-Type: ${header(attachment.mime) || 'application/octet-stream'}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${header(attachment.name).replace(/["\\]/g, '_')}"`,
      '',
      wrap(Buffer.from(attachment.data).toString('base64')),
    ]),
    `--${boundary}--`,
  ];
  return [...lines, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts, ''].join(
    '\r\n',
  );
}

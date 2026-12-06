import { LIMITS } from '@botdesk/shared';
import { stripControlChars } from '../ports/features/util';

export interface InboundAttachment {
  name: string;
  mime: string;
  data: Uint8Array;
}

export interface DroppedAttachment {
  name: string;
  reason: 'executable' | 'too_many' | 'too_large' | 'total_too_large' | 'empty';
}

const EXECUTABLE_EXTENSIONS = new Set([
  'exe',
  'com',
  'scr',
  'pif',
  'msi',
  'msp',
  'dll',
  'sys',
  'cpl',
  'bat',
  'cmd',
  'ps1',
  'psm1',
  'vbs',
  'vbe',
  'js',
  'jse',
  'wsf',
  'wsh',
  'hta',
  'jar',
  'lnk',
  'reg',
  'sh',
  'bash',
  'apk',
  'app',
  'dmg',
  'pkg',
  'iso',
  'appx',
  'msix',
]);

const EXECUTABLE_MIME =
  /^application\/(x-msdownload|x-msdos-program|x-dosexec|x-executable|x-sh|x-shellscript|x-mach-binary|vnd\.microsoft\.portable-executable|java-archive|x-java-archive|x-bat|x-msi)$/i;

/** Executable file signatures: PE ("MZ"), ELF, Mach-O (thin and fat) and shebang scripts. */
function hasExecutableMagic(data: Uint8Array): boolean {
  const [a, b, c, d] = data;
  if (a === 0x4d && b === 0x5a) return true;
  if (a === 0x7f && b === 0x45 && c === 0x4c && d === 0x46) return true;
  if (a === 0x23 && b === 0x21) return true;
  const word = (a ?? 0) * 2 ** 24 + (b ?? 0) * 2 ** 16 + (c ?? 0) * 2 ** 8 + (d ?? 0);
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(word);
}

/** True for executables, installers and scripts, whatever the file is called (extension, MIME type or contents). */
export function isExecutableAttachment(attachment: InboundAttachment): boolean {
  const extension = /\.([a-z0-9]+)$/i.exec(attachment.name.trim())?.[1]?.toLowerCase();
  if (extension && EXECUTABLE_EXTENSIONS.has(extension)) return true;
  if (EXECUTABLE_MIME.test(attachment.mime)) return true;
  return hasExecutableMagic(attachment.data);
}

/** File name that is safe to show and store: no path separators, control characters or leading dots. */
export function safeFileName(name: string): string {
  const base = stripControlChars(name.replace(/[\\/]+/g, '_'))
    .replace(/^\.+/, '')
    .trim();
  return (base || 'attachment').slice(0, 120);
}

export interface AttachmentPlan {
  accepted: InboundAttachment[];
  dropped: DroppedAttachment[];
}

/**
 * Apply `LIMITS.mail` to inbound attachments: at most `maxAttachments` files, `maxAttachmentBytes` each,
 * `maxTotalAttachmentBytes` together, and no executables.
 */
export function planAttachments(attachments: readonly InboundAttachment[]): AttachmentPlan {
  const accepted: InboundAttachment[] = [];
  const dropped: DroppedAttachment[] = [];
  let total = 0;
  for (const attachment of attachments) {
    const name = safeFileName(attachment.name);
    if (attachment.data.length === 0) dropped.push({ name, reason: 'empty' });
    else if (isExecutableAttachment(attachment)) dropped.push({ name, reason: 'executable' });
    else if (accepted.length >= LIMITS.mail.maxAttachments)
      dropped.push({ name, reason: 'too_many' });
    else if (attachment.data.length > LIMITS.mail.maxAttachmentBytes)
      dropped.push({ name, reason: 'too_large' });
    else if (total + attachment.data.length > LIMITS.mail.maxTotalAttachmentBytes) {
      dropped.push({ name, reason: 'total_too_large' });
    } else {
      total += attachment.data.length;
      accepted.push({ ...attachment, name });
    }
  }
  return { accepted, dropped };
}

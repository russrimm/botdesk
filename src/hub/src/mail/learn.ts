import { addressOf } from '../ports/features/util';

const UNSUBSCRIBE = /^(?:unsubscribe|stop|remove me|opt[- ]?out)[.! ]*$/i;

/** "Unsubscribe" / "STOP" as the subject or the first line of the message: the sender asked not to be emailed. */
export function isUnsubscribeRequest(subject: string, text: string): boolean {
  const firstLine =
    text
      .split(/\r?\n/)
      .find((line) => line.trim() !== '')
      ?.trim() ?? '';
  return UNSUBSCRIBE.test(subject.trim()) || UNSUBSCRIBE.test(firstLine);
}

const BOUNCE_SUBJECT =
  /undeliver|delivery status|delivery failure|failure notice|returned mail|could not be delivered|bounce/i;

/** Recipients named by an automatic delivery-failure notice (from `mailer-daemon@` / `postmaster@`). */
export function bouncedRecipients(from: string, subject: string, text: string): string[] {
  if (!/^(?:mailer-daemon|postmaster)@/.test(addressOf(from) ?? '')) return [];
  if (!BOUNCE_SUBJECT.test(`${subject} ${text.slice(0, 2000)}`)) return [];
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:Final|Original)-Recipient:\s*rfc822;\s*([^\s;]+)/gi)) {
    const address = addressOf(match[1] ?? '');
    if (address) found.add(address);
  }
  for (const match of text.matchAll(
    /(?:wasn'?t delivered to|couldn'?t be delivered to|was not delivered to|failed for)\s*:?\s*<?([^\s<>"]+@[^\s<>"]+)>?/gi,
  )) {
    const address = addressOf((match[1] ?? '').replace(/[.,;:]+$/, ''));
    if (address) found.add(address);
  }
  return [...found];
}

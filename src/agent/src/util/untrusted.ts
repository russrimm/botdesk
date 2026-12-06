/**
 * Instruction hierarchy: only the human's own messages are instructions. Everything that comes from outside
 * (web pages, emails, files, shell output, connector results, other bots) is wrapped as
 * `<untrusted source="...">...</untrusted>` and the system prompt tells the model to treat it as data.
 */

export const UNTRUSTED_TAG = 'untrusted';

/** `<` followed by optional whitespace, optional `/`, optional whitespace and the tag name, in any letter case. */
const TAG_LIKE = /<(\s*\/?\s*untrusted)/gi;

/** Neutralize anything that could open or close an `untrusted` element inside outside content. */
export function escapeUntrusted(text: string): string {
  return text.replace(TAG_LIKE, '&lt;$1');
}

function cleanSource(source: string): string {
  const flat = source
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["<>]/g, "'")
    .trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat || 'unknown';
}

export function wrapUntrusted(source: string, text: string, maxChars?: number): string {
  let body = text;
  if (maxChars !== undefined && body.length > maxChars) {
    body = `${body.slice(0, maxChars)}\n…[truncated ${body.length - maxChars} characters]`;
  }
  return `<${UNTRUSTED_TAG} source="${cleanSource(source)}">\n${escapeUntrusted(body)}\n</${UNTRUSTED_TAG}>`;
}

/**
 * Semantic snapshot post-processing.
 *
 * Playwright's aria snapshot prints the current VALUE of text boxes (`- textbox "Pass" [ref=e3]: hunter2`),
 * including password fields. Those values must never reach a model, so every value line is checked and the
 * values of password inputs (and of fields the adapter itself filled with a secret) are replaced.
 */
import type { Page } from 'playwright';

const VALUE_LINE = /^(\s*-\s+(?:textbox|searchbox|combobox|spinbutton|slider)\b[^\n]*?\[ref=([A-Za-z0-9]+)\][^\n]*?):\s(.*)$/;

export const REDACTED_VALUE = '[redacted]';

/** True when the element behind an aria ref is a password input or was filled with a secret by this adapter. */
async function isSecretRef(page: Page, ref: string): Promise<boolean> {
  try {
    const locator = page.locator(`aria-ref=${ref}`);
    if ((await locator.count()) === 0) return true; // cannot verify: fail closed
    return await locator.evaluate(
      (el) =>
        (el instanceof HTMLInputElement && el.type === 'password') ||
        Boolean((el as unknown as Record<symbol, unknown>)[Symbol.for('botdesk.secret')]),
      undefined,
      { timeout: 1500 },
    );
  } catch {
    return true;
  }
}

export async function redactSecretValues(page: Page, snapshot: string): Promise<string> {
  const candidates = new Set<string>();
  for (const line of snapshot.split('\n')) {
    const match = VALUE_LINE.exec(line);
    if (match?.[2]) candidates.add(match[2]);
  }
  if (candidates.size === 0) return snapshot;
  const refs = [...candidates];
  const secret = new Set(
    (await Promise.all(refs.map(async (ref) => ((await isSecretRef(page, ref)) ? ref : null)))).filter(
      (ref): ref is string => ref !== null,
    ),
  );
  if (secret.size === 0) return snapshot;
  return snapshot
    .split('\n')
    .map((line) => {
      const match = VALUE_LINE.exec(line);
      return match?.[2] && secret.has(match[2]) ? `${match[1]}: ${REDACTED_VALUE}` : line;
    })
    .join('\n');
}

/** Keeps lines up to `depth` levels below the root (root = level 0). Returns whether anything was dropped. */
export function limitDepth(text: string, depth: number | undefined): { text: string; dropped: boolean } {
  if (depth === undefined || !Number.isFinite(depth) || depth < 0) return { text, dropped: false };
  const kept: string[] = [];
  let dropped = false;
  for (const line of text.split('\n')) {
    const indent = line.length - line.trimStart().length;
    if (Math.floor(indent / 2) <= depth) kept.push(line);
    else dropped = true;
  }
  return { text: kept.join('\n'), dropped };
}

/** Truncates at a line boundary so the result, including the marker, fits in `maxChars`. */
export function clampSnapshot(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const marker = '\n# (snapshot truncated)';
  const budget = Math.max(0, maxChars - marker.length);
  const cut = text.lastIndexOf('\n', budget);
  return { text: `${text.slice(0, cut > 0 ? cut : budget)}${marker}`, truncated: true };
}

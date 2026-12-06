/**
 * Optional model polish of a taught skill draft. The model sees only the already-sanitized draft (never the raw
 * demonstration), its output is checked against the draft, and anything that changes the structure or adds something new
 * is discarded in favor of the deterministic draft.
 */
import { z } from 'zod';
import { SKILL_LIMITS, looksLikeCredential, type SkillDraft } from '@botdesk/agent';
import type { HubContext } from '../context';
import { askJson } from '../ports/features/models';

export const SECTIONS = [
  '## When to use',
  '## Inputs and access',
  '## Steps',
  '## Validation',
  '## What to return',
  '## What requires approval',
] as const;

const PolishedSchema = z.object({
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
});

const URL_RE = /https?:\/\/[^\s)>\]"']+/gi;

/** Lines of one `## ` section (without the heading). */
function sectionLines(text: string, heading: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  return end < 0 ? rest : rest.slice(0, end);
}

const countMatching = (lines: string[], re: RegExp): number =>
  lines.filter((l) => re.test(l)).length;

/** Why a polished draft cannot replace the original, or undefined when it is fine. */
export function polishProblem(
  original: SkillDraft,
  polished: { name: string; description: string; instructions: string },
): string | undefined {
  const { name, description, instructions } = polished;
  if (!name.trim() || name.trim().length > SKILL_LIMITS.nameMax)
    return 'the name is empty or too long';
  if (!description.trim() || description.trim().length > SKILL_LIMITS.descriptionMax)
    return 'the description is empty or too long';
  if (instructions.length > SKILL_LIMITS.instructionsMax) return 'the instructions are too long';
  if (looksLikeCredential(`${name}\n${description}\n${instructions}`))
    return 'it contains credential-looking text';

  const headings = instructions
    .split('\n')
    .filter((l) => l.startsWith('## '))
    .map((l) => l.trim());
  if (headings.length !== SECTIONS.length || SECTIONS.some((s, i) => headings[i] !== s))
    return 'the sections changed';

  const stepRe = /^\s*\d+\.\s/;
  const originalSteps = countMatching(sectionLines(original.instructions, '## Steps'), stepRe);
  if (countMatching(sectionLines(instructions, '## Steps'), stepRe) !== originalSteps)
    return 'the number of steps changed';

  const known = new Set(original.instructions.match(URL_RE) ?? []);
  if ((instructions.match(URL_RE) ?? []).some((url) => !known.has(url)))
    return 'it added an address';

  for (const tool of ['vault_fill', 'request_takeover']) {
    const before = original.instructions.split(tool).length - 1;
    if (instructions.split(tool).length - 1 < before) return `it dropped a ${tool} instruction`;
  }
  const bullets = (text: string): number =>
    countMatching(sectionLines(text, '## What requires approval'), /^\s*-\s/);
  if (bullets(instructions) < bullets(original.instructions)) return 'it dropped an approval note';
  return undefined;
}

/** The polished draft when a model is available and its answer passes every check; otherwise the original. */
export async function polishDraft(
  ctx: HubContext,
  draft: SkillDraft,
  task: string,
): Promise<{ draft: SkillDraft; polished: boolean; note?: string }> {
  let answer: z.infer<typeof PolishedSchema> | undefined;
  try {
    answer = await askJson(ctx, {
      schema: PolishedSchema,
      name: 'teach_polish',
      instructions:
        'You improve the wording of a draft skill that was written from a recorded demonstration. Keep EXACTLY the same Markdown ' +
        'section headings in the same order and EXACTLY the same numbered steps in the same order: never add, remove, merge or ' +
        'reorder steps. You may clarify the wording, make the "When to use" description specific enough for a bot to decide when it ' +
        'applies, and replace values typed in the demonstration that are clearly specific to that one example (names, amounts, ' +
        'dates, search words) by short placeholders such as {customer name}, saying under "Inputs and access" that the user\'s ' +
        'request supplies them. Never add addresses, credentials, tools or actions that are not already in the draft, and never ' +
        'remove or weaken `vault_fill` or `request_takeover` instructions or approval notes.',
      input: `What the user said they were showing: ${task}\n\nDraft skill (name: ${draft.name}; description: ${draft.description}):\n\n${draft.instructions}`,
      maxOutputTokens: 4000,
    });
  } catch {
    return {
      draft,
      polished: false,
      note: 'The skill was drafted without model polish (the model could not be reached).',
    };
  }
  if (!answer) return { draft, polished: false };
  const problem = polishProblem(draft, answer);
  if (problem)
    return { draft, polished: false, note: `The model's rewording was not used (${problem}).` };
  return {
    draft: {
      ...draft,
      name: answer.name.trim(),
      description: answer.description.trim(),
      instructions: answer.instructions,
    },
    polished: true,
  };
}

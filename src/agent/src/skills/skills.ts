import type { Skill, SkillInput } from '@botdesk/shared';
import { looksLikeCredential } from '../util/patterns';
import { oneLine } from '../util/text';

export const SKILL_LIMITS = {
  nameMax: 80,
  descriptionMin: 10,
  descriptionMax: 300,
  instructionsMax: 20_000,
} as const;

export type SkillCheck = { ok: true; value: SkillInput } | { ok: false; error: string };

/** A skill needs a name, a description (the bot uses it to decide when the skill applies) and instructions. */
export function validateSkillInput(input: {
  name: string;
  description: string;
  instructions: string;
}): SkillCheck {
  const name = oneLine(input.name, SKILL_LIMITS.nameMax + 1);
  const description = input.description.replace(/\s+/g, ' ').trim();
  const instructions = input.instructions.trim();
  if (!name) return { ok: false, error: 'A skill needs a name.' };
  if (name.length > SKILL_LIMITS.nameMax)
    return {
      ok: false,
      error: `The skill name can be at most ${SKILL_LIMITS.nameMax} characters.`,
    };
  if (!description) {
    return {
      ok: false,
      error:
        'A skill needs a description: say when the skill should be used. Bots use it to decide when it applies.',
    };
  }
  if (description.length < SKILL_LIMITS.descriptionMin) {
    return {
      ok: false,
      error:
        'The description is too short to tell when the skill applies. Describe when to use it.',
    };
  }
  if (description.length > SKILL_LIMITS.descriptionMax) {
    return {
      ok: false,
      error: `The description can be at most ${SKILL_LIMITS.descriptionMax} characters.`,
    };
  }
  if (!instructions) return { ok: false, error: 'A skill needs instructions.' };
  if (instructions.length > SKILL_LIMITS.instructionsMax) {
    return {
      ok: false,
      error: `The instructions can be at most ${SKILL_LIMITS.instructionsMax} characters.`,
    };
  }
  if (looksLikeCredential(instructions) || looksLikeCredential(description)) {
    return {
      ok: false,
      error:
        'Skills must not contain passwords, tokens or card numbers. Refer to the vault instead.',
    };
  }
  return { ok: true, value: { name, description, instructions } };
}

/** Skills a bot may use: enabled for it and not waiting for review. */
export function enabledSkills(
  all: readonly Skill[],
  bot: { enabledSkillIds: readonly string[] },
): Skill[] {
  const ids = new Set(bot.enabledSkillIds);
  return all.filter((s) => ids.has(s.id) && !s.draft);
}

export function findSkill(skills: readonly Skill[], nameOrId: string): Skill | undefined {
  const q = nameOrId.trim().toLowerCase();
  return skills.find((s) => s.id === nameOrId || s.name.toLowerCase() === q);
}

export function formatSkillsForPrompt(skills: readonly Skill[]): string {
  if (skills.length === 0) return '';
  return skills
    .map((s) => `- ${s.name}: ${oneLine(s.description, SKILL_LIMITS.descriptionMax)}`)
    .join('\n');
}

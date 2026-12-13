import { BotdeskError, newId, type Id, type Skill, type SkillInput, type SkillOrigin } from '@botdesk/shared';
import { validateSkillInput } from '@botdesk/agent';
import type { HubContext } from '../context';
import { createMonotonicClock, getOwned } from '../util/docs';
import type { BotsServiceImpl } from './bots';
import type { SkillService } from './types';

export const SKILLS_COLLECTION = 'skills';
export const MAX_SKILLS_PER_USER = 200;

/** `authorBotId` is internal: the bot that wrote a skill, so publishing a draft can enable it for that bot. */
type StoredSkill = Skill & { authorBotId?: Id };

function toSkill(doc: StoredSkill): Skill {
  const { authorBotId: _author, ...skill } = doc;
  return skill;
}

function validated(input: { name: string; description: string; instructions: string }): SkillInput {
  const check = validateSkillInput(input);
  if (!check.ok) throw new BotdeskError('bad_request', check.error, 400);
  return check.value;
}

export class SkillsServiceImpl implements SkillService {
  readonly #clock = createMonotonicClock();

  constructor(
    private readonly hub: HubContext,
    private readonly bots: BotsServiceImpl,
  ) {}

  async list(userId: Id): Promise<Skill[]> {
    const docs = await this.hub.store.list<StoredSkill>(SKILLS_COLLECTION, { userId, orderBy: { field: 'createdAt' } });
    return docs.map(toSkill);
  }

  async get(userId: Id, skillId: Id): Promise<Skill | undefined> {
    const doc = await this.hub.store.get<StoredSkill>(SKILLS_COLLECTION, skillId);
    return doc && doc.userId === userId ? toSkill(doc) : undefined;
  }

  async save(
    userId: Id,
    input: {
      name: string;
      description: string;
      instructions: string;
      source: Skill['source'];
      draft?: boolean;
      botId?: Id;
      /** Where an imported skill came from. */
      origin?: SkillOrigin;
    },
  ): Promise<Skill> {
    const value = validated(input);
    const count = await this.hub.store.count(SKILLS_COLLECTION, { userId });
    if (count >= MAX_SKILLS_PER_USER) {
      throw new BotdeskError('limit_exceeded', `You can have at most ${MAX_SKILLS_PER_USER} skills`, 422);
    }
    const now = this.#clock();
    const doc: StoredSkill = {
      id: newId('skl'),
      userId,
      name: value.name,
      description: value.description,
      instructions: value.instructions,
      source: input.source,
      draft: input.draft ?? false,
      ...(input.origin ? { origin: input.origin } : {}),
      createdAt: now,
      updatedAt: now,
      ...(input.botId ? { authorBotId: input.botId } : {}),
    };
    await this.hub.store.put(SKILLS_COLLECTION, doc);
    if (!doc.draft && input.botId) await this.bots.enableSkill(userId, input.botId, doc.id);
    return toSkill(doc);
  }

  async update(
    userId: Id,
    skillId: Id,
    patch: Partial<SkillInput> & { draft?: boolean },
  ): Promise<Skill> {
    const current = await getOwned<StoredSkill>(this.hub.store, SKILLS_COLLECTION, userId, skillId, 'Skill');
    const value = validated({
      name: patch.name ?? current.name,
      description: patch.description ?? current.description,
      instructions: patch.instructions ?? current.instructions,
    });
    const next: StoredSkill = {
      ...current,
      ...value,
      draft: patch.draft ?? current.draft,
      updatedAt: this.#clock(),
    };
    await this.hub.store.put(SKILLS_COLLECTION, next);
    // Publishing a draft written by a bot makes it usable by that bot.
    if (current.draft && !next.draft && next.authorBotId) await this.bots.enableSkill(userId, next.authorBotId, next.id);
    return toSkill(next);
  }

  async delete(userId: Id, skillId: Id): Promise<void> {
    await getOwned<StoredSkill>(this.hub.store, SKILLS_COLLECTION, userId, skillId, 'Skill');
    await this.hub.store.delete(SKILLS_COLLECTION, skillId);
    await this.bots.removeSkillEverywhere(userId, skillId);
  }
}

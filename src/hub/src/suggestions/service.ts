/**
 * Suggestions: ideas the primary bot offers (a routine, a connector, a skill). A suggestion NEVER does anything by itself:
 * accepting it is a human decision, and only then is the routine / connector / skill created through the normal services
 * (with all their validation and limits).
 *
 * Routine suggestion payloads (all optional except a way to say when to run):
 *   { name?, instruction?, everyMinutes? | cron? (+ timezone?) | triggers?, skillIds? }   -> creates a routine
 *   { routineId, addTriggers?, dropSchedules? }                                           -> changes the triggers of an existing routine
 * Connector payload: { catalogId }.  Skill payload: { name, description, instructions } (saved as a DRAFT to review).
 */
import {
  BotdeskError,
  newId,
  nowIso,
  type Id,
  type RoutineTrigger,
  type Suggestion,
} from '@botdesk/shared';
import type { HubContext } from '../context';
import { getService, SERVICE_KEYS, type SkillService } from '../services/types';
import type { ConnectorServiceImpl } from '../connectors/service';
import { findCatalogEntry } from '../connectors/catalog';
import type { RoutineServiceImpl } from '../routines/service';
import { INSTRUCTION_MAX, NAME_MAX } from '../routines/validation';
import {
  audit,
  optionalService,
  publish,
  requireBot,
  userSettings,
} from '../ports/features/core-services';
import { Mutex, oneLine } from '../ports/features/util';

export const SUGGESTION_SERVICE_KEY = 'suggestions';
export const SUGGESTIONS_COLLECTION = 'suggestions';

export const TITLE_MAX = 100;
export const DESCRIPTION_MAX = 1500;
const PAYLOAD_MAX_BYTES = 8 * 1024;
/** Handled suggestions kept per user (the newest); they stay visible in the list as history. */
const KEEP_HANDLED = 100;
/** The bot stops proposing while this many are waiting for an answer. */
export const MAX_PENDING = 8;

export interface SuggestionDoc extends Suggestion {
  /** Identity of the idea, used to avoid proposing it twice. */
  fingerprint: string;
  handledAt?: string;
}

export interface SuggestionDraft {
  botId: Id;
  kind: Suggestion['kind'];
  title: string;
  description: string;
  payload: Record<string, unknown>;
  fingerprint: string;
}

export type ProposeResult =
  | { created: true; suggestion: Suggestion }
  | { created: false; reason: 'duplicate' | 'too_many_pending' };

/** The shape of a routine suggestion's payload (everything optional; checked when accepted). */
export interface RoutinePayload {
  name?: string;
  instruction?: string;
  everyMinutes?: number;
  cron?: string;
  timezone?: string;
  triggers?: RoutineTrigger[];
  skillIds?: string[];
  routineId?: string;
  addTriggers?: RoutineTrigger[];
  dropSchedules?: boolean;
}

const bad = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);

export function publicSuggestion(doc: SuggestionDoc): Suggestion {
  return {
    id: doc.id,
    userId: doc.userId,
    botId: doc.botId,
    kind: doc.kind,
    title: doc.title,
    description: doc.description,
    payload: doc.payload,
    status: doc.status,
    createdAt: doc.createdAt,
  };
}

const text = (value: unknown, max: number, what: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw bad(`${what} is required.`);
  if (value.trim().length > max) throw bad(`${what} can be up to ${max} characters.`);
  return value.trim();
};

/** Check a draft before it is stored, so everything pending can actually be accepted. */
export function validateDraft(draft: SuggestionDraft): SuggestionDraft {
  if (!['routine', 'connector', 'skill'].includes(draft.kind))
    throw bad('Unknown suggestion kind.');
  const title = text(draft.title, TITLE_MAX, 'The title');
  const description = text(draft.description, DESCRIPTION_MAX, 'The description');
  const payload = draft.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
    throw bad('The payload must be an object.');
  if (JSON.stringify(payload).length > PAYLOAD_MAX_BYTES) throw bad('The payload is too large.');
  if (draft.kind === 'connector') {
    const catalogId = text(payload['catalogId'], 60, 'The connector');
    if (!findCatalogEntry(catalogId)) throw bad('That connector is not in the catalog.');
  } else if (draft.kind === 'skill') {
    text(payload['name'], NAME_MAX, 'The skill name');
    text(payload['description'], 300, 'The skill description');
    text(payload['instructions'], INSTRUCTION_MAX, 'The skill instructions');
  } else {
    const p = payload as RoutinePayload;
    if (p.routineId !== undefined) {
      text(p.routineId, 100, 'The routine');
      if (!Array.isArray(p.addTriggers) || p.addTriggers.length === 0)
        throw bad('Say which triggers to add.');
    } else if (p.everyMinutes === undefined && p.cron === undefined && p.triggers === undefined) {
      throw bad('A routine suggestion needs a schedule or triggers.');
    }
  }
  return { ...draft, title, description };
}

export class SuggestionServiceImpl {
  readonly #ctx: HubContext;
  readonly #lock = new Mutex();

  constructor(ctx: HubContext) {
    this.#ctx = ctx;
  }

  // --- reading --------------------------------------------------------------

  /** Every suggestion of the user, newest first, in all states. */
  async #docs(userId: Id): Promise<SuggestionDoc[]> {
    return this.#ctx.store.list<SuggestionDoc>(SUGGESTIONS_COLLECTION, {
      userId,
      orderBy: { field: 'createdAt', dir: 'desc' },
      limit: 500,
    });
  }

  async list(userId: Id): Promise<Suggestion[]> {
    return (await this.#docs(userId)).map(publicSuggestion);
  }

  /** Suggestions with their fingerprints, for the initiative job's duplicate check. */
  known(userId: Id): Promise<SuggestionDoc[]> {
    return this.#docs(userId);
  }

  async #doc(userId: Id, id: Id): Promise<SuggestionDoc> {
    const doc = await this.#ctx.store.get<SuggestionDoc>(SUGGESTIONS_COLLECTION, id);
    if (!doc || doc.userId !== userId)
      throw new BotdeskError('not_found', 'Suggestion not found', 404);
    return doc;
  }

  async get(userId: Id, id: Id): Promise<Suggestion> {
    return publicSuggestion(await this.#doc(userId, id));
  }

  // --- creating -------------------------------------------------------------

  /** Store a new suggestion unless the same idea is already known (in any state) or too many are waiting. */
  propose(userId: Id, draft: SuggestionDraft): Promise<ProposeResult> {
    return this.#lock.run(async () => {
      const valid = validateDraft(draft);
      const bot = await requireBot(this.#ctx, userId, valid.botId);
      const docs = await this.#docs(userId);
      if (docs.some((d) => d.fingerprint === valid.fingerprint))
        return { created: false, reason: 'duplicate' };
      if (docs.filter((d) => d.status === 'pending').length >= MAX_PENDING)
        return { created: false, reason: 'too_many_pending' };
      const doc: SuggestionDoc = {
        id: newId('sug'),
        userId,
        botId: bot.id,
        kind: valid.kind,
        title: valid.title,
        description: valid.description,
        payload: valid.payload,
        status: 'pending',
        createdAt: nowIso(),
        fingerprint: valid.fingerprint,
      };
      await this.#ctx.store.put(SUGGESTIONS_COLLECTION, doc);
      const suggestion = publicSuggestion(doc);
      publish(this.#ctx, userId, { type: 'suggestion.updated', suggestion });
      await audit(
        this.#ctx,
        userId,
        'suggestion.created',
        { suggestionId: doc.id, kind: doc.kind },
        bot.id,
      );
      await this.#pruneHandled(docs);
      return { created: true, suggestion };
    });
  }

  /** The list stays a short history: only the newest handled suggestions are kept. */
  async #pruneHandled(docs: SuggestionDoc[]): Promise<void> {
    const handled = docs.filter((d) => d.status !== 'pending');
    for (const old of handled.slice(KEEP_HANDLED))
      await this.#ctx.store.delete(SUGGESTIONS_COLLECTION, old.id);
  }

  // --- deciding -------------------------------------------------------------

  accept(userId: Id, id: Id): Promise<Suggestion> {
    return this.#lock.run(async () => {
      const doc = await this.#doc(userId, id);
      if (doc.status !== 'pending')
        throw new BotdeskError('conflict', 'This suggestion was already handled.', 409);
      await this.#apply(doc);
      const next: SuggestionDoc = { ...doc, status: 'accepted', handledAt: nowIso() };
      return this.#settle(next, 'suggestion.accepted');
    });
  }

  dismiss(userId: Id, id: Id): Promise<Suggestion> {
    return this.#lock.run(async () => {
      const doc = await this.#doc(userId, id);
      if (doc.status === 'dismissed') return publicSuggestion(doc);
      if (doc.status === 'accepted')
        throw new BotdeskError('conflict', 'This suggestion was already accepted.', 409);
      return this.#settle(
        { ...doc, status: 'dismissed', handledAt: nowIso() },
        'suggestion.dismissed',
      );
    });
  }

  async #settle(doc: SuggestionDoc, auditKind: string): Promise<Suggestion> {
    await this.#ctx.store.put(SUGGESTIONS_COLLECTION, doc);
    const suggestion = publicSuggestion(doc);
    publish(this.#ctx, doc.userId, { type: 'suggestion.updated', suggestion });
    await audit(
      this.#ctx,
      doc.userId,
      auditKind,
      { suggestionId: doc.id, kind: doc.kind },
      doc.botId,
    );
    return suggestion;
  }

  /** Drop a suggestion whose target is gone so it does not sit in the inbox forever. */
  async #retire(doc: SuggestionDoc): Promise<void> {
    await this.#settle(
      { ...doc, status: 'dismissed', handledAt: nowIso() },
      'suggestion.dismissed',
    );
  }

  async #apply(doc: SuggestionDoc): Promise<void> {
    if (doc.kind === 'routine') return this.#applyRoutine(doc);
    if (doc.kind === 'connector') return this.#applyConnector(doc);
    return this.#applySkill(doc);
  }

  async #applyRoutine(doc: SuggestionDoc): Promise<void> {
    const routines = getService<RoutineServiceImpl>(this.#ctx, SERVICE_KEYS.routines);
    const p = doc.payload as RoutinePayload;
    if (p.routineId !== undefined) {
      const current = await routines.get(doc.userId, p.routineId).catch((err: unknown) => {
        if (err instanceof BotdeskError && err.code === 'not_found') return undefined;
        throw err;
      });
      if (!current) {
        await this.#retire(doc);
        throw new BotdeskError(
          'not_found',
          'That routine no longer exists, so this suggestion was removed.',
          404,
        );
      }
      const kept =
        p.dropSchedules === true
          ? current.triggers.filter((t) => t.type !== 'schedule')
          : current.triggers;
      await routines.update(doc.userId, current.id, {
        triggers: [...kept, ...(p.addTriggers ?? [])],
      });
      return;
    }
    const triggers = p.triggers ?? (await this.#scheduleOf(doc.userId, p));
    await routines.create(doc.userId, {
      botId: doc.botId,
      name: oneLine(typeof p.name === 'string' && p.name.trim() ? p.name : doc.title, NAME_MAX),
      instruction:
        typeof p.instruction === 'string' && p.instruction.trim() ? p.instruction : doc.description,
      ...(Array.isArray(p.skillIds) ? { skillIds: p.skillIds } : {}),
      triggers,
    });
  }

  async #scheduleOf(userId: Id, p: RoutinePayload): Promise<RoutineTrigger[]> {
    const timezone =
      typeof p.timezone === 'string' && p.timezone
        ? p.timezone
        : (await userSettings(this.#ctx, userId)).timezone;
    if (typeof p.cron === 'string' && p.cron.trim())
      return [{ type: 'schedule', cron: p.cron, timezone }];
    if (typeof p.everyMinutes === 'number')
      return [{ type: 'schedule', everyMinutes: p.everyMinutes, timezone }];
    throw bad(
      'This suggestion does not say when to run. Create the routine yourself on the Routines page.',
    );
  }

  async #applyConnector(doc: SuggestionDoc): Promise<void> {
    const connectors = optionalService<ConnectorServiceImpl>(this.#ctx, SERVICE_KEYS.connectors);
    if (!connectors) throw new BotdeskError('internal', 'Connectors are not available.', 503);
    try {
      await connectors.installCatalog(doc.userId, String(doc.payload['catalogId']));
    } catch (err) {
      // Already installed: nothing left to do.
      if (!(err instanceof BotdeskError && err.code === 'conflict')) throw err;
    }
  }

  /** A suggested skill is saved as a draft: the human reads and publishes it on the Skills page. */
  async #applySkill(doc: SuggestionDoc): Promise<void> {
    const skills = optionalService<SkillService>(this.#ctx, SERVICE_KEYS.skills);
    if (!skills) throw new BotdeskError('internal', 'Skills are not available.', 503);
    const p = doc.payload;
    await skills.save(doc.userId, {
      name: String(p['name']),
      description: String(p['description']),
      instructions: String(p['instructions']),
      source: 'bot',
      draft: true,
      botId: doc.botId,
    });
  }

  // --- housekeeping ---------------------------------------------------------

  /** A deleted bot takes its suggestions with it. */
  async removeForBot(botId: Id): Promise<number> {
    return this.#ctx.store.deleteWhere(SUGGESTIONS_COLLECTION, { where: { botId } });
  }
}

/**
 * Teach by demonstration. The human takes over the bot's screen and does a task once; hub-core forwards every input event
 * to the `inputTap` registered here. A per-recording `TraceBuilder` turns those events into steps (never keeping passwords or
 * other secrets, see `trace.ts`), and on stop the steps become a DRAFT skill through the agent's `draftSkillFromRecording`,
 * optionally polished by a cheap model call that only ever sees the sanitized draft.
 *
 * Recordings are rows in the `recordings` collection (status only). The steps live in memory for the length of the
 * demonstration and are never persisted; a hub restart marks open recordings as failed.
 */
import {
  draftSkillFromRecording,
  SKILL_LIMITS,
  type RecordingTrace,
  type SkillDraft,
} from '@botdesk/agent';
import {
  BotdeskError,
  LIMITS,
  newId,
  type Computer,
  type HumanInputEvent,
  type Id,
  type Recording,
  type ScreenState,
} from '@botdesk/shared';
import type { HubContext } from '../context';
import type { ScreenInputTap } from '../services/types';
import {
  artifactService,
  audit,
  computerService,
  notifyUser,
  publish,
  requireBot,
  skillService,
  takeoverService,
} from '../ports/features/core-services';
import {
  errorMessage,
  isoAt,
  oneLine,
  systemNow,
  withTimeout,
  type Now,
} from '../ports/features/util';
import { polishDraft } from './polish';
import { TraceBuilder, sanitizeUrl, type KeyMoment, type TraceStats } from './trace';

export const RECORDING_SERVICE_KEY = 'recordings';
export const RECORDINGS_COLLECTION = 'recordings';

const DESCRIPTION_MAX = 500;
const MAX_KEY_FRAMES = 30;
const MAX_FRAME_BYTES = 6 * 1024 * 1024;
const FRAMES_IN_FLIGHT = 2;
const PROCESS_TIMEOUT_MS = 10_000;
/** How long `stop` waits for the queue of already received input to be processed before answering. */
const DRAIN_BEFORE_ANSWER_MS = 1500;

export interface RecordingDoc extends Recording {
  /** Screenshots taken at clicks and Enter, kept as the user's artifacts (not part of the public recording). */
  keyFrames?: { stepIndex: number; artifactId: string; url: string }[];
}

export interface RecordingServiceOptions {
  now?: Now;
  /** Maximum length of one demonstration (default `LIMITS.teach.maxRecordingMs`). */
  maxMs?: number;
  /** Ask a cheap model to improve the wording of the draft (default true; skipped when no model is available). */
  polish?: boolean;
  describeTimeoutMs?: number;
  /** Wait this long after a click before taking its key frame (default 250 ms). */
  frameDelayMs?: number;
}

export interface StartResult {
  recording: Recording;
  screen: ScreenState;
  /** Things the human should know before demonstrating (an extra field; the PWA may ignore it). */
  warnings: string[];
}

export interface StopResult {
  recording: Recording;
  /** What was deliberately NOT recorded (an extra field; the PWA may ignore it). */
  warnings: string[];
}

interface Session {
  id: Id;
  userId: Id;
  botId: Id;
  screenId: Id;
  description: string;
  key: string;
  builder: TraceBuilder;
  computer: Computer | undefined;
  startUrl: string | undefined;
  timer: NodeJS.Timeout | undefined;
  unsubscribe: (() => void) | undefined;
  closed: boolean;
  frames: NonNullable<RecordingDoc['keyFrames']>;
  frameBytes: number;
  frameTasks: Set<Promise<void>>;
  inFlight: number;
}

export const publicRecording = (doc: RecordingDoc): Recording => ({
  id: doc.id,
  userId: doc.userId,
  botId: doc.botId,
  screenId: doc.screenId,
  description: doc.description,
  status: doc.status,
  startedAt: doc.startedAt,
  maxMs: doc.maxMs,
  ...(doc.skillId ? { skillId: doc.skillId } : {}),
  ...(doc.error ? { error: doc.error } : {}),
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What the human is told after stopping: what was held back so that no secret ends up in a skill. */
export function stopWarnings(stats: TraceStats): string[] {
  const out: string[] = [];
  if (stats.passwordChars > 0)
    out.push(
      'Text typed into password fields was not recorded. The skill signs in with your saved login or asks you to take over.',
    );
  if (stats.sensitiveChars > 0)
    out.push('Text typed into code, card or ID fields was replaced by a placeholder.');
  if (stats.unknownChars > 0) {
    out.push(
      'Some typing was not recorded because the field could not be identified (it might have been a password). Click a field before typing in it so the Bot can learn what goes there.',
    );
  }
  if (stats.droppedEvents > 0) out.push('Some of your actions arrived too quickly to be recorded.');
  if (stats.truncated)
    out.push('The demonstration was longer than a skill can hold; only the first part was kept.');
  return out;
}

export class RecordingServiceImpl implements ScreenInputTap {
  readonly #ctx: HubContext;
  readonly #now: Now;
  readonly #maxMs: number;
  readonly #polish: boolean;
  readonly #describeTimeoutMs: number;
  readonly #frameDelayMs: number;
  readonly #starting = new Set<Id>();
  readonly #sessions = new Map<Id, Session>();
  readonly #byScreen = new Map<string, Session>();
  readonly #background = new Set<Promise<void>>();

  constructor(ctx: HubContext, options: RecordingServiceOptions = {}) {
    this.#ctx = ctx;
    this.#now = options.now ?? systemNow;
    this.#maxMs = options.maxMs ?? LIMITS.teach.maxRecordingMs;
    this.#polish = options.polish ?? true;
    this.#describeTimeoutMs = options.describeTimeoutMs ?? 3000;
    this.#frameDelayMs = options.frameDelayMs ?? 250;
  }

  // --- storage --------------------------------------------------------------

  async #doc(userId: Id, id: Id): Promise<RecordingDoc> {
    const doc = await this.#ctx.store.get<RecordingDoc>(RECORDINGS_COLLECTION, id);
    if (!doc || doc.userId !== userId)
      throw new BotdeskError('not_found', 'Recording not found', 404);
    return doc;
  }

  async #save(doc: RecordingDoc): Promise<RecordingDoc> {
    await this.#ctx.store.put(RECORDINGS_COLLECTION, doc);
    publish(this.#ctx, doc.userId, { type: 'recording.updated', recording: publicRecording(doc) });
    return doc;
  }

  async get(userId: Id, recordingId: Id): Promise<Recording> {
    return publicRecording(await this.#doc(userId, recordingId));
  }

  // --- starting -------------------------------------------------------------

  async start(userId: Id, botId: Id, input: { description?: unknown }): Promise<StartResult> {
    const description =
      typeof input.description === 'string' ? oneLine(input.description, DESCRIPTION_MAX) : '';
    if (!description)
      throw new BotdeskError('bad_request', 'Describe the task you’re about to show.', 400);
    const bot = await requireBot(this.#ctx, userId, botId);
    if (
      this.#starting.has(userId) ||
      [...this.#sessions.values()].some((s) => s.userId === userId && !s.closed)
    ) {
      throw new BotdeskError(
        'conflict',
        'You are already recording a demonstration. Stop it first.',
        409,
      );
    }
    this.#starting.add(userId);
    try {
      const screen = await computerService(this.#ctx).ensureScreen(userId, bot.id);
      const controlled = await takeoverService(this.#ctx).takeControl(userId, screen.id);
      try {
        return await this.#begin(userId, bot.id, controlled, description);
      } catch (err) {
        await takeoverService(this.#ctx)
          .releaseControl(userId, screen.id)
          .catch(() => undefined);
        throw err;
      }
    } finally {
      this.#starting.delete(userId);
    }
  }

  async #begin(
    userId: Id,
    botId: Id,
    screen: ScreenState,
    description: string,
  ): Promise<StartResult> {
    const computer = computerService(this.#ctx).rawComputer(userId);
    const id = newId('rec');
    const session: Session = {
      id,
      userId,
      botId,
      screenId: screen.id,
      description,
      key: `${userId}:${screen.id}`,
      builder: new TraceBuilder({
        describe: async (x, y) => {
          const current = session.computer;
          return current?.describeAt ? current.describeAt(session.screenId, x, y) : null;
        },
        now: this.#now,
        describeTimeoutMs: this.#describeTimeoutMs,
        onKeyMoment: (moment) => this.#captureFrame(session, moment),
      }),
      computer,
      startUrl: sanitizeUrl(screen.url),
      timer: undefined,
      unsubscribe: undefined,
      closed: false,
      frames: [],
      frameBytes: 0,
      frameTasks: new Set(),
      inFlight: 0,
    };
    session.builder.setStartUrl(screen.url);
    this.#attach(session);

    const doc: RecordingDoc = {
      id,
      userId,
      botId,
      screenId: screen.id,
      description,
      status: 'recording',
      startedAt: isoAt(this.#now()),
      maxMs: this.#maxMs,
    };
    await this.#save(doc);
    this.#sessions.set(id, session);
    this.#byScreen.set(session.key, session);
    session.timer = setTimeout(() => void this.#autoStop(session), this.#maxMs);
    session.timer.unref();
    await audit(
      this.#ctx,
      userId,
      'teach.started',
      { recordingId: id, screenId: screen.id },
      botId,
    );

    const warnings = [
      'Passwords and other typed secrets are never recorded. Sign in with your saved login, or let the Bot ask you to take over.',
    ];
    if (!computer?.describeAt) {
      warnings.push(
        'This computer cannot describe what you click on, so typed text will not be recorded. The Bot will ask you for values instead.',
      );
    }
    return { recording: publicRecording(doc), screen, warnings };
  }

  /** Follow the page the demonstration happens on (navigations are steps unless a click or Enter caused them). */
  #attach(session: Session): void {
    session.unsubscribe?.();
    session.unsubscribe = session.computer?.on((event) => {
      if (event.type === 'navigated' && event.screenId === session.screenId && !session.closed)
        session.builder.navigated(event.url);
    });
  }

  // --- the tap --------------------------------------------------------------

  /** Called by hub-core for every input event while the human controls a screen. Fast, never throws. */
  onHumanInput(args: {
    userId: Id;
    screenId: Id;
    event: HumanInputEvent;
    computer: Computer;
  }): void {
    try {
      const session = this.#byScreen.get(`${args.userId}:${args.screenId}`);
      if (!session || session.closed) return;
      if (session.computer !== args.computer) {
        session.computer = args.computer;
        this.#attach(session);
      }
      session.builder.push(args.event);
    } catch {
      // The tap is advisory: it must never break take-over.
    }
  }

  // --- key frames -----------------------------------------------------------

  #captureFrame(session: Session, moment: KeyMoment): void {
    const computer = session.computer;
    if (moment.sensitive || !computer || session.closed) return;
    if (
      session.frames.length + session.inFlight >= MAX_KEY_FRAMES ||
      session.inFlight >= FRAMES_IN_FLIGHT ||
      session.frameBytes >= MAX_FRAME_BYTES
    )
      return;
    session.inFlight += 1;
    const task = (async (): Promise<void> => {
      try {
        if (this.#frameDelayMs > 0) await sleep(this.#frameDelayMs);
        if (session.closed) return;
        const frame = await computer.screenshot(session.screenId, { format: 'jpeg', quality: 45 });
        if (session.frameBytes + frame.data.byteLength > MAX_FRAME_BYTES) return;
        const saved = await artifactService(this.#ctx).save(
          session.userId,
          frame.data,
          frame.mime,
          `teach-${session.frames.length + 1}.jpg`,
        );
        session.frameBytes += frame.data.byteLength;
        session.frames.push({ stepIndex: moment.stepIndex, artifactId: saved.id, url: saved.url });
      } catch {
        // A missing key frame never fails a recording.
      } finally {
        session.inFlight -= 1;
      }
    })();
    session.frameTasks.add(task);
    void task.finally(() => session.frameTasks.delete(task));
  }

  // --- stopping -------------------------------------------------------------

  async stop(userId: Id, recordingId: Id): Promise<StopResult> {
    const doc = await this.#doc(userId, recordingId);
    const session = this.#sessions.get(recordingId);
    if (!session || session.closed || doc.status !== 'recording')
      return { recording: publicRecording(doc), warnings: [] };
    return this.#end(session, false);
  }

  async #autoStop(session: Session): Promise<void> {
    if (session.closed) return;
    await this.#end(session, true).catch((err: unknown) =>
      this.#ctx.log.warn({ err: errorMessage(err) }, 'teach auto-stop failed'),
    );
  }

  async #end(session: Session, auto: boolean): Promise<StopResult> {
    // From here on no new input is collected; what already arrived is still processed in order.
    session.closed = true;
    clearTimeout(session.timer);
    this.#byScreen.delete(session.key);
    const doc = await this.#doc(session.userId, session.id);
    const processing = await this.#save({ ...doc, status: 'processing' });
    // Hand the screen back right away: the human is done, drafting happens in the background.
    await takeoverService(this.#ctx)
      .releaseControl(session.userId, session.screenId)
      .catch((err: unknown) => {
        this.#ctx.log.warn({ err: errorMessage(err) }, 'teach could not release control');
      });
    await withTimeout(session.builder.idle(), DRAIN_BEFORE_ANSWER_MS);
    const warnings = stopWarnings(session.builder.stats());
    const work: Promise<void> = this.#finish(session, processing, auto).finally(() =>
      this.#background.delete(work),
    );
    this.#background.add(work);
    return { recording: publicRecording(processing), warnings };
  }

  async #finish(session: Session, doc: RecordingDoc, auto: boolean): Promise<void> {
    try {
      const built = await withTimeout(session.builder.finish(), PROCESS_TIMEOUT_MS);
      if (!built)
        throw new BotdeskError('internal', 'Processing the demonstration took too long.', 500);
      const { steps, stats } = built;
      await withTimeout(Promise.allSettled([...session.frameTasks]), PROCESS_TIMEOUT_MS / 2);
      session.unsubscribe?.();
      session.unsubscribe = undefined;
      if (steps.length === 0) {
        throw new BotdeskError(
          'bad_request',
          'Nothing was recorded. Take control of the screen, do the task once, then stop.',
          400,
        );
      }
      const end = await this.#endPage(session);
      const trace: RecordingTrace = {
        description: session.description,
        ...(session.startUrl ? { startUrl: session.startUrl } : {}),
        steps,
        ...(end.url ? { endUrl: end.url } : {}),
        ...(end.title ? { endTitle: end.title } : {}),
      };
      const drafted = await this.#draft(trace);
      const skill = await skillService(this.#ctx).save(session.userId, {
        ...drafted.draft,
        botId: session.botId,
      });
      const ready = await this.#save({
        ...doc,
        status: 'ready',
        skillId: skill.id,
        ...(session.frames.length > 0 ? { keyFrames: session.frames } : {}),
      });
      await audit(
        this.#ctx,
        session.userId,
        'teach.ready',
        {
          recordingId: ready.id,
          skillId: skill.id,
          steps: steps.length,
          keyFrames: session.frames.length,
          polished: drafted.polished,
          passwordFieldsRedacted: stats.passwordChars > 0,
          unknownFieldsRedacted: stats.unknownChars > 0,
        },
        session.botId,
      );
      await notifyUser(this.#ctx, {
        userId: session.userId,
        botId: session.botId,
        kind: 'done',
        title: 'Your draft skill is ready',
        body: `"${oneLine(skill.name, 60)}" was drafted from your demonstration. Review it on the Skills page${auto ? ' (the recording reached its time limit)' : ''}.`,
      });
    } catch (err) {
      const message =
        err instanceof BotdeskError
          ? err.message
          : 'The skill could not be drafted. Please try again.';
      if (!(err instanceof BotdeskError))
        this.#ctx.log.warn({ err: errorMessage(err) }, 'teach drafting failed');
      await this.#save({ ...doc, status: 'failed', error: message }).catch(() => undefined);
      await audit(
        this.#ctx,
        session.userId,
        'teach.failed',
        { recordingId: doc.id, reason: oneLine(message, 120) },
        session.botId,
      );
      await notifyUser(this.#ctx, {
        userId: session.userId,
        botId: session.botId,
        kind: 'error',
        title: 'The skill could not be drafted',
        body: message,
      });
    } finally {
      this.#sessions.delete(session.id);
    }
  }

  async #endPage(session: Session): Promise<{ url?: string; title?: string }> {
    try {
      const info = session.computer
        ? await withTimeout(session.computer.pageInfo(session.screenId), 3000)
        : undefined;
      const url = sanitizeUrl(info?.url);
      const title = info?.title ? oneLine(info.title, 120) : undefined;
      return { ...(url ? { url } : {}), ...(title ? { title } : {}) };
    } catch {
      return {};
    }
  }

  /** The deterministic draft, shortened to fit a skill, then polished by the model when one is available. */
  async #draft(trace: RecordingTrace): Promise<{ draft: SkillDraft; polished: boolean }> {
    let kept = trace.steps;
    let draft = draftSkillFromRecording(trace);
    while (draft.instructions.length > SKILL_LIMITS.instructionsMax && kept.length > 5) {
      kept = kept.slice(0, Math.floor(kept.length * 0.8));
      draft = draftSkillFromRecording({
        ...trace,
        steps: [
          ...kept,
          {
            kind: 'note',
            text: 'The demonstration continued, but only the first steps fit in this skill.',
          },
        ],
      });
    }
    if (!this.#polish) return { draft, polished: false };
    const result = await polishDraft(this.#ctx, draft, trace.description);
    return { draft: result.draft, polished: result.polished };
  }

  // --- lifecycle ------------------------------------------------------------

  /** Wait for drafting that is still running (tests and shutdown). */
  async whenIdle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  /** Recordings that were open when the hub stopped cannot continue: their steps were only in memory. */
  async recoverStale(): Promise<number> {
    const open = (
      await Promise.all(
        (['recording', 'processing'] as const).map((status) =>
          this.#ctx.store.list<RecordingDoc>(RECORDINGS_COLLECTION, {
            where: { status },
            limit: 1000,
          }),
        ),
      )
    )
      .flat()
      .filter((doc) => !this.#sessions.has(doc.id));
    for (const doc of open) {
      await this.#save({
        ...doc,
        status: 'failed',
        error: 'The hub restarted while this was in progress. Please record the task again.',
      });
    }
    return open.length;
  }

  #drop(session: Session): void {
    session.closed = true;
    clearTimeout(session.timer);
    session.unsubscribe?.();
    this.#byScreen.delete(session.key);
    this.#sessions.delete(session.id);
  }

  /** A deleted bot ends its recording (nothing is drafted) and takes its recording rows with it. */
  async removeForBot(botId: Id): Promise<void> {
    for (const session of [...this.#sessions.values()].filter((s) => s.botId === botId))
      this.#drop(session);
    await this.#ctx.store.deleteWhere(RECORDINGS_COLLECTION, { where: { botId } });
  }

  async close(): Promise<void> {
    for (const session of [...this.#sessions.values()].filter((s) => !s.closed)) {
      this.#drop(session);
      const doc = await this.#ctx.store.get<RecordingDoc>(RECORDINGS_COLLECTION, session.id);
      if (doc)
        await this.#save({
          ...doc,
          status: 'failed',
          error: 'The hub stopped while recording. Please record the task again.',
        }).catch(() => undefined);
    }
    await withTimeout(this.whenIdle(), PROCESS_TIMEOUT_MS);
  }
}

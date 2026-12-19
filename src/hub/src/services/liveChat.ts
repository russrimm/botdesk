import { randomUUID } from 'node:crypto';
import { BotdeskError } from '@botdesk/shared';
import { z } from 'zod';
import type { HubConfig } from '../config';
import type { DocStore } from '../store/doc-store';
import { DEFAULT_LIVE_PERSONA, livePersona, type LivePersona } from './liveChatPersonas';

export interface VoiceFragment {
  id: string;
  speaker: 'user' | 'assistant';
  delta: string;
  start_ms: number;
  end_ms: number;
}
export interface LiveChatSession {
  id: string;
  userId: string;
  botId: string;
  remoteId?: string;
  persona?: string;
  model: string;
  voice: string;
  status: 'connecting' | 'active' | 'closing' | 'closed';
  createdAt: string;
  endedAt?: string;
  reason?: string;
  confirmed: boolean;
  seconds?: number;
  fragments: VoiceFragment[];
}
export type LiveChatEvent =
  | { type: 'answer'; id: string; sdp: string }
  | { type: 'state'; status: LiveChatSession['status']; deadline: number }
  | { type: 'fragment'; fragment: VoiceFragment }
  | { type: 'closed'; confirmed: boolean; seconds?: number }
  | { type: 'error'; code: string; message: string };
export interface LivePeer { send(event: object): void; close(): void }
export interface LiveChatDependencies {
  store: DocStore;
  create(offer: string, signal: AbortSignal, persona?: LivePersona): Promise<{ remoteId: string; sdp: string }>;
  attach(id: string, receive: (event: unknown) => void, lost: () => void, signal: AbortSignal): Promise<LivePeer>;
  infer(context: string, signal: AbortSignal): Promise<string>;
  warn(code: string): void;
}
interface Active {
  doc: LiveChatSession;
  emit: (event: LiveChatEvent) => void;
  peer?: LivePeer;
  abort: AbortController;
  deadline: number;
  heartbeat: number;
  tick: ReturnType<typeof setInterval>;
  setup?: ReturnType<typeof setTimeout>;
  saveTimer?: ReturnType<typeof setTimeout>;
  closeTimer?: ReturnType<typeof setTimeout>;
  writes: Promise<void>;
  closing?: Promise<void>;
  finish?: () => void;
  seen: Set<string>;
  delegations: Set<string>;
  inferBusy: boolean;
  bytes: number;
  detach: () => void;
}

const caption = z.object({
  delta: z.string().min(1).max(16_384),
  start_ms: z.number().finite().nonnegative(),
  end_ms: z.number().finite().nonnegative(),
}).refine((v) => v.end_ms >= v.start_ms);
const usage = z.object({ seconds: z.number().finite().nonnegative() });
const object = z.object({ type: z.string() }).passthrough();
const MAX_DURATION = 300_000;
/** Azure can take about 20 seconds to create and attach a session; wait longer than that before giving up. */
const SETUP_TIMEOUT_MS = 30_000;

export class LiveChatService {
  #active = new Map<string, Active>();
  #attempts = new Map<string, { at: number; count: number }>();
  #disposed = false;
  constructor(readonly config: HubConfig['liveChat'], private readonly deps: LiveChatDependencies) {}

  async list(userId: string, botId: string): Promise<LiveChatSession[]> {
    const docs = await this.deps.store.list<LiveChatSession>('voice_sessions', {
      userId, where: { botId }, orderBy: { field: 'createdAt', dir: 'desc' }, limit: 10,
    });
    return docs.map((doc) => this.#active.has(doc.id) || doc.status === 'closed' ? doc : {
      ...doc, status: 'closed', confirmed: false, reason: 'Previous hub session ended without confirmed remote closure.',
    });
  }

  /** Ends the bot's open calls and deletes their saved captions: they go with the bot, like its conversation. */
  async removeForBot(userId: string, botId: string): Promise<void> {
    const open = [...this.#active.values()].filter((a) => a.doc.userId === userId && a.doc.botId === botId);
    await Promise.all(open.map((a) => this.#stop(a, 'Bot deleted.').catch(() => undefined)));
    await Promise.all(open.map((a) => a.writes.catch(() => undefined)));
    const docs = await this.deps.store.list<LiveChatSession>('voice_sessions', { userId, where: { botId } });
    for (const doc of docs) await this.deps.store.delete('voice_sessions', doc.id);
  }

  async start(userId: string, botId: string, offer: string, emit: (event: LiveChatEvent) => void, signal: AbortSignal, personaId: string = DEFAULT_LIVE_PERSONA): Promise<{ id: string; sdp: string }> {
    if (!this.config.enabled || !this.config.endpoint || this.#disposed) throw new BotdeskError('model_error', 'Native voice is not configured.', 503);
    if (!offer.trim() || Buffer.byteLength(offer) > 65_536) throw new BotdeskError('bad_request', 'A bounded SDP offer is required.', 400);
    const persona = livePersona(personaId);
    if (!persona) throw new BotdeskError('bad_request', 'Unknown voice persona.', 400);
    signal.throwIfAborted();
    if ([...this.#active.values()].some((s) => s.doc.userId === userId)) throw new BotdeskError('limit_exceeded', 'A voice session is already open.', 409);
    if (this.#active.size >= 2) throw new BotdeskError('limit_exceeded', 'The hub voice session limit is reached.', 429);
    const now = Date.now();
    for (const [id, budget] of this.#attempts) if (now - budget.at >= 60_000) this.#attempts.delete(id);
    const budget = this.#attempts.get(userId) ?? { at: now, count: 0 };
    if (budget.count >= 5) throw new BotdeskError('rate_limited', 'Voice start limit reached. Wait a minute.', 429);
    budget.count++; this.#attempts.set(userId, budget);
    const doc: LiveChatSession = {
      id: randomUUID(), userId, botId, persona: persona.id, model: this.config.deployment, voice: this.config.voice,
      status: 'connecting', createdAt: new Date(now).toISOString(), confirmed: false, fragments: [],
    };
    const a: Active = {
      doc, emit, abort: new AbortController(), deadline: now + MAX_DURATION, heartbeat: now,
      tick: setInterval(() => {
        if (Date.now() >= a.deadline - 3000) void this.#stop(a, 'Session time limit reached.');
        else if (a.doc.status === 'active' && Date.now() - a.heartbeat >= 15_000) void this.#stop(a, 'Browser connection lost.');
      }, 1000),
      writes: Promise.resolve(), seen: new Set(), delegations: new Set(), inferBusy: false, bytes: 0,
      detach: () => signal.removeEventListener('abort', cancel),
    };
    const cancel = (): void => { void this.#stop(a, 'Voice session canceled.'); };
    signal.addEventListener('abort', cancel, { once: true });
    this.#active.set(doc.id, a);
    a.setup = setTimeout(() => { void this.#stop(a, 'Voice connection timed out. Remote usage may be unconfirmed.'); }, SETUP_TIMEOUT_MS);
    emit({ type: 'state', status: 'connecting', deadline: a.deadline });
    try {
      await this.#save(a);
      a.abort.signal.throwIfAborted();
      const creation = this.deps.create(offer, a.abort.signal, persona).then(async (result) => {
        doc.remoteId = result.remoteId;
        if (a.abort.signal.aborted) {
          void this.#save(a).catch(() => this.#error(a, 'persistence_error', 'Late voice session history may be incomplete.'));
          void this.#closeUnattached(a, result.remoteId);
        }
        return result;
      });
      const result = await this.#abortable(creation, a.abort.signal);
      const attached = this.deps.attach(result.remoteId, (e) => this.#receive(a, e), () => { void this.#stop(a, 'Azure voice connection lost.'); }, a.abort.signal)
        .then((peer) => {
          if (a.abort.signal.aborted) { peer.send({ type: 'session.close' }); setTimeout(() => peer.close(), 3000); }
          return peer;
        });
      a.peer = await this.#abortable(attached, a.abort.signal);
      a.abort.signal.throwIfAborted();
      doc.status = 'active';
      a.heartbeat = Date.now();
      await this.#save(a);
      a.abort.signal.throwIfAborted();
      clearTimeout(a.setup);
      emit({ type: 'state', status: 'active', deadline: a.deadline });
      return { id: doc.id, sdp: result.sdp };
    } catch (error) {
      void this.#stop(a, 'Voice startup failed. Remote closure may be unconfirmed.');
      throw error;
    }
  }

  heartbeat(userId: string, id: string): void {
    const a = this.#owned(userId, id);
    a.heartbeat = Date.now();
  }
  async stop(userId: string, id: string, reason: string): Promise<void> {
    if (!this.#active.has(id)) {
      const saved = await this.deps.store.get<LiveChatSession>('voice_sessions', id);
      if (saved?.userId === userId && saved.status === 'closed') return;
    }
    return this.#stop(this.#owned(userId, id), reason);
  }
  async close(): Promise<void> {
    this.#disposed = true;
    await Promise.all([...this.#active.values()].map((a) => this.#stop(a, 'Hub shutting down.')));
  }
  #owned(userId: string, id: string): Active {
    const a = this.#active.get(id);
    if (!a || a.doc.userId !== userId) throw new BotdeskError('not_found', 'Voice session not found.', 404);
    return a;
  }
  #abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = (): void => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }
  #save(a: Active): Promise<void> {
    const snapshot = structuredClone(a.doc);
    a.writes = a.writes.then(async () => { await this.deps.store.put('voice_sessions', snapshot); });
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Voice persistence timed out; history may be incomplete.')), 2000);
    });
    return Promise.race([a.writes, timeout]).finally(() => clearTimeout(timer));
  }
  #scheduleSave(a: Active): void {
    if (a.saveTimer || a.doc.status === 'closed') return;
    a.saveTimer = setTimeout(() => {
      a.saveTimer = undefined;
      void this.#save(a).catch(() => {
        this.#error(a, 'persistence_error', 'Voice transcript could not be saved; history may be incomplete.');
        void this.#stop(a, 'Transcript persistence failed.');
      });
    }, 250);
  }
  #error(a: Active, code: string, message: string): void {
    this.deps.warn(code);
    a.emit({ type: 'error', code, message });
  }
  #receive(a: Active, raw: unknown): void {
    if (a.doc.status === 'closed') return;
    const envelope = object.safeParse(raw);
    if (!envelope.success) {
      this.#error(a, 'protocol_error', 'Azure returned an invalid voice event.');
      void this.#stop(a, 'Invalid voice event.'); return;
    }
    const e = envelope.data;
    if (e.type === 'session.closed') {
      const parsed = usage.safeParse(e['usage']);
      if (parsed.success) { a.doc.confirmed = true; a.doc.seconds = parsed.data.seconds; }
      void this.#finish(a); return;
    }
    if (a.doc.status === 'closing') return;
    if (e.type === 'session.usage.updated') {
      const parsed = usage.safeParse(e['usage']);
      if (parsed.success) { a.doc.seconds = parsed.data.seconds; this.#scheduleSave(a); }
    } else if (e.type === 'session.input_transcript.delta' || e.type === 'session.output_transcript.delta') {
      const parsed = caption.safeParse(e);
      if (!parsed.success) { this.#error(a, 'protocol_error', 'Invalid voice caption.'); void this.#stop(a, 'Invalid voice caption.'); return; }
      const speaker = e.type === 'session.input_transcript.delta' ? 'user' : 'assistant';
      const identity = typeof e['event_id'] === 'string' ? e['event_id'] : JSON.stringify([speaker, parsed.data]);
      if (a.seen.has(identity)) return;
      if (a.doc.fragments.length >= 500 || a.bytes + Buffer.byteLength(parsed.data.delta) > 65_536) {
        this.#error(a, 'limit_exceeded', 'Voice transcript limit reached.'); void this.#stop(a, 'Transcript limit reached.'); return;
      }
      a.seen.add(identity); a.bytes += Buffer.byteLength(parsed.data.delta);
      const fragment: VoiceFragment = { id: identity, speaker, ...parsed.data };
      a.doc.fragments.push(fragment);
      a.emit({ type: 'fragment', fragment }); this.#scheduleSave(a);
    } else if (e.type === 'session.delegation.created') {
      const parsed = z.object({ id: z.string().min(1).max(200), target: z.literal('client') }).safeParse(e['delegation']);
      if (!parsed.success || typeof e['offset_ms'] !== 'number' || !Number.isFinite(e['offset_ms'])) {
        this.#error(a, 'protocol_error', 'Unsupported voice delegation.'); void this.#stop(a, 'Unsupported delegation.'); return;
      }
      void this.#delegate(a, parsed.data.id, e['offset_ms']);
    } else if (e.type === 'session.updated') {
      const parsed = z.object({ delegation: z.object({ type: z.literal('client') }) }).safeParse(e['session']);
      if (!parsed.success) { this.#error(a, 'protocol_error', 'Voice configuration changed unexpectedly.'); void this.#stop(a, 'Unexpected voice configuration.'); }
    } else if (e.type === 'error') {
      this.#error(a, 'model_error', 'Azure voice reported an error. Stop and start a new session when ready.');
      void this.#stop(a, 'Azure voice error.');
    }
  }
  async #delegate(a: Active, id: string, offset: number): Promise<void> {
    if (a.delegations.has(id)) return;
    a.delegations.add(id);
    if (a.delegations.size > 200) { void this.#stop(a, 'Delegation limit reached.'); return; }
    const append = (content: string, quiet = false): void => {
      if (!a.abort.signal.aborted) a.peer?.send({ type: quiet ? 'session.thinking.append' : 'session.commentary.append', delegation_id: id, content });
    };
    if (a.inferBusy) { append('Another request is in progress; do not wait for this request.', true); return; }
    a.inferBusy = true;
    try {
      await this.#abortable(new Promise<void>((resolve) => setTimeout(resolve, 300)), a.abort.signal);
      const fragments = a.doc.fragments.filter((f) => f.end_ms <= offset).slice(-32);
      if (!fragments.some((f) => f.speaker === 'user')) { append('Please ask the user to clarify their question.'); return; }
      const timeout = Math.min(45_000, a.deadline - Date.now() - 3000);
      if (timeout <= 0) { void this.#stop(a, 'Session time limit reached.'); return; }
      const signal = AbortSignal.any([a.abort.signal, AbortSignal.timeout(timeout)]);
      const context = fragments.map((f) => `${f.speaker}: ${f.delta}`).join('\n').slice(-12_000);
      const text = await this.#abortable(this.deps.infer(context, signal), signal);
      if (a.doc.fragments.some((f) => f.speaker === 'user' && f.end_ms > offset)) {
        append('This request was superseded by newer user speech; do not say the obsolete answer.', true);
      } else if (text.trim()) append(text);
      else throw new Error('empty delegation');
    } catch {
      if (!a.abort.signal.aborted) {
        this.#error(a, 'delegation_error', 'The reasoning endpoint could not answer this request.');
        append('I could not complete that request. Please try again.');
      }
    } finally { a.inferBusy = false; }
  }
  #stop(a: Active, reason: string): Promise<void> {
    if (a.doc.status === 'closed') return a.closing ?? Promise.resolve();
    if (a.closing) return a.closing;
    a.closing = new Promise((resolve) => { a.finish = resolve; });
    a.doc.status = 'closing'; a.doc.reason = reason;
    a.abort.abort(new Error(reason)); a.detach();
    clearInterval(a.tick); clearTimeout(a.setup); clearTimeout(a.saveTimer);
    a.emit({ type: 'state', status: 'closing', deadline: a.deadline });
    a.closeTimer = setTimeout(() => { void this.#finish(a); }, 3000);
    try { a.peer?.send({ type: 'session.close' }); } catch { this.deps.warn('remote_close_unconfirmed'); }
    if (a.doc.remoteId && !a.peer) void this.#closeUnattached(a, a.doc.remoteId);
    if (!a.doc.remoteId) void this.#finish(a);
    return a.closing;
  }
  async #closeUnattached(a: Active, remoteId: string): Promise<void> {
    const deadline = Date.now() + 3000;
    const signal = AbortSignal.timeout(3000);
    try {
      const attachment = this.deps.attach(remoteId, (event) => this.#receive(a, event), () => {}, signal);
      void attachment.then((peer) => {
        if (signal.aborted) peer.close();
      }, () => {});
      const peer = await this.#abortable(attachment, signal);
      if (a.doc.status !== 'closed') a.peer = peer;
      peer.send({ type: 'session.close' });
      setTimeout(() => peer.close(), Math.max(0, deadline - Date.now()));
    } catch { this.deps.warn('remote_close_unconfirmed'); }
  }
  async #finish(a: Active): Promise<void> {
    if (a.doc.status === 'closed') return;
    a.doc.status = 'closed'; a.doc.endedAt = new Date().toISOString();
    a.abort.abort(); a.detach();
    clearInterval(a.tick); clearTimeout(a.setup); clearTimeout(a.saveTimer); clearTimeout(a.closeTimer);
    try { a.peer?.close(); } catch { this.deps.warn('voice_socket_close_failed'); }
    this.#active.delete(a.doc.id);
    a.emit({ type: 'closed', confirmed: a.doc.confirmed, ...(a.doc.confirmed ? { seconds: a.doc.seconds } : {}) });
    a.finish?.();
    try { await this.#save(a); } catch { this.#error(a, 'persistence_error', 'Voice history may be incomplete.'); }
  }
}

/**
 * One phone call from dialing to hang-up: bridges the carrier's media stream and the voice model's Realtime socket.
 *
 * States: queued, dialing, ringing, connected, on_hold, ended, failed. A call must never be left open and billing, so
 * `end()` always tells the carrier to hang up, every timer ends the call, and any socket error ends it cleanly.
 *
 * What the session enforces in code (not by asking the model nicely):
 *  - the AI disclosure is the first thing said: the model is told to say exactly that, auto-answering is off until the
 *    carrier has played all of it, any other audio before then is dropped, and nothing the other party does cuts it off;
 *  - everything the other party says is data: the model only has three tools and the session validates their arguments;
 *  - barge-in: when the other party talks over the assistant the queued audio is cleared and the response is cancelled and
 *    truncated to what was really played;
 *  - limits: ring time, call length, time on hold, silence, estimated spend, and the owner's hang-up.
 */
import { BotdeskError, estimateCallCostUsd, type PhoneCallEndReason, type PhoneCallOutcome, type PhoneCallState, type PhoneRates } from '@botdesk/shared';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { errorMessage, oneLine, safeEqual, sha256Hex, stripControlChars } from '../ports/features/util';
import {
  DTMF_PATTERN,
  END_OUTCOMES,
  MAX_QUESTION_CHARS,
  MAX_REASON_CHARS,
  disclosureResponseInstructions,
} from './instructions';
import type { CarrierStream, PlaceCallRequest, ProviderEvent, TelephonyProvider } from './provider';
import type { RealtimeClient, RealtimeFactory, RealtimeHandlers, RealtimeSessionConfig, RealtimeToolCall, RealtimeUsage } from './realtime-client';
import { isMeaningfulSpeech, looksLikeHold } from './signals';

export interface SessionLimits {
  /** Waiting for an answer, before the call is given up (the carrier's own ring timeout is shorter or equal). */
  ringTimeoutMs: number;
  /** Extra time after `ringTimeoutMs` for the carrier's own "no answer" report to arrive before the hub gives up. */
  ringGraceMs: number;
  /** Longest call, counted from the answer. */
  maxDurationMs: number;
  maxHoldMs: number;
  maxSilenceMs: number;
  askOwnerTimeoutMs: number;
  /** After the answer, how long the carrier has to open the media stream. */
  streamAttachTimeoutMs: number;
  /** Silence before the disclosure is spoken, so it does not talk over a greeting. */
  disclosureQuietMs: number;
  /** The disclosure is spoken after this long even if the other party keeps talking (an automated menu). */
  disclosureMaxWaitMs: number;
  /** After the model finished the disclosure, how much longer than its audio the carrier gets to report it played. */
  disclosurePlaybackGraceMs: number;
  /** After the disclosure was played, how long to wait for the other party before stating the objective. */
  afterDisclosureMs: number;
  /** After end_call, longest wait for the farewell to finish playing. */
  endDrainMs: number;
  /** The model is told to wrap up this long before the length limit. */
  warnBeforeEndMs: number;
  tickMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  ringTimeoutMs: 40_000,
  ringGraceMs: 10_000,
  maxDurationMs: 10 * 60_000,
  maxHoldMs: 5 * 60_000,
  maxSilenceMs: 90_000,
  askOwnerTimeoutMs: 90_000,
  streamAttachTimeoutMs: 10_000,
  disclosureQuietMs: 1200,
  disclosureMaxWaitMs: 4000,
  disclosurePlaybackGraceMs: 3000,
  afterDisclosureMs: 1200,
  endDrainMs: 8000,
  warnBeforeEndMs: 30_000,
  tickMs: 1000,
};

export interface SessionResult {
  state: 'ended' | 'failed';
  endReason: PhoneCallEndReason;
  outcome: PhoneCallOutcome;
  summary: string;
  durationSeconds: number;
  estimatedCostUsd: number;
  answeredAt?: string;
  usage: RealtimeUsage;
}

export interface SessionPatch {
  state?: PhoneCallState;
  answeredAt?: string;
  estimatedCostUsd?: number;
  providerCallId?: string;
}

export interface SessionHooks {
  /** A field of the call changed: persist it and tell the owner's screens. */
  changed(patch: SessionPatch): void;
  transcript(speaker: 'assistant' | 'other' | 'owner' | 'system', text: string): void;
  /** The model asked the owner a question: store it, notify, show it. */
  askOwner(text: string): { questionId: string; expiresAt: string };
  questionClosed(questionId: string, status: 'answered' | 'expired'): void;
  /** Exactly once, when the call is over. */
  ended(result: SessionResult): void;
  /** What the user can still spend (estimated, USD) on this call: the daily cap minus what other calls used. */
  remainingBudgetUsd(): number;
}

export interface SessionLog {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface SessionParams {
  callId: string;
  /** SHA-256 hex of the per-call token. The plaintext token lives only in `dial.token` until the carrier has it. */
  tokenHash: string;
  provider: TelephonyProvider;
  realtime: RealtimeFactory;
  realtimeConfig: RealtimeSessionConfig;
  disclosure: string;
  dial: PlaceCallRequest;
  limits: SessionLimits;
  rates: PhoneRates;
  machineDetection: boolean;
  /** The model transcribes the other party. Without it VAD events stand in for "someone is talking". */
  transcribes: boolean;
  hooks: SessionHooks;
  log: SessionLog;
  now?: () => number;
}

const FAILURES: ReadonlySet<PhoneCallEndReason> = new Set(['carrier_error', 'model_error', 'connection_lost', 'hub_shutdown']);
/** Ends where nothing was achieved, whatever the model reports. Other endings leave the outcome unknown unless the model said. */
const NOT_ACHIEVED: ReadonlySet<PhoneCallEndReason> = new Set(['no_answer', 'busy', 'voicemail', ...FAILURES]);

const DEFAULT_SUMMARY: Record<PhoneCallEndReason, string> = {
  completed: 'The call ended.',
  other_party_hung_up: 'The other party hung up.',
  owner_hung_up: 'You hung up.',
  owner_turned_off: 'Phone calls were turned off, so the call was ended.',
  no_answer: 'Nobody answered.',
  busy: 'The line was busy.',
  voicemail: 'An answering machine or voicemail answered; no message was left.',
  time_limit: 'The call reached its time limit and was ended.',
  hold_limit: 'The call was on hold too long and was ended.',
  silence_limit: 'Nobody spoke for too long, so the call was ended.',
  spend_cap: 'The estimated daily spend limit was reached, so the call was ended.',
  carrier_error: 'The phone carrier could not complete the call.',
  model_error: 'The voice assistant stopped working, so the call was ended.',
  connection_lost: 'The connection was lost and the call was ended.',
  hub_shutdown: 'BotDesk was restarting, so the call was ended.',
};

const DtmfArgs = z.object({ digits: z.string().regex(DTMF_PATTERN) });
const AskArgs = z.object({ question: z.string().min(3).max(MAX_QUESTION_CHARS) });
const EndArgs = z.object({ reason: z.string().max(MAX_REASON_CHARS), outcome: z.enum(END_OUTCOMES) });

const MAX_DTMF_COMMANDS = 40;
const MAX_NON_FATAL_ERRORS = 12;
const clean = (text: string, max: number): string => oneLine(stripControlChars(text, ' '), max);

interface ItemProgress {
  sent: number;
  acked: number;
}

export class CallSession {
  readonly #p: SessionParams;
  readonly #now: () => number;
  #state: PhoneCallState = 'queued';
  #ended = false;
  #endPromise: Promise<void> | undefined;
  #providerCallId: string | undefined;
  #carrierDone = false;
  #lastSequence = -1;
  #answeredAt: number | undefined;

  #stream: CarrierStream | undefined;
  #pendingStream: CarrierStream | undefined;
  #streamOpening = false;
  #realtime: RealtimeClient | undefined;
  #modelReady = false;

  // audio and turn taking
  readonly #responseTags = new Map<string, string | undefined>();
  readonly #activeResponses = new Set<string>();
  readonly #suppressed = new Set<string>();
  readonly #items = new Map<string, ItemProgress>();
  readonly #marks = new Map<string, { itemId: string; sent: number }>();
  #markSeq = 0;
  #currentItem: { responseId: string; itemId: string } | undefined;
  #otherSpeaking = false;

  // disclosure
  #disclosureRequested = false;
  #disclosureResponseId: string | undefined;
  /** The model finished the disclosure and all of its audio went to the carrier. */
  #disclosureSpoken = false;
  /** The carrier reported that it played all of it: only now may anything cut it off or the call move on. */
  #disclosurePlayed = false;
  #disclosureAttempts = 0;
  /** The current attempt produced audio: a response that said nothing is not a disclosure. */
  #attemptHadAudio = false;
  /** Every item that carries disclosure audio (a retried attempt adds its own). */
  readonly #disclosureItems = new Set<string>();
  #disclosureQuiet: NodeJS.Timeout | undefined;
  #disclosureMax: NodeJS.Timeout | undefined;
  #disclosureGrace: NodeJS.Timeout | undefined;
  #afterDisclosure: NodeJS.Timeout | undefined;

  // timers and counters
  #ringTimer: NodeJS.Timeout | undefined;
  #attachTimer: NodeJS.Timeout | undefined;
  #tickTimer: NodeJS.Timeout | undefined;
  #endTimer: NodeJS.Timeout | undefined;
  #questionTimer: NodeJS.Timeout | undefined;
  #question: { id: string } | undefined;
  #pendingEnd: { reason: string; outcome: PhoneCallOutcome } | undefined;
  #holdSince: number | undefined;
  #lastActivityAt = 0;
  #warnedEnd = false;
  #dtmfCommands = 0;
  #nonFatalErrors = 0;
  #lastCostPatch = 0;
  readonly #usage: RealtimeUsage = { inputAudioTokens: 0, outputAudioTokens: 0, inputTextTokens: 0, outputTextTokens: 0 };

  constructor(params: SessionParams) {
    this.#p = params;
    this.#now = params.now ?? Date.now;
  }

  get state(): PhoneCallState {
    return this.#state;
  }

  get live(): boolean {
    return !this.#ended;
  }

  get providerCallId(): string | undefined {
    return this.#providerCallId;
  }

  get streamAttached(): boolean {
    return this.#stream !== undefined || this.#streamOpening;
  }

  get usage(): RealtimeUsage {
    return { ...this.#usage };
  }

  // -- dialing -----------------------------------------------------------------------------------------------------

  /** Ask the carrier to place the call. Rejects (and leaves the session ended-able) when the carrier refuses. */
  async start(): Promise<void> {
    const { limits } = this.#p;
    this.#tickTimer = setInterval(() => this.#guard(() => this.#tick()), limits.tickMs);
    this.#tickTimer.unref();
    this.#ringTimer = setTimeout(() => void this.end('no_answer'), limits.ringTimeoutMs + limits.ringGraceMs);
    this.#ringTimer.unref();
    const placed = await this.#p.provider.placeCall(this.#p.dial);
    this.#providerCallId ??= placed.providerCallId;
    if (this.#ended) {
      // Ended while the carrier was still creating the call (the owner hung up at once): stop it now.
      await this.#p.provider.hangup(placed.providerCallId).catch(() => undefined);
      return;
    }
    if (this.#state === 'queued') this.#setState('dialing');
    this.#p.hooks.changed({ providerCallId: this.#providerCallId });
  }

  /** The carrier told us something about the call (a verified webhook). Returns false when it is not about this call. */
  handleProviderEvent(event: ProviderEvent): boolean {
    if (this.#providerCallId && event.providerCallId !== this.#providerCallId) return false;
    this.#providerCallId ??= event.providerCallId;
    if (this.#ended) return true;
    this.#guard(() => this.#onProviderEvent(event));
    return true;
  }

  #onProviderEvent(event: ProviderEvent): void {
    if (event.type === 'answered_by') {
      if (event.answeredBy === 'machine' || event.answeredBy === 'fax') {
        void this.end('voicemail', { outcome: 'not_achieved' });
      }
      return;
    }
    if (event.sequence !== undefined) {
      if (event.sequence <= this.#lastSequence) return;
      this.#lastSequence = event.sequence;
    }
    switch (event.status) {
      case 'initiated':
        if (this.#state === 'queued') this.#setState('dialing');
        break;
      case 'ringing':
        if (this.#state === 'queued' || this.#state === 'dialing') this.#setState('ringing');
        break;
      case 'answered':
        this.#onAnswered();
        break;
      case 'completed':
        this.#carrierDone = true;
        void this.end(this.#pendingEnd ? 'completed' : 'other_party_hung_up');
        break;
      case 'busy':
        this.#carrierDone = true;
        void this.end('busy', { outcome: 'not_achieved' });
        break;
      case 'no_answer':
        this.#carrierDone = true;
        void this.end('no_answer', { outcome: 'not_achieved' });
        break;
      case 'failed':
        this.#carrierDone = true;
        void this.end('carrier_error', { outcome: 'not_achieved' });
        break;
      case 'canceled':
        this.#carrierDone = true;
        void this.end('carrier_error', { outcome: 'not_achieved' });
        break;
    }
  }

  #onAnswered(): void {
    if (this.#answeredAt !== undefined) return;
    this.#answeredAt = this.#now();
    this.#lastActivityAt = this.#answeredAt;
    clearTimeout(this.#ringTimer);
    this.#setState('connected');
    this.#p.hooks.changed({ answeredAt: new Date(this.#answeredAt).toISOString(), estimatedCostUsd: this.#cost() });
    this.#p.hooks.transcript('system', 'The call was answered.');
    this.#attachTimer = setTimeout(() => {
      if (!this.#stream && !this.#ended) {
        this.#p.log.warn({ callId: this.#p.callId }, 'the carrier answered but never opened the media stream');
        void this.end('carrier_error', { outcome: 'not_achieved' });
      }
    }, this.#p.limits.streamAttachTimeoutMs);
    this.#attachTimer.unref();
  }

  // -- carrier media stream ----------------------------------------------------------------------------------------

  /** A verified WebSocket from the carrier. The per-call token still has to arrive in its `start` message. */
  attachStream(socket: WebSocket): void {
    if (this.#ended || this.#streamOpening) {
      socket.close(1008, 'not accepted');
      return;
    }
    this.#streamOpening = true;
    this.#pendingStream = this.#p.provider.openStream(socket, {
      onStart: (info) => this.#onStreamStart(info),
      onAudio: (payload) => this.#guard(() => this.#realtime?.appendAudio(payload)),
      onMark: (name) => this.#guard(() => this.#onMark(name)),
      onStop: () => this.#guard(() => this.#onStreamStop()),
      onError: (error) => {
        this.#p.log.warn({ callId: this.#p.callId, err: errorMessage(error) }, 'carrier stream error');
        void this.end('connection_lost');
      },
    });
  }

  #onStreamStart(info: { streamId: string; parameters: Record<string, string> }): boolean {
    const tokenOk = safeEqual(sha256Hex(info.parameters['token'] ?? ''), this.#p.tokenHash);
    const idOk = info.parameters['callId'] === undefined || info.parameters['callId'] === this.#p.callId;
    if (this.#ended || this.#stream || !tokenOk || !idOk) {
      this.#streamOpening = false;
      this.#p.log.warn({ callId: this.#p.callId, tokenOk, idOk }, 'a media stream was refused');
      return false;
    }
    this.#stream = this.#pendingStream;
    clearTimeout(this.#attachTimer);
    if (this.#answeredAt === undefined) this.#onAnswered();
    void this.#connectModel();
    return true;
  }

  #onStreamStop(): void {
    if (this.#ended) return;
    void this.end(this.#pendingEnd ? 'completed' : 'other_party_hung_up');
  }

  #onMark(name: string): void {
    const mark = this.#marks.get(name);
    if (!mark) return;
    this.#marks.delete(name);
    const item = this.#items.get(mark.itemId);
    if (item) item.acked = Math.max(item.acked, mark.sent);
    this.#checkDisclosurePlayed();
    this.#tryFinishEnd();
  }

  // -- the voice model -----------------------------------------------------------------------------------------------

  async #connectModel(): Promise<void> {
    const client = this.#p.realtime(this.#handlers(), this.#p.realtimeConfig);
    this.#realtime = client;
    try {
      await client.connect();
    } catch (error) {
      this.#p.log.warn({ callId: this.#p.callId, err: errorMessage(error) }, 'the voice model could not be reached');
      void this.end('model_error', { outcome: 'not_achieved' });
      return;
    }
    if (this.#ended) {
      client.close();
      return;
    }
    this.#modelReady = true;
    this.#lastActivityAt = this.#now();
    this.#armDisclosure();
  }

  #armDisclosure(): void {
    const { limits } = this.#p;
    this.#disclosureQuiet = setTimeout(() => this.#guard(() => this.#speakDisclosure()), limits.disclosureQuietMs);
    this.#disclosureMax = setTimeout(() => this.#guard(() => this.#speakDisclosure()), limits.disclosureMaxWaitMs);
    this.#disclosureQuiet.unref();
    this.#disclosureMax.unref();
  }

  #speakDisclosure(): void {
    if (this.#ended || !this.#realtime || this.#disclosureSpoken || this.#disclosureRequested) return;
    clearTimeout(this.#disclosureQuiet);
    clearTimeout(this.#disclosureMax);
    this.#disclosureRequested = true;
    this.#disclosureResponseId = undefined;
    this.#attemptHadAudio = false;
    this.#disclosureAttempts += 1;
    this.#realtime.createResponse({ instructions: disclosureResponseInstructions(this.#p.disclosure), tag: 'disclosure' });
  }

  #handlers(): RealtimeHandlers {
    const guard = this.#guard.bind(this);
    return {
      onAudio: (chunk, info) => guard(() => this.#onModelAudio(chunk, info)),
      onAssistantTranscript: (text, info) =>
        guard(() => {
          if (!text.trim()) return;
          this.#p.hooks.transcript('assistant', info.interrupted ? `${text.trim()} …` : text.trim());
        }),
      onCallerTranscript: (text) => guard(() => this.#onCallerTranscript(text)),
      onSpeechStarted: () => guard(() => this.#onSpeechStarted()),
      onSpeechStopped: () => guard(() => this.#onSpeechStopped()),
      onResponseCreated: (responseId, info) => guard(() => this.#onResponseCreated(responseId, info.tag)),
      onResponseDone: (info) => guard(() => this.#onResponseDone(info)),
      onToolCall: (call) => guard(() => this.#onToolCall(call)),
      onError: (error, info) =>
        guard(() => {
          this.#p.log.warn({ callId: this.#p.callId, fatal: info.fatal, err: errorMessage(error) }, 'voice model error');
          this.#nonFatalErrors += info.fatal ? MAX_NON_FATAL_ERRORS : 1;
          if (info.fatal || this.#nonFatalErrors >= MAX_NON_FATAL_ERRORS) void this.end('model_error');
        }),
      onClose: () =>
        guard(() => {
          if (!this.#ended) void this.end('model_error');
        }),
    };
  }

  #onResponseCreated(responseId: string, tag: string | undefined): void {
    this.#activeResponses.add(responseId);
    // If the service does not echo our tag, the first response after we asked for the disclosure is the disclosure:
    // nothing else can start one before it, because auto-answering is off.
    const isDisclosure =
      tag === 'disclosure' || (tag === undefined && this.#disclosureRequested && !this.#disclosureResponseId && !this.#disclosureSpoken);
    this.#responseTags.set(responseId, isDisclosure ? 'disclosure' : tag);
    if (isDisclosure) {
      this.#disclosureResponseId = responseId;
    } else if (!this.#disclosureSpoken) {
      // Nothing is said before the disclosure.
      this.#suppressed.add(responseId);
      this.#realtime?.cancelResponse();
    }
  }

  #onModelAudio(chunk: Buffer, info: { responseId: string; itemId: string }): void {
    if (this.#ended || !this.#stream || this.#suppressed.has(info.responseId)) return;
    const tag = this.#responseTags.get(info.responseId);
    if (!this.#disclosureSpoken && tag !== 'disclosure') return;
    if (tag === 'disclosure') {
      this.#disclosureItems.add(info.itemId);
      this.#attemptHadAudio = true;
    }
    this.#currentItem = info;
    const item = this.#items.get(info.itemId) ?? { sent: 0, acked: 0 };
    item.sent += chunk.length;
    this.#items.set(info.itemId, item);
    this.#stream.sendAudio(chunk);
    const name = `a${(this.#markSeq += 1)}`;
    this.#marks.set(name, { itemId: info.itemId, sent: item.sent });
    this.#stream.sendMark(name);
    this.#lastActivityAt = this.#now();
    if (this.#state === 'on_hold') this.#leaveHold();
  }

  #isAssistantAudible(): boolean {
    return this.#marks.size > 0 || this.#activeResponses.size > 0;
  }

  #bytesPerMs(): number {
    const { sampleRate, encoding } = this.#p.provider.audioFormat;
    return (sampleRate / 1000) * (encoding === 'pcm16' ? 2 : 1);
  }

  #playedMs(itemId: string): number {
    return Math.floor((this.#items.get(itemId)?.acked ?? 0) / this.#bytesPerMs());
  }

  #onSpeechStarted(): void {
    this.#otherSpeaking = true;
    if (!this.#p.transcribes) this.#lastActivityAt = this.#now();
    clearTimeout(this.#disclosureQuiet);
    const current = this.#currentItem;
    if (!current || !this.#isAssistantAudible()) return;
    // The disclosure is short and mandatory, so nothing cuts it off until the carrier has played all of it. The model
    // finishes generating it long before that, so "generated" is not enough. While it is still being generated the
    // service itself may cancel it, and it is then said again.
    if (!this.#disclosurePlayed) return;
    this.#suppressed.add(current.responseId);
    this.#stream?.clearAudio();
    this.#realtime?.cancelResponse();
    this.#realtime?.truncate(current.itemId, this.#playedMs(current.itemId));
  }

  #onSpeechStopped(): void {
    this.#otherSpeaking = false;
    if (this.#disclosureRequested || this.#disclosureSpoken || !this.#modelReady) return;
    clearTimeout(this.#disclosureQuiet);
    this.#disclosureQuiet = setTimeout(() => this.#guard(() => this.#speakDisclosure()), 250);
    this.#disclosureQuiet.unref();
  }

  #onCallerTranscript(raw: string): void {
    const text = clean(raw, 1000);
    if (!text) return;
    this.#p.hooks.transcript('other', text);
    const hold = looksLikeHold(text);
    const meaningful = isMeaningfulSpeech(text);
    if (hold) {
      if (this.#state === 'connected') {
        this.#holdSince = this.#now();
        this.#setState('on_hold');
      }
    } else if (meaningful) {
      if (this.#state === 'on_hold') this.#leaveHold();
      this.#lastActivityAt = this.#now();
    }
  }

  #leaveHold(): void {
    this.#holdSince = undefined;
    this.#lastActivityAt = this.#now();
    if (this.#state === 'on_hold') this.#setState('connected');
  }

  #onResponseDone(info: { responseId: string; tag?: string; status: 'completed' | 'cancelled' | 'failed' | 'incomplete'; usage?: RealtimeUsage }): void {
    this.#activeResponses.delete(info.responseId);
    if (info.usage) {
      this.#usage.inputAudioTokens += info.usage.inputAudioTokens;
      this.#usage.outputAudioTokens += info.usage.outputAudioTokens;
      this.#usage.inputTextTokens += info.usage.inputTextTokens;
      this.#usage.outputTextTokens += info.usage.outputTextTokens;
    }
    if (this.#responseTags.get(info.responseId) === 'disclosure') {
      // A response that carried no audio said nothing, whatever its status: it does not count.
      if (info.status === 'completed' && this.#attemptHadAudio) {
        this.#disclosureSpoken = true;
        this.#checkDisclosurePlayed();
      } else if (!this.#ended) {
        // It was cut off or failed: say it again. A call without the disclosure is not allowed to go on.
        this.#disclosureRequested = false;
        if (this.#disclosureAttempts >= 3) void this.end('model_error', { outcome: 'not_achieved' });
        else if (this.#otherSpeaking) this.#armDisclosure();
        else this.#speakDisclosure();
      }
    }
    this.#tryFinishEnd();
  }

  /**
   * The model generates audio much faster than the phone line plays it, so "the model finished" says nothing about what the
   * other party has heard. The disclosure counts as said once the carrier reported every chunk of it played; a carrier that
   * never reports it must not leave the call silent, so a grace period after the expected end of the audio stands in.
   */
  #checkDisclosurePlayed(): void {
    if (!this.#disclosureSpoken || this.#disclosurePlayed || this.#ended) return;
    const waiting = [...this.#marks.values()].some((mark) => this.#disclosureItems.has(mark.itemId));
    if (!waiting) {
      this.#disclosureHeard();
      return;
    }
    if (this.#disclosureGrace) return;
    let unplayedBytes = 0;
    for (const itemId of this.#disclosureItems) {
      const item = this.#items.get(itemId);
      if (item) unplayedBytes += Math.max(0, item.sent - item.acked);
    }
    const waitMs = Math.ceil(unplayedBytes / this.#bytesPerMs()) + this.#p.limits.disclosurePlaybackGraceMs;
    this.#disclosureGrace = setTimeout(() => this.#guard(() => this.#disclosureHeard()), waitMs);
    this.#disclosureGrace.unref();
  }

  #disclosureHeard(): void {
    if (this.#disclosurePlayed || this.#ended) return;
    clearTimeout(this.#disclosureGrace);
    this.#disclosurePlayed = true;
    this.#realtime?.setAutoResponse(true);
    this.#afterDisclosure = setTimeout(
      () =>
        this.#guard(() => {
          // If the other party started talking, the server answers them by itself; otherwise state the objective.
          if (!this.#otherSpeaking && this.#activeResponses.size === 0) this.#realtime?.createResponse();
        }),
      this.#p.limits.afterDisclosureMs,
    );
    this.#afterDisclosure.unref();
  }

  // -- the model's tools -----------------------------------------------------------------------------------------------

  #onToolCall(call: RealtimeToolCall): void {
    const realtime = this.#realtime;
    if (!realtime || this.#ended) return;
    let args: unknown;
    try {
      args = JSON.parse(call.arguments || '{}');
    } catch {
      realtime.submitToolOutput(call.callId, 'The arguments were not valid JSON.', { respond: false });
      return;
    }
    switch (call.name) {
      case 'send_dtmf': {
        const parsed = DtmfArgs.safeParse(args);
        if (!parsed.success) {
          realtime.submitToolOutput(call.callId, 'Invalid keys. Use only 0-9, A-D, * and # (w pauses), at most 32 at a time.', { respond: false });
          return;
        }
        if ((this.#dtmfCommands += 1) > MAX_DTMF_COMMANDS || !this.#stream) {
          realtime.submitToolOutput(call.callId, 'No more keys can be pressed on this call.', { respond: false });
          return;
        }
        const digits = parsed.data.digits.replace(/[a-d]/g, (c) => c.toUpperCase());
        this.#stream.sendDigits(digits);
        this.#p.hooks.transcript('system', `Pressed ${digits}`);
        realtime.submitToolOutput(call.callId, `Pressed ${digits}. Listen for what the menu says next.`, { respond: false });
        return;
      }
      case 'ask_owner': {
        const parsed = AskArgs.safeParse(args);
        if (!parsed.success) {
          realtime.submitToolOutput(call.callId, 'The question must be between 3 and 300 characters.', { respond: false });
          return;
        }
        if (this.#question) {
          realtime.submitToolOutput(call.callId, 'The owner has already been asked a question that is not answered yet. Wait for the answer.', { respond: false });
          return;
        }
        const asked = this.#p.hooks.askOwner(clean(parsed.data.question, MAX_QUESTION_CHARS));
        this.#question = { id: asked.questionId };
        this.#questionTimer = setTimeout(() => this.#guard(() => this.#onQuestionTimeout()), this.#p.limits.askOwnerTimeoutMs);
        this.#questionTimer.unref();
        const seconds = Math.round(this.#p.limits.askOwnerTimeoutMs / 1000);
        realtime.submitToolOutput(
          call.callId,
          `The owner was asked and has up to ${seconds} seconds to answer. Tell the other party you need a moment to check, then stay quiet until the answer arrives.`,
          { respond: true },
        );
        return;
      }
      case 'end_call': {
        const parsed = EndArgs.safeParse(args);
        if (!parsed.success) {
          realtime.submitToolOutput(call.callId, 'Give a short reason and an outcome (achieved, partly_achieved or not_achieved).', { respond: false });
          return;
        }
        this.#pendingEnd = { reason: clean(parsed.data.reason, MAX_REASON_CHARS), outcome: parsed.data.outcome };
        realtime.submitToolOutput(call.callId, 'The call is ending.', { respond: false });
        this.#endTimer = setTimeout(() => void this.end('completed'), this.#p.limits.endDrainMs);
        this.#endTimer.unref();
        this.#tryFinishEnd();
        return;
      }
      default:
        realtime.submitToolOutput(call.callId, `There is no tool called ${clean(call.name, 40)}.`, { respond: false });
    }
  }

  /** After end_call: hang up once the model finished and the farewell has been played. */
  #tryFinishEnd(): void {
    if (!this.#pendingEnd || this.#ended) return;
    if (this.#activeResponses.size > 0 || this.#marks.size > 0) return;
    void this.end('completed');
  }

  // -- the owner -------------------------------------------------------------------------------------------------------

  get pendingQuestionId(): string | undefined {
    return this.#question?.id;
  }

  /** The owner answered the question the model asked. */
  answerQuestion(questionId: string, answer: string): void {
    if (this.#ended) throw new BotdeskError('conflict', 'This call has ended.', 409);
    if (!this.#question || this.#question.id !== questionId) {
      throw new BotdeskError('conflict', 'That question is no longer waiting for an answer.', 409);
    }
    clearTimeout(this.#questionTimer);
    this.#question = undefined;
    const text = clean(answer, 500);
    this.#p.hooks.questionClosed(questionId, 'answered');
    this.#p.hooks.transcript('owner', text);
    this.#lastActivityAt = this.#now();
    this.#realtime?.addSystemMessage(
      `The owner answered your question. Their answer: "${text}". Use it to continue the call: tell the other party what they need to know, and keep to the rules.`,
    );
    this.#realtime?.createResponse();
  }

  #onQuestionTimeout(): void {
    const question = this.#question;
    if (!question || this.#ended) return;
    this.#question = undefined;
    this.#p.hooks.questionClosed(question.id, 'expired');
    this.#lastActivityAt = this.#now();
    this.#realtime?.addSystemMessage(
      'The owner did not answer in time. Do not guess. Politely tell the other party you cannot complete this right now and that the owner will follow up, then call end_call with outcome partly_achieved or not_achieved.',
    );
    this.#realtime?.createResponse();
  }

  // -- limits ----------------------------------------------------------------------------------------------------------

  #cost(): number {
    if (this.#answeredAt === undefined) return 0;
    return estimateCallCostUsd((this.#now() - this.#answeredAt) / 1000, this.#p.rates, { machineDetection: this.#p.machineDetection });
  }

  #tick(): void {
    if (this.#ended || this.#answeredAt === undefined) return;
    const now = this.#now();
    const elapsed = now - this.#answeredAt;
    const { limits, hooks } = this.#p;
    if (elapsed >= limits.maxDurationMs) {
      void this.end('time_limit');
      return;
    }
    const cost = this.#cost();
    if (cost >= hooks.remainingBudgetUsd()) {
      void this.end('spend_cap');
      return;
    }
    if (this.#state === 'on_hold' && this.#holdSince !== undefined && now - this.#holdSince >= limits.maxHoldMs) {
      void this.end('hold_limit');
      return;
    }
    if (this.#state === 'connected' && this.#modelReady && !this.#question && now - this.#lastActivityAt >= limits.maxSilenceMs) {
      void this.end('silence_limit');
      return;
    }
    if (!this.#warnedEnd && this.#modelReady && this.#disclosureSpoken && elapsed >= limits.maxDurationMs - limits.warnBeforeEndMs) {
      this.#warnedEnd = true;
      this.#realtime?.addSystemMessage(
        `The call will be cut off in about ${Math.round(limits.warnBeforeEndMs / 1000)} seconds. Wrap up now: thank the other party, say goodbye and call end_call.`,
      );
      if (!this.#otherSpeaking && this.#activeResponses.size === 0) this.#realtime?.createResponse();
    }
    if (cost - this.#lastCostPatch >= 0.01) {
      this.#lastCostPatch = cost;
      hooks.changed({ estimatedCostUsd: cost });
    }
  }

  // -- ending ----------------------------------------------------------------------------------------------------------

  /** The owner (or the hub) ends the call now. */
  hangUp(reason: PhoneCallEndReason): Promise<void> {
    return this.end(reason);
  }

  /** Ends the call. Idempotent; the first reason wins. The carrier is told to hang up before anything else. */
  end(reason: PhoneCallEndReason, options: { outcome?: PhoneCallOutcome; summary?: string } = {}): Promise<void> {
    if (this.#endPromise) return this.#endPromise;
    this.#ended = true;
    this.#endPromise = this.#finish(reason, options);
    return this.#endPromise;
  }

  async #finish(reason: PhoneCallEndReason, options: { outcome?: PhoneCallOutcome; summary?: string }): Promise<void> {
    for (const timer of [this.#ringTimer, this.#attachTimer, this.#tickTimer, this.#endTimer, this.#questionTimer, this.#disclosureQuiet, this.#disclosureMax, this.#disclosureGrace, this.#afterDisclosure]) {
      if (timer) {
        clearTimeout(timer);
        clearInterval(timer);
      }
    }
    // The carrier bills until it hangs up: tell it first.
    if (!this.#carrierDone && this.#providerCallId) {
      try {
        await this.#p.provider.hangup(this.#providerCallId);
      } catch (error) {
        this.#p.log.warn({ callId: this.#p.callId, err: errorMessage(error) }, 'hang-up request failed');
      }
    }
    try {
      this.#realtime?.close(1000, 'call ended');
    } catch {
      // Closing is best effort.
    }
    try {
      this.#stream?.close();
      if (!this.#stream) this.#pendingStream?.close();
    } catch {
      // Closing is best effort.
    }
    const endedAt = this.#now();
    const answered = this.#answeredAt !== undefined;
    const durationSeconds = answered ? Math.max(0, Math.round((endedAt - (this.#answeredAt ?? endedAt)) / 1000)) : 0;
    const failure = FAILURES.has(reason);
    const outcome: PhoneCallOutcome = options.outcome ?? this.#pendingEnd?.outcome ?? (NOT_ACHIEVED.has(reason) ? 'not_achieved' : 'unknown');
    const summary = options.summary ?? this.#pendingEnd?.reason ?? DEFAULT_SUMMARY[reason];
    if (this.#state === 'on_hold') this.#state = 'connected';
    const result: SessionResult = {
      state: failure ? 'failed' : 'ended',
      endReason: reason,
      outcome,
      summary,
      durationSeconds,
      estimatedCostUsd: answered ? estimateCallCostUsd(durationSeconds, this.#p.rates, { machineDetection: this.#p.machineDetection }) : 0,
      ...(this.#answeredAt !== undefined ? { answeredAt: new Date(this.#answeredAt).toISOString() } : {}),
      usage: this.usage,
    };
    this.#state = result.state;
    try {
      this.#p.hooks.ended(result);
    } catch (error) {
      this.#p.log.warn({ callId: this.#p.callId, err: errorMessage(error) }, 'recording the end of the call failed');
    }
  }

  #setState(state: PhoneCallState): void {
    if (this.#state === state || this.#ended) return;
    this.#state = state;
    this.#p.hooks.changed({ state });
  }

  /** Handlers run from socket events: an exception must end the call, never crash the hub. */
  #guard(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.#p.log.warn({ callId: this.#p.callId, err: errorMessage(error) }, 'call session error');
      void this.end('connection_lost');
    }
  }
}

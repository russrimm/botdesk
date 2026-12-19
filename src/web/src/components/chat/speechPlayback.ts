import type { Message } from '@botdesk/shared';

export type AudioPlayer = Pick<HTMLAudioElement, 'play' | 'pause' | 'onended' | 'onerror'>;

interface PlaybackState {
  status: 'idle' | 'loading' | 'playing' | 'error';
  auto: boolean;
  messageId?: string;
  error?: string;
}

interface PlaybackDeps {
  load: (messageId: string, signal: AbortSignal) => Promise<Blob>;
  audio: (url: string) => AudioPlayer;
  createUrl: (blob: Blob) => string;
  revokeUrl: (url: string) => void;
}

export class SpeechPlayback {
  #state: PlaybackState;
  #listeners = new Set<() => void>();
  #cache = new Map<string, string>();
  #generation = 0;
  #expected: string | undefined;
  #speakReply = false;
  #request: AbortController | undefined;
  #player: AudioPlayer | undefined;
  #cancelCapture: (() => void) | undefined;
  #cancelSession: (() => void) | undefined;
  #replyFinished: ((success: boolean) => void) | undefined;
  #replyTimeout: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: PlaybackDeps, auto: boolean) {
    this.#state = { status: 'idle', auto };
  }

  getSnapshot = (): PlaybackState => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  #set(next: PlaybackState): void {
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }

  stop(preserveSession = false): void {
    if (!preserveSession) {
      const cancelSession = this.#cancelSession;
      this.#cancelSession = undefined;
      cancelSession?.();
    }
    this.#finishReply(false);
    const cancelCapture = this.#cancelCapture;
    this.#cancelCapture = undefined;
    cancelCapture?.();
    this.#generation++;
    this.#expected = undefined;
    this.#request?.abort();
    this.#request = undefined;
    if (this.#player) {
      this.#player.onended = null;
      this.#player.onerror = null;
      this.#player.pause();
      this.#player = undefined;
    }
    this.#set({ status: 'idle', auto: this.#state.auto, messageId: this.#state.messageId });
  }

  beginCapture(cancel: () => void): () => void {
    this.stop(true);
    this.#cancelCapture = cancel;
    return () => {
      if (this.#cancelCapture === cancel) this.#cancelCapture = undefined;
    };
  }

  beginSession(cancel: () => void): () => void {
    this.#cancelSession = cancel;
    return () => {
      if (this.#cancelSession === cancel) this.#cancelSession = undefined;
    };
  }

  beginTurn(preserveSession = false): number {
    this.stop(preserveSession);
    return this.#generation;
  }

  #finishReply(success: boolean): void {
    const finished = this.#replyFinished;
    this.#replyFinished = undefined;
    clearTimeout(this.#replyTimeout);
    this.#replyTimeout = undefined;
    finished?.(success);
  }

  #waitForReply(finished: (success: boolean) => void): void {
    this.#replyFinished = finished;
    this.#replyTimeout = setTimeout(() => {
      this.stop();
      this.#set({ ...this.#state, status: 'error', error: 'Hands-free stopped because the reply or its speech did not finish. Select the mic to try again.' });
    }, 90_000);
  }

  expectReply(messageId: string, generation: number, finished?: (success: boolean) => void, speak = this.#state.auto): void {
    if (generation !== this.#generation) { finished?.(false); return; }
    if (this.#state.auto || finished) this.#expected = messageId;
    this.#speakReply = speak;
    if (finished) this.#waitForReply(finished);
  }

  observe(messages: Pick<Message, 'id' | 'authorKind' | 'replyToId'>[]): Promise<void> | undefined {
    if (!this.#expected) return;
    const reply = messages.find((message) => message.authorKind === 'bot' && message.replyToId === this.#expected);
    if (reply) {
      this.#expected = undefined;
      if (!this.#speakReply) { this.#finishReply(true); return; }
      const finished = this.#replyFinished;
      this.#replyFinished = undefined;
      return this.play(reply.id, finished);
    }
  }

  setAuto(auto: boolean): void {
    this.stop();
    this.#set({ ...this.#state, auto });
  }

  async play(messageId: string, finished?: (success: boolean) => void): Promise<void> {
    this.stop(finished !== undefined);
    if (finished) this.#waitForReply(finished);
    const generation = this.#generation;
    const controller = new AbortController();
    this.#request = controller;
    this.#set({ status: 'loading', auto: this.#state.auto, messageId });
    try {
      let url = this.#cache.get(messageId);
      if (!url) {
        const audio = await this.deps.load(messageId, controller.signal);
        if (controller.signal.aborted || generation !== this.#generation) return;
        url = this.deps.createUrl(audio);
        this.#cache.set(messageId, url);
        if (this.#cache.size > 8) {
          const oldest = this.#cache.keys().next().value;
          if (oldest) {
            const oldUrl = this.#cache.get(oldest);
            if (oldUrl) this.deps.revokeUrl(oldUrl);
            this.#cache.delete(oldest);
          }
        }
      }
      const player = this.deps.audio(url);
      this.#player = player;
      player.onended = () => {
        if (generation === this.#generation) {
          this.#set({ status: 'idle', auto: this.#state.auto, messageId });
          this.#finishReply(true);
        }
      };
      player.onerror = () => {
        if (generation === this.#generation) {
          this.#set({ status: 'error', auto: this.#state.auto, messageId, error: 'Audio playback failed. Your text reply is still available; try Play reply.' });
          this.#finishReply(false);
        }
      };
      await player.play();
      if (generation === this.#generation) this.#set({ status: 'playing', auto: this.#state.auto, messageId });
    } catch (error) {
      if (controller.signal.aborted || generation !== this.#generation) return;
      const blocked = error instanceof DOMException && error.name === 'NotAllowedError';
      this.#set({
        status: 'error', auto: this.#state.auto, messageId,
        error: blocked ? 'Automatic playback was blocked. Select Play reply to hear it.'
          : error instanceof Error ? error.message : 'Speech playback failed. Your text reply is still available.',
      });
      this.#finishReply(false);
    }
  }

  close(): void {
    this.stop();
    for (const url of this.#cache.values()) this.deps.revokeUrl(url);
    this.#cache.clear();
  }
}

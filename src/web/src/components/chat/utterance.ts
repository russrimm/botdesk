export interface SpeechResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onspeechend?: (() => void) | null;
}

export function silenceDuration(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1000, Math.max(500, value)) : 750;
}

/** One explicitly started capture. Stop requests final results; only onend can authorize a send. */
export class Utterance {
  #active = true;
  #speaking = false;
  #ended = false;
  #stopping = false;
  #lastActivity: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #watchdog: ReturnType<typeof setTimeout> | undefined;
  #results = new Map<number, { text: string; final: boolean }>();

  constructor(
    private readonly rec: SpeechRecognitionLike,
    private readonly silenceMs: number,
    private readonly update: (final: string, partial: string) => void,
    private readonly done: (text: string | null, error?: string) => void,
  ) {
    rec.onspeechstart = () => {
      if (!this.#active || this.#stopping) return;
      this.#speaking = true;
      this.#lastActivity = Date.now();
      clearTimeout(this.#timer);
    };
    rec.onspeechend = () => {
      if (!this.#active || this.#stopping) return;
      this.#speaking = false;
      this.#activity();
    };
    rec.onresult = (event) => {
      if (!this.#active || this.#ended) return;
      for (const index of this.#results.keys()) {
        if (index >= event.results.length) this.#results.delete(index);
      }
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        this.#results.set(i, { text: result?.[0]?.transcript.trim() ?? '', final: result?.isFinal === true });
      }
      const { final, partial } = this.#text();
      this.update(final, partial);
      if (final || partial) this.#activity();
    };
    rec.onerror = ({ error }) => this.#finish(null, error);
    rec.onend = () => {
      if (!this.#active) return;
      this.#ended = true;
      this.#speaking = false;
      clearTimeout(this.#watchdog);
      this.#schedule();
    };
  }

  #text(): { final: string; partial: string } {
    const results = [...this.#results.entries()].sort(([a], [b]) => a - b).map(([, result]) => result);
    return {
      final: results.filter((r) => r.final).map((r) => r.text).filter(Boolean).join(' '),
      partial: results.filter((r) => !r.final).map((r) => r.text).filter(Boolean).join(' '),
    };
  }

  #activity(): void {
    this.#lastActivity = Date.now();
    this.#schedule();
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    if (!this.#active || this.#speaking) return;
    if (this.#lastActivity === undefined) {
      if (this.#ended) this.#finish(null);
      return;
    }
    this.#timer = setTimeout(() => {
      if (!this.#active) return;
      if (this.#ended) {
        const { final } = this.#text();
        const incomplete = [...this.#results.values()].some((result) => !result.final);
        this.#finish(incomplete ? null : final || null, incomplete ? 'incomplete-result' : undefined);
      } else if (!this.#stopping) {
        this.#stopping = true;
        this.#watchdog = setTimeout(() => this.#finish(null, 'finalization-timeout'), 3000);
        try { this.rec.stop(); }
        catch (error) { this.#finish(null, error instanceof Error ? error.name : 'unknown'); }
      }
    }, Math.max(0, this.silenceMs - (Date.now() - this.#lastActivity)));
  }

  #finish(text: string | null, error?: string): void {
    if (!this.#active) return;
    this.detach();
    this.done(text, error);
  }

  detach(): void {
    this.#active = false;
    clearTimeout(this.#timer);
    clearTimeout(this.#watchdog);
    this.rec.onresult = this.rec.onerror = this.rec.onend = null;
    this.rec.onspeechstart = this.rec.onspeechend = null;
  }
}

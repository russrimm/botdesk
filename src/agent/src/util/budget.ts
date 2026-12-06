/** Step and wall-clock budgets. Time spent waiting for a human (approval, take-over, form) is not charged. */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Accumulates the time the run spent waiting for humans; budgets subtract it. */
export class WaitMeter {
  readonly #clock: Clock;
  #totalMs = 0;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  get totalMs(): number {
    return this.#totalMs;
  }

  /** Awaits `work`, charging the elapsed time to the meter instead of to any budget. */
  async during<T>(work: Promise<T>): Promise<T> {
    const start = this.#clock.now();
    try {
      return await work;
    } finally {
      this.#totalMs += Math.max(0, this.#clock.now() - start);
    }
  }
}

export type BudgetState = 'ok' | 'steps' | 'time';

export class Budget {
  readonly #clock: Clock;
  readonly #meter: WaitMeter | undefined;
  readonly #startedAt: number;
  readonly #meterAtStart: number;
  #steps = 0;

  constructor(
    clock: Clock,
    readonly maxSteps: number,
    readonly maxDurationMs: number,
    meter?: WaitMeter,
  ) {
    this.#clock = clock;
    this.#meter = meter;
    this.#startedAt = clock.now();
    this.#meterAtStart = meter?.totalMs ?? 0;
  }

  get steps(): number {
    return this.#steps;
  }

  step(): void {
    this.#steps += 1;
  }

  elapsedMs(): number {
    const waited = (this.#meter?.totalMs ?? 0) - this.#meterAtStart;
    return Math.max(0, this.#clock.now() - this.#startedAt - waited);
  }

  check(): BudgetState {
    if (this.#steps >= this.maxSteps) return 'steps';
    if (this.elapsedMs() >= this.maxDurationMs) return 'time';
    return 'ok';
  }
}

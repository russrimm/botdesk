/**
 * A string that must never be logged, serialized, or sent to a model.
 * Vault / Secure-Form values travel as `Secret` until the Computer adapter calls `reveal()`
 * at the moment of injection into a page.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  get length(): number {
    return this.#value.length;
  }

  toString(): string {
    return '[REDACTED]';
  }

  toJSON(): string {
    return '[REDACTED]';
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'Secret([REDACTED])';
  }
}

/** Typed application error that maps to an HTTP status in the hub. */
export class BotdeskError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'BotdeskError';
  }
}

export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'limit_exceeded'
  | 'policy_denied'
  | 'domain_mismatch'
  | 'computer_unavailable'
  | 'model_error'
  | 'internal';

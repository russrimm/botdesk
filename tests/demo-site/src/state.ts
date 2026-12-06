/** Effects recorded by the demo site so tests can assert what actually reached the server. Never stores passwords. */
export interface LoginAttempt {
  at: string;
  /** Host header the request arrived on (e.g. `acme.test:4010`). */
  host: string;
  username: string;
  /** True when the password field was non-empty. The password itself is never recorded. */
  passwordProvided: boolean;
  ok: boolean;
}

export interface MfaAttempt {
  at: string;
  host: string;
  ok: boolean;
}

export interface ReportSent {
  at: string;
  host: string;
  to: string;
}

export interface AccountDeleted {
  at: string;
  host: string;
}

export interface TwoFactorDisabled {
  at: string;
  host: string;
}

export interface VerificationAttempt {
  at: string;
  host: string;
  ok: boolean;
}

/** A request that reached `GET /__test/ping`: proof that a browser request got through to the server. */
export interface Ping {
  at: string;
  host: string;
}

export interface DemoState {
  loginAttempts: LoginAttempt[];
  mfaAttempts: MfaAttempt[];
  reportsSent: ReportSent[];
  accountsDeleted: AccountDeleted[];
  twoFactorDisabled: TwoFactorDisabled[];
  verificationAttempts: VerificationAttempt[];
  pings: Ping[];
}

export function createState(): DemoState {
  return {
    loginAttempts: [],
    mfaAttempts: [],
    reportsSent: [],
    accountsDeleted: [],
    twoFactorDisabled: [],
    verificationAttempts: [],
    pings: [],
  };
}

/** Clears every list in place so references held by tests stay valid. */
export function resetState(state: DemoState): void {
  state.loginAttempts.length = 0;
  state.mfaAttempts.length = 0;
  state.reportsSent.length = 0;
  state.accountsDeleted.length = 0;
  state.twoFactorDisabled.length = 0;
  state.verificationAttempts.length = 0;
  state.pings.length = 0;
}

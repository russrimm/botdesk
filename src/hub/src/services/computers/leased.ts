import { BotdeskError } from '@botdesk/shared';
import type {
  ActResult,
  Computer,
  ComputerAction,
  ComputerCapabilities,
  ComputerEvent,
  ComputerStatus,
  ExecOptions,
  ExecResult,
  ExtractOptions,
  ExtractResult,
  FileEntry,
  Frame,
  HumanInputEvent,
  NetworkPolicy,
  OpenScreenOptions,
  ScreenController,
  ScreenInfo,
  ScreenshotOptions,
  SecretFillRequest,
  SecretFillResult,
  SemanticAction,
  SemanticResult,
  SemanticSnapshot,
  TargetDescription,
  Unsubscribe,
} from '@botdesk/shared';
import { AbortedError, sleep } from '../../util/async';

/** What both `Computer` adapters answer when the human controls the screen. */
const HUMAN_CONTROL_ERROR = 'screen_controlled_by_human';
const MAX_RACE_RETRIES = 40;

export interface LeaseHooks {
  /** True while the human controls the screen (the agent must wait). */
  isHumanControlled(screenId: string): boolean;
  /** Resolves when the human gave control back, rejects when the screen is gone. Must honor `signal`. */
  waitForHumanRelease(screenId: string, signal: AbortSignal): Promise<void>;
  /** Marks the computer as in use (idle suspension). */
  touch(): void;
}

const refuse = (what: string): BotdeskError => new BotdeskError('forbidden', `Bots cannot ${what}.`, 403);

/**
 * The `Computer` a run sees through its screen lease.
 *
 *  - It is bound to ONE screen: any other screen id is refused.
 *  - It is pausable: while the human controls the screen, `act`, `semantic` and `fillSecret` WAIT (and stay abortable
 *    through the run's signal) instead of failing, then continue once control is handed back.
 *  - It is restricted: a bot cannot start or stop the computer, open or close screens, change who controls a screen,
 *    inject human input, export state, or touch the network policy.
 */
export class LeasedComputer implements Computer {
  readonly id: string;
  readonly backend: Computer['backend'];
  readonly capabilities: ComputerCapabilities;

  describeAt?: (screenId: string, x: number, y: number) => Promise<TargetDescription | null>;
  snapshot?: (screenId: string, opts?: { depth?: number; maxChars?: number }) => Promise<SemanticSnapshot>;
  semantic?: (screenId: string, action: SemanticAction) => Promise<SemanticResult>;
  extract?: (screenId: string, opts?: ExtractOptions) => Promise<ExtractResult>;
  exec?: (command: string, opts?: ExecOptions) => Promise<ExecResult>;
  readFile?: (path: string) => Promise<Uint8Array>;
  writeFile?: (path: string, data: Uint8Array) => Promise<void>;
  listFiles?: (path: string) => Promise<FileEntry[]>;

  readonly #inner: Computer;
  readonly #screenId: string;
  readonly #signal: AbortSignal;
  readonly #hooks: LeaseHooks;

  constructor(inner: Computer, screenId: string, signal: AbortSignal, hooks: LeaseHooks) {
    this.#inner = inner;
    this.#screenId = screenId;
    this.#signal = signal;
    this.#hooks = hooks;
    this.id = inner.id;
    this.backend = inner.backend;
    this.capabilities = inner.capabilities;

    if (inner.describeAt) {
      const describeAt = inner.describeAt.bind(inner);
      this.describeAt = async (screenId, x, y) => {
        this.#check(screenId);
        this.#hooks.touch();
        return describeAt(screenId, x, y);
      };
    }
    if (inner.snapshot) {
      const snapshot = inner.snapshot.bind(inner);
      this.snapshot = async (screenId, opts) => {
        this.#check(screenId);
        this.#hooks.touch();
        return snapshot(screenId, opts);
      };
    }
    if (inner.extract) {
      const extract = inner.extract.bind(inner);
      this.extract = async (screenId, opts) => {
        this.#check(screenId);
        this.#hooks.touch();
        return extract(screenId, opts);
      };
    }
    if (inner.semantic) {
      const semantic = inner.semantic.bind(inner);
      this.semantic = async (screenId, action) => {
        this.#check(screenId);
        for (let attempt = 0; ; attempt++) {
          await this.#waitWhileHuman(screenId);
          const result = await semantic(screenId, action);
          this.#hooks.touch();
          // The human took control between the check and the call: nothing ran, so wait and issue it again.
          if (result.ok || result.error !== HUMAN_CONTROL_ERROR || attempt >= MAX_RACE_RETRIES) return result;
          await this.#settleRace(screenId);
        }
      };
    }
    if (inner.exec) {
      const exec = inner.exec.bind(inner);
      this.exec = (command, opts) => {
        this.#hooks.touch();
        return exec(command, opts);
      };
    }
    if (inner.readFile) {
      const readFile = inner.readFile.bind(inner);
      this.readFile = (path) => {
        this.#hooks.touch();
        return readFile(path);
      };
    }
    if (inner.writeFile) {
      const writeFile = inner.writeFile.bind(inner);
      this.writeFile = (path, data) => {
        this.#hooks.touch();
        return writeFile(path, data);
      };
    }
    if (inner.listFiles) {
      const listFiles = inner.listFiles.bind(inner);
      this.listFiles = (path) => {
        this.#hooks.touch();
        return listFiles(path);
      };
    }
  }

  #check(screenId: string): void {
    if (screenId !== this.#screenId) throw refuse('use a screen that is not leased to this run');
  }

  async #waitWhileHuman(screenId: string): Promise<void> {
    if (this.#signal.aborted) throw new AbortedError();
    while (this.#hooks.isHumanControlled(screenId)) {
      await this.#hooks.waitForHumanRelease(screenId, this.#signal);
    }
  }

  /** The adapter says "human" while the hub does not (a hand-over in flight): give it a moment instead of spinning. */
  async #settleRace(screenId: string): Promise<void> {
    if (!this.#hooks.isHumanControlled(screenId)) await sleep(50, this.#signal);
  }

  async act(screenId: string, actions: ComputerAction[]): Promise<ActResult> {
    this.#check(screenId);
    for (let attempt = 0; ; attempt++) {
      await this.#waitWhileHuman(screenId);
      const result = await this.#inner.act(screenId, actions);
      this.#hooks.touch();
      const raced = !result.ok && result.error === HUMAN_CONTROL_ERROR;
      // Only a batch that did not start is retried; one that already ran part of its actions is reported as failed so the
      // model re-plans from what the human left on screen.
      if (!raced || (result.failedIndex ?? 0) > 0 || attempt >= MAX_RACE_RETRIES) return result;
      await this.#settleRace(screenId);
    }
  }

  async fillSecret(screenId: string, req: SecretFillRequest): Promise<SecretFillResult> {
    this.#check(screenId);
    await this.#waitWhileHuman(screenId);
    const result = await this.#inner.fillSecret(screenId, req);
    this.#hooks.touch();
    return result;
  }

  async screenshot(screenId: string, opts?: ScreenshotOptions): Promise<Frame> {
    this.#check(screenId);
    this.#hooks.touch();
    return this.#inner.screenshot(screenId, opts);
  }

  async pageInfo(screenId: string): Promise<{ url: string; title: string }> {
    this.#check(screenId);
    return this.#inner.pageInfo(screenId);
  }

  async listScreens(): Promise<ScreenInfo[]> {
    return (await this.#inner.listScreens()).filter((screen) => screen.id === this.#screenId);
  }

  status(): Promise<ComputerStatus> {
    return this.#inner.status();
  }

  on(_listener: (event: ComputerEvent) => void): Unsubscribe {
    return () => undefined;
  }

  // -- not available to bots ---------------------------------------------------------------------------------------
  start(): Promise<void> {
    return Promise.reject(refuse('start the computer'));
  }
  stop(): Promise<void> {
    return Promise.reject(refuse('stop the computer'));
  }
  openScreen(_opts?: OpenScreenOptions): Promise<ScreenInfo> {
    return Promise.reject(refuse('open screens'));
  }
  closeScreen(): Promise<void> {
    return Promise.reject(refuse('close screens'));
  }
  subscribeFrames(): Unsubscribe {
    throw refuse('watch screens');
  }
  handleInput(_screenId: string, _event: HumanInputEvent): Promise<void> {
    return Promise.reject(refuse('send human input'));
  }
  setController(_screenId: string, _controller: ScreenController): void {
    throw refuse('change who controls a screen');
  }
  setNetworkPolicy(_policy: NetworkPolicy): Promise<void> {
    return Promise.reject(refuse('change the network policy'));
  }
  exportState(): Promise<Uint8Array> {
    return Promise.reject(refuse('export the computer state'));
  }
  importState(_data: Uint8Array): Promise<void> {
    return Promise.reject(refuse('import computer state'));
  }
}

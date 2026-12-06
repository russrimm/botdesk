/** Fixtures for the teach tests: a FakeComputer behind fake `computers` and `takeovers` services, like hub-core's. */
import { FakeComputer } from '@botdesk/computer-core/testing';
import type {
  Computer,
  HumanInputEvent,
  ScreenController,
  ScreenInfo,
  ScreenState,
} from '@botdesk/shared';
import type { ContextOverrides } from '../context';
import {
  registerService,
  SERVICE_KEYS,
  type ComputerService,
  type TakeoverService,
} from '../services/types';
import { MODEL_FACTORY_KEY } from '../ports/features/models';
import { makeFeatureEnv, type FeatureTestEnv } from '../ports/features/testing';
import type { ModelClient } from '@botdesk/agent';
import {
  RECORDING_SERVICE_KEY,
  RecordingServiceImpl,
  type RecordingServiceOptions,
} from './service';

export const START_URL = 'https://app.example.com/login';

export class FakeComputers implements ComputerService {
  readonly ensured: { userId: string; botId: string }[] = [];
  /** Make the next `ensureScreen` fail. */
  failNext?: Error;
  #screenId: string | undefined;

  constructor(
    readonly fake: FakeComputer,
    private readonly userId: string,
  ) {}

  #state(info: ScreenInfo): ScreenState {
    return {
      id: info.id,
      computerId: this.fake.id,
      botId: info.botId ?? '',
      label: info.label,
      kind: 'browser',
      width: info.width,
      height: info.height,
      ...(info.url ? { url: info.url } : {}),
      ...(info.title ? { title: info.title } : {}),
      controller: info.controller,
    };
  }

  async ensureScreen(userId: string, botId: string): Promise<ScreenState> {
    this.ensured.push({ userId, botId });
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    await this.fake.start();
    const existing = this.#screenId
      ? (await this.fake.listScreens()).find((s) => s.id === this.#screenId)
      : undefined;
    const info = existing ?? (await this.fake.openScreen({ botId, label: 'Ada', url: START_URL }));
    this.#screenId = info.id;
    return this.#state(info);
  }

  async getScreen(_userId: string, screenId: string): Promise<ScreenState | undefined> {
    const info = (await this.fake.listScreens()).find((s) => s.id === screenId);
    return info ? this.#state(info) : undefined;
  }

  controllerOf(_userId: string, screenId: string): ScreenController | undefined {
    return this.fake.getController(screenId);
  }

  rawComputer(userId: string): Computer | undefined {
    return userId === this.userId ? this.fake : undefined;
  }
}

export class FakeTakeovers implements TakeoverService {
  readonly calls: string[] = [];
  /** Make the next `takeControl` fail. */
  failNext?: Error;

  constructor(private readonly computers: FakeComputers) {}

  async takeControl(_userId: string, screenId: string): Promise<ScreenState> {
    this.calls.push(`take:${screenId}`);
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    this.computers.fake.setController(screenId, 'human');
    return (await this.computers.getScreen('', screenId)) as ScreenState;
  }

  async releaseControl(_userId: string, screenId: string): Promise<ScreenState> {
    this.calls.push(`release:${screenId}`);
    this.computers.fake.setController(screenId, 'idle');
    return (await this.computers.getScreen('', screenId)) as ScreenState;
  }
}

export interface TeachEnv extends FeatureTestEnv {
  fake: FakeComputer;
  computers: FakeComputers;
  takeovers: FakeTakeovers;
  recordings: RecordingServiceImpl;
  /** What hub-core does for every input event: apply it to the computer, then tell the tap. */
  input(...events: (HumanInputEvent | HumanInputEvent[])[]): Promise<void>;
  /** Register `model` as hub-core's `modelFactory`. */
  useModel(model: ModelClient): void;
}

export async function makeTeachEnv(
  options: { service?: RecordingServiceOptions; overrides?: ContextOverrides } = {},
): Promise<TeachEnv> {
  const env = await makeFeatureEnv({}, options.overrides);
  const fake = new FakeComputer({
    id: 'test-computer',
    startUrl: START_URL,
    startTitle: 'Sign in',
  });
  const computers = new FakeComputers(fake, env.user.id);
  const takeovers = new FakeTakeovers(computers);
  const recordings = new RecordingServiceImpl(env.ctx, {
    frameDelayMs: 0,
    describeTimeoutMs: 500,
    polish: false,
    ...options.service,
  });
  registerService(env.ctx, SERVICE_KEYS.computers, computers);
  registerService(env.ctx, SERVICE_KEYS.takeovers, takeovers);
  registerService(env.ctx, SERVICE_KEYS.inputTap, recordings);
  registerService(env.ctx, RECORDING_SERVICE_KEY, recordings);
  return {
    ...env,
    fake,
    computers,
    takeovers,
    recordings,
    async input(...events) {
      const id = (await fake.listScreens())[0]?.id ?? '';
      for (const event of events.flat()) {
        await fake.handleInput(id, event);
        recordings.onHumanInput({ userId: env.user.id, screenId: id, event, computer: fake });
      }
    },
    useModel(model) {
      registerService(env.ctx, MODEL_FACTORY_KEY, () => model);
    },
    async close() {
      await recordings.close();
      await env.close();
    },
  };
}

// --- input helpers ----------------------------------------------------------

export const click = (x: number, y: number): HumanInputEvent[] => [
  { type: 'mouse', action: 'down', x, y, button: 'left' },
  { type: 'mouse', action: 'up', x, y, button: 'left' },
];

/** Characters as the PWA sends them: one committed `text` event per character. */
export const typed = (text: string): HumanInputEvent[] =>
  [...text].map((ch) => ({ type: 'text', text: ch }));

export const press = (
  key: string,
  modifiers: ('Alt' | 'Control' | 'Meta' | 'Shift')[] = [],
): HumanInputEvent => ({
  type: 'key',
  action: 'press',
  key,
  ...(modifiers.length > 0 ? { modifiers } : {}),
});

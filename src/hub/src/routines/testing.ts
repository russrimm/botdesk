/** Fixtures for the routine tests: services on a controllable clock, with page contents served from a map. */
import type { ModelClient } from '@botdesk/agent';
import type { Routine, RoutineInput, RoutineTrigger } from '@botdesk/shared';
import type { HubConfig } from '../config';
import type { ContextOverrides } from '../context';
import { registerService, SERVICE_KEYS } from '../services/types';
import type { ConnectorServiceImpl } from '../connectors/service';
import { optionalService } from '../ports/features/core-services';
import { MODEL_FACTORY_KEY } from '../ports/features/models';
import { makeFeatureEnv, type FeatureTestEnv } from '../ports/features/testing';
import { RoutineScheduler, type SchedulerOptions } from './scheduler';
import { RoutineServiceImpl, type RoutineServiceOptions } from './service';
import { WatchChecker } from './watch';

export const START = Date.parse('2026-12-05T12:00:00Z');

export interface RoutineEnv extends FeatureTestEnv {
  clock: { now: number };
  routines: RoutineServiceImpl;
  watch: WatchChecker;
  scheduler: RoutineScheduler;
  /** Page contents by URL for the default test `readPage`; an Error value makes the check fail. */
  pages: Map<string, string | Error>;
  advance(ms: number): void;
  /** Register `model` as hub-core's `modelFactory`. */
  useModel(model: ModelClient): void;
  /** Another hub replica: its own service and scheduler instances over the same store and clock. */
  replica(options?: SchedulerOptions): {
    routines: RoutineServiceImpl;
    scheduler: RoutineScheduler;
  };
}

export async function makeRoutineEnv(
  options: {
    config?: Partial<HubConfig>;
    /** Context overrides, for example a capturing logger. */
    overrides?: ContextOverrides;
    service?: RoutineServiceOptions;
    scheduler?: SchedulerOptions;
  } = {},
): Promise<RoutineEnv> {
  const env = await makeFeatureEnv(options.config, options.overrides);
  const clock = { now: START };
  const now = (): number => clock.now;
  const routines = new RoutineServiceImpl(env.ctx, {
    now,
    allowPrivateWatchUrls: true,
    ...options.service,
  });
  registerService(env.ctx, SERVICE_KEYS.routines, routines);
  const pages = new Map<string, string | Error>();
  const watch = new WatchChecker(env.ctx, {
    now,
    connectors: () => optionalService<ConnectorServiceImpl>(env.ctx, SERVICE_KEYS.connectors),
    readPage: async (url) => {
      const page = pages.get(url);
      if (page instanceof Error) throw page;
      if (page === undefined) throw new Error('The page answered HTTP 404.');
      return page;
    },
  });
  const scheduler = new RoutineScheduler(env.ctx, routines, watch, {
    now,
    leaseSettleMs: 0,
    ...options.scheduler,
  });
  return {
    ...env,
    clock,
    routines,
    watch,
    scheduler,
    pages,
    advance(ms) {
      clock.now += ms;
    },
    useModel(model) {
      registerService(env.ctx, MODEL_FACTORY_KEY, () => model);
    },
    replica(replicaOptions = {}) {
      const other = new RoutineServiceImpl(env.ctx, {
        now,
        allowPrivateWatchUrls: true,
        ...options.service,
      });
      return {
        routines: other,
        scheduler: new RoutineScheduler(env.ctx, other, watch, {
          now,
          leaseSettleMs: 0,
          ...replicaOptions,
        }),
      };
    },
    async close() {
      await scheduler.stop();
      await routines.flush(3000);
      await env.close();
    },
  };
}

export const every = (minutes: number): RoutineTrigger => ({
  type: 'schedule',
  everyMinutes: minutes,
  timezone: 'America/Chicago',
});
export const cron = (expression: string, timezone = 'America/Chicago'): RoutineTrigger => ({
  type: 'schedule',
  cron: expression,
  timezone,
});
export const webhook = (filter?: string): RoutineTrigger => ({
  type: 'webhook',
  ...(filter ? { filter } : {}),
});

export const input = (
  env: Pick<FeatureTestEnv, 'bot'>,
  overrides: Partial<RoutineInput> = {},
): RoutineInput => ({
  botId: env.bot.id,
  name: 'Morning briefing',
  instruction: 'Summarize my calendar and tell me what is urgent.',
  triggers: [every(60)],
  ...overrides,
});

export async function createRoutine(
  env: RoutineEnv,
  overrides: Partial<RoutineInput> = {},
): Promise<Routine> {
  return env.routines.create(env.user.id, input(env, overrides));
}

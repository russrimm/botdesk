import type { RunInput, RunResult, RuntimeConfig, RuntimeEvent } from '../src/index';
import { BotRuntime, ScriptedModel, scanText } from '../src/index';
import type { BotProfile, RunContext } from '../src/index';
import type { World, WorldOptions } from './fakes';
import { botProfile, createWorld, makeCtx } from './fakes';

export interface Harness {
  world: World;
  model: ScriptedModel;
  runtime: BotRuntime;
  events: RuntimeEvent[];
  ctx: RunContext;
  abort: AbortController;
  logs: string[];
  bot: BotProfile;
  /** Run the bot with `instruction` as the user's message. */
  run(instruction?: string, extra?: Partial<RunInput>): Promise<RunResult>;
  eventTypes(): string[];
}

export interface HarnessOptions {
  world?: WorldOptions;
  model?: ScriptedModel;
  config?: RuntimeConfig;
  bot?: Partial<BotProfile>;
  ctx?: { trigger?: RunContext['trigger']; background?: boolean };
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const world = createWorld(options.world);
  const model = options.model ?? new ScriptedModel();
  const runtime = new BotRuntime({
    model,
    ports: world.ports,
    ...(options.config ? { config: options.config } : {}),
  });
  const { ctx, abort, logs } = makeCtx(options.ctx);
  const events: RuntimeEvent[] = [];
  const bot = botProfile(options.bot);
  return {
    world,
    model,
    runtime,
    events,
    ctx,
    abort,
    logs,
    bot,
    run: (instruction, extra) =>
      runtime.run({
        ctx,
        bot,
        ...(instruction ? { instruction } : {}),
        onEvent: (e) => events.push(e),
        ...extra,
      }),
    eventTypes: () => events.map((e) => e.type),
  };
}

/** Every surface that must stay free of secrets, as `[name, text]`. */
export function leakSurfaces(h: Harness, result?: RunResult): [string, string][] {
  const surfaces: [string, string][] = [];
  h.model.requests.forEach((r, i) => surfaces.push([`model request #${i}`, scanText(r)]));
  surfaces.push(['events', JSON.stringify(h.events)]);
  surfaces.push(['messages', JSON.stringify([...h.world.messaging.messages.values()])]);
  surfaces.push(['message updates', JSON.stringify(h.world.messaging.updateCalls)]);
  surfaces.push(['approval requests', JSON.stringify(h.world.approval.requests)]);
  surfaces.push(['secure form specs', JSON.stringify(h.world.secureForm.requests)]);
  surfaces.push(['takeover requests', JSON.stringify(h.world.takeover.requests)]);
  h.world.artifacts.images.forEach((img, i) =>
    surfaces.push([`artifact #${i}`, Buffer.from(img.data).toString('latin1')]),
  );
  surfaces.push(['logs', h.logs.join('\n')]);
  if (result) surfaces.push(['run result', JSON.stringify(result)]);
  return surfaces;
}

/** Names of the surfaces in which any of `needles` appears. Empty means no leak. */
export function findLeaks(h: Harness, needles: readonly string[], result?: RunResult): string[] {
  return leakSurfaces(h, result)
    .filter(([, text]) => needles.some((n) => text.includes(n)))
    .map(([name]) => name);
}

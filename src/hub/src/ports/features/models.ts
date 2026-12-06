import { FoundryResponsesClient, generateJson, type ModelClient } from '@botdesk/agent';
import type { z } from 'zod';
import type { HubContext } from '../../context';

/** Hub-core may register `modelFactory` (a function returning a `ModelClient`, or a `ModelClient` itself). */
export const MODEL_FACTORY_KEY = 'modelFactory';

const foundryClients = new WeakMap<HubContext, ModelClient>();

function isModelClient(value: unknown): value is ModelClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { create?: unknown }).create === 'function'
  );
}

/**
 * The model for cheap one-shot calls (filters, change judges, suggestions, skill polish).
 * Order: hub-core's `modelFactory` -> Foundry from config (`FOUNDRY_ENDPOINT` / `FOUNDRY_DEPLOYMENT`, Entra auth) ->
 * undefined (scripted mode: model-dependent features are skipped).
 */
export function resolveModel(ctx: HubContext): ModelClient | undefined {
  const factory = ctx.services.get(MODEL_FACTORY_KEY);
  if (typeof factory === 'function') {
    const made = (factory as () => unknown)();
    if (isModelClient(made)) return made;
  } else if (isModelClient(factory)) {
    return factory;
  }
  if (ctx.config.modelMode === 'foundry' && ctx.config.foundryEndpoint) {
    let client = foundryClients.get(ctx);
    if (!client) {
      client = new FoundryResponsesClient({
        endpoint: ctx.config.foundryEndpoint,
        deployment: ctx.config.foundryDeployment,
      });
      foundryClients.set(ctx, client);
    }
    return client;
  }
  return undefined;
}

export interface AskJsonArgs<T> {
  schema: z.ZodType<T>;
  /** Structured-output name and routing label for the model client. */
  name: string;
  instructions: string;
  input: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

/** One cheap structured model call. Returns undefined when no model is available; throws when the call fails. */
export async function askJson<T>(ctx: HubContext, args: AskJsonArgs<T>): Promise<T | undefined> {
  const model = resolveModel(ctx);
  if (!model) return undefined;
  return generateJson({
    model,
    schema: args.schema,
    name: args.name,
    label: args.name,
    instructions: args.instructions,
    input: args.input,
    maxOutputTokens: args.maxOutputTokens ?? 700,
    reasoningEffort: 'low',
    ...(args.signal ? { signal: args.signal } : {}),
  });
}

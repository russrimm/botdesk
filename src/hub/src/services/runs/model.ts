import { BotdeskError } from '@botdesk/shared';
import { FoundryResponsesClient, ScriptedModel, reply, type ModelClient } from '@botdesk/agent';
import type { HubContext } from '../../context';

const FALLBACK_TEXT =
  '(Scripted model: nothing is queued for this turn. Load a script with POST /api/dev/model-script, or set FOUNDRY_ENDPOINT to use the real model.)';

/**
 * Chooses the model client for runs: the Foundry Responses client (`MODEL_MODE=foundry`, Entra auth, no keys) or the
 * deterministic `ScriptedModel` (`MODEL_MODE=scripted`: tests, demos and E2E, fed through `POST /api/dev/model-script`).
 */
export class ModelProvider {
  #scripted = ModelProvider.#newScripted();
  #foundry: FoundryResponsesClient | undefined;

  constructor(private readonly hub: HubContext) {}

  static #newScripted(): ScriptedModel {
    const model = new ScriptedModel();
    // A chat with nothing scripted still answers instead of failing the run.
    model.handle('planner', () => reply.text(FALLBACK_TEXT));
    return model;
  }

  get mode(): 'foundry' | 'scripted' {
    return this.hub.config.modelMode;
  }

  /** The scripted model every scripted run uses. */
  get scripted(): ScriptedModel {
    return this.#scripted;
  }

  /** Drops every queued step and recorded request (a fresh scripted model). */
  resetScripted(): ScriptedModel {
    this.#scripted = ModelProvider.#newScripted();
    return this.#scripted;
  }

  /** The client for a new run. Fails with a clear message when the real model is not configured. */
  client(): ModelClient {
    if (this.hub.config.modelMode === 'scripted') return this.#scripted;
    const { foundryEndpoint, foundryDeployment } = this.hub.config;
    if (!foundryEndpoint) {
      throw new BotdeskError('model_error', 'The model is not configured. Set FOUNDRY_ENDPOINT (and FOUNDRY_DEPLOYMENT).', 503);
    }
    this.#foundry ??= new FoundryResponsesClient({ endpoint: foundryEndpoint, deployment: foundryDeployment });
    return this.#foundry;
  }

  /** The shared Foundry client, or undefined in scripted mode (other features reuse it for cheap one-shot calls). */
  foundryClient(): ModelClient | undefined {
    if (this.hub.config.modelMode !== 'foundry' || !this.hub.config.foundryEndpoint) return undefined;
    return this.client();
  }
}

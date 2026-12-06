import { DefaultAzureCredential, type TokenCredential } from '@azure/identity';
import { BotdeskError } from '@botdesk/shared';
import OpenAI, { APIError, APIUserAbortError, type ClientOptions } from 'openai';
import { AbortError } from '../util/async';
import type {
  ModelCallOptions,
  ModelClient,
  ModelRequest,
  ModelResponse,
  OutputItem,
} from './types';

/** Entra scope for Azure AI Foundry / Azure OpenAI resources. */
export const FOUNDRY_SCOPE = 'https://cognitiveservices.azure.com/.default';

export type TokenProvider = () => Promise<string>;

/** Caches an Entra access token until shortly before it expires and de-duplicates concurrent refreshes. */
export function createTokenProvider(
  credential: TokenCredential,
  scope: string = FOUNDRY_SCOPE,
  now: () => number = Date.now,
): TokenProvider {
  let cached: { token: string; expiresOn: number } | undefined;
  let inflight: Promise<string> | undefined;
  return () => {
    if (cached && cached.expiresOn - now() > 5 * 60_000) return Promise.resolve(cached.token);
    inflight ??= (async () => {
      try {
        const access = await credential.getToken(scope);
        if (!access?.token)
          throw new BotdeskError(
            'model_error',
            'No Entra token was issued for the model endpoint.',
            502,
          );
        cached = { token: access.token, expiresOn: access.expiresOnTimestamp };
        return access.token;
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  };
}

export interface FoundryResponsesClientOptions {
  /** `https://<resource>.cognitiveservices.azure.com/` (a trailing `openai/v1/` is accepted). */
  endpoint: string;
  /** Deployment name, e.g. `gpt-6-luna`. Used as the request `model`. */
  deployment: string;
  /** Defaults to `DefaultAzureCredential`. */
  credential?: TokenCredential;
  /** Overrides `credential`; resolves a bearer token for each attempt. */
  tokenProvider?: TokenProvider;
  scope?: string;
  /** Custom fetch (tests). */
  fetch?: ClientOptions['fetch'];
  maxRetries?: number;
  timeoutMs?: number;
}

/** `https://x.cognitiveservices.azure.com/` -> `https://x.cognitiveservices.azure.com/openai/v1/`. */
export function foundryBaseUrl(endpoint: string): string {
  let e = endpoint.trim();
  if (!/^https?:\/\//i.test(e)) e = `https://${e}`;
  e = e.replace(/\/+$/, '');
  if (/\/openai\/v1$/i.test(e)) return `${e}/`;
  return `${e}/openai/v1/`;
}

function normalizeResponse(raw: unknown): ModelResponse {
  const r = raw as {
    id?: unknown;
    status?: unknown;
    output?: unknown;
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } | null;
    incomplete_details?: { reason?: string } | null;
    error?: { code?: string; message?: string } | null;
  };
  if (!r || typeof r.id !== 'string' || !Array.isArray(r.output)) {
    throw new BotdeskError(
      'model_error',
      'The model endpoint returned an unexpected response shape.',
      502,
    );
  }
  return {
    id: r.id,
    status: r.status as ModelResponse['status'],
    output: r.output as OutputItem[],
    usage: r.usage
      ? {
          input_tokens: r.usage.input_tokens,
          output_tokens: r.usage.output_tokens,
          total_tokens: r.usage.total_tokens,
        }
      : undefined,
    incomplete_details: r.incomplete_details ?? null,
    error: r.error ?? null,
  };
}

function mapError(err: unknown): Error {
  if (err instanceof APIUserAbortError) return new AbortError();
  if (err instanceof Error && err.name === 'AbortError') return err;
  if (err instanceof BotdeskError) return err;
  if (err instanceof APIError) {
    const status = typeof err.status === 'number' ? err.status : 502;
    return new BotdeskError(
      'model_error',
      `Model request failed (${status}): ${err.message}`.slice(0, 600),
      status === 429 ? 429 : 502,
      {
        status,
        code: err.code ?? undefined,
      },
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return new BotdeskError('model_error', `Model request failed: ${message}`.slice(0, 600), 502);
}

/**
 * The real model client: Responses API on an Azure AI Foundry / Azure OpenAI resource, authenticated with an Entra
 * bearer token (no API keys). Uses the `openai` SDK against the v1 route (`{endpoint}openai/v1/responses`) with an
 * async `apiKey` function, which the SDK calls for every attempt and sends as `Authorization: Bearer <token>`.
 */
export class FoundryResponsesClient implements ModelClient {
  readonly deployment: string;
  readonly baseURL: string;
  readonly #client: OpenAI;

  constructor(options: FoundryResponsesClientOptions) {
    this.deployment = options.deployment;
    this.baseURL = foundryBaseUrl(options.endpoint);
    const provider =
      options.tokenProvider ??
      createTokenProvider(options.credential ?? new DefaultAzureCredential(), options.scope);
    this.#client = new OpenAI({
      baseURL: this.baseURL,
      apiKey: provider,
      maxRetries: options.maxRetries ?? 3,
      timeout: options.timeoutMs ?? 300_000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async create(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    const body = { ...request, model: request.model ?? this.deployment };
    try {
      // The SDK's static types lag the GA `computer` tool, so the body is passed through untyped.
      const raw = await this.#client.responses.create(
        body as never,
        options?.signal ? { signal: options.signal } : undefined,
      );
      return normalizeResponse(raw);
    } catch (err) {
      throw mapError(err);
    }
  }
}

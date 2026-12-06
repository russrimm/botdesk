import { BotdeskError } from '@botdesk/shared';
import { z } from 'zod';
import { errorMessage } from '../util/async';
import type { JsonObject, ModelClient, ModelRequest, TextFormat } from './types';
import { responseText } from './types';

/** JSON Schema (no `$schema` key) for a zod schema; used for function tools and structured outputs. */
export function toJsonSchema(schema: z.ZodType): JsonObject {
  const js = z.toJSONSchema(schema) as JsonObject;
  delete js.$schema;
  return js;
}

/** Pull a JSON value out of model text (plain, fenced, or surrounded by prose). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    /* fall through to bracket scanning */
  }
  const start = candidate.search(/[{[]/);
  if (start >= 0) {
    const open = candidate[start];
    const close = open === '{' ? '}' : ']';
    const end = candidate.lastIndexOf(close);
    if (end > start) return JSON.parse(candidate.slice(start, end + 1));
  }
  throw new Error('The reply did not contain JSON.');
}

export interface GenerateJsonOptions<T> {
  model: ModelClient;
  schema: z.ZodType<T>;
  /** Structured-output name; sanitized to `[A-Za-z0-9_-]{1,64}`. */
  name: string;
  instructions: string;
  input: string;
  /** Routing label for the model client (`review`, `summarize`, `skill`). */
  label?: string;
  deployment?: string;
  maxOutputTokens?: number;
  reasoningEffort?: NonNullable<ModelRequest['reasoning']>['effort'];
  signal?: AbortSignal;
  /** Parse/validation attempts including the first one (default 2). */
  attempts?: number;
  /** Force one output format; by default `json_schema` falls back to `json_object` then plain text on HTTP 400. */
  format?: 'json_schema' | 'json_object' | 'none';
}

function isBadRequest(err: unknown): boolean {
  return (
    err instanceof BotdeskError && (err.details as { status?: number } | undefined)?.status === 400
  );
}

/** A 400 that names the `reasoning` parameter (a deployment that is not a reasoning model). */
export function rejectsReasoning(err: unknown): boolean {
  return isBadRequest(err) && /reasoning/i.test(err instanceof Error ? err.message : '');
}

/**
 * Ask the model for a JSON document and validate it with zod. Used by Auto Review and summarization.
 * Throws when the model call fails or no valid document arrives within `attempts`.
 */
export async function generateJson<T>(options: GenerateJsonOptions<T>): Promise<T> {
  const schemaName = options.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'result';
  const jsonSchema = toJsonSchema(options.schema);
  const formats: ('json_schema' | 'json_object' | 'none')[] = options.format
    ? [options.format]
    : ['json_schema', 'json_object', 'none'];
  const attempts = Math.max(1, options.attempts ?? 2);
  let formatIndex = 0;
  let feedback = '';
  let maxTokens = options.maxOutputTokens;
  let effort = options.reasoningEffort;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; ) {
    const format = formats[Math.min(formatIndex, formats.length - 1)] ?? 'none';
    const textFormat: TextFormat | undefined =
      format === 'json_schema'
        ? { type: 'json_schema', name: schemaName, schema: jsonSchema, strict: false }
        : format === 'json_object'
          ? { type: 'json_object' }
          : undefined;
    const request: ModelRequest = {
      ...(options.deployment ? { model: options.deployment } : {}),
      instructions: `${options.instructions}\n\nReply with a single JSON document that matches this JSON Schema and nothing else:\n${JSON.stringify(jsonSchema)}`,
      input: feedback ? `${options.input}\n\n${feedback}` : options.input,
      ...(textFormat ? { text: { format: textFormat } } : {}),
      ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
      ...(effort ? { reasoning: { effort } } : {}),
    };
    let text: string;
    try {
      const response = await options.model.create(request, {
        signal: options.signal,
        label: options.label ?? 'review',
      });
      text = responseText(response);
      if (!text && response.status === 'incomplete') {
        maxTokens = Math.min((maxTokens ?? 1000) * 2, 16_000);
        lastError = new Error('The model ran out of output tokens before answering.');
        attempt += 1;
        continue;
      }
    } catch (err) {
      if (rejectsReasoning(err) && effort) {
        effort = undefined;
        lastError = err;
        continue;
      }
      if (isBadRequest(err) && formatIndex < formats.length - 1) {
        formatIndex += 1;
        lastError = err;
        continue;
      }
      throw err;
    }
    try {
      const parsed = options.schema.safeParse(extractJson(text));
      if (parsed.success) return parsed.data;
      lastError = new Error(
        parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
      );
    } catch (err) {
      lastError = err;
    }
    feedback = `Your previous reply was not valid (${errorMessage(lastError, 240)}). Return only the JSON document.`;
    attempt += 1;
  }
  throw new BotdeskError(
    'model_error',
    `The model did not return valid JSON: ${errorMessage(lastError)}`,
    502,
  );
}

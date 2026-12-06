/**
 * Errors of the Playwright Workspaces remote MCP server.
 *
 * Documented codes (verified): https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp#error-handling
 * "A tool error includes a stable error code, a customer-safe message, a `retryable` value, and correlation information."
 * How those four fields are laid out inside the MCP result is not documented, so `parseToolError` accepts structured
 * content, JSON text and plain text that names the code. (unvalidated)
 */
import type { ToolResult } from './types';
import { clip, isRecord } from './util';

export type McpFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'session_gone'
  | 'transport_session_lost'
  | 'rate_limited'
  | 'busy'
  | 'unavailable'
  | 'timeout'
  | 'quota'
  | 'rejected'
  | 'unknown';

export const SERVICE_ERROR_CODES = [
  'Unauthorized',
  'Forbidden',
  'SessionNotFound',
  'SessionClosed',
  'SessionExpired',
  'BrowserUnavailable',
  'DependencyUnavailable',
  'InvalidArgument',
  'UnsupportedOperation',
  'OutputTooLarge',
  'ToolTimeout',
  'NavigationFailed',
  'ElementNotFound',
  'ActionFailed',
  'Busy',
  'QuotaExceeded',
  'RateLimited',
  'InternalError',
] as const;

export type ServiceErrorCode = (typeof SERVICE_ERROR_CODES)[number];

const KIND_BY_CODE: Record<ServiceErrorCode, McpFailureKind> = {
  Unauthorized: 'unauthorized',
  Forbidden: 'forbidden',
  SessionNotFound: 'session_gone',
  SessionClosed: 'session_gone',
  SessionExpired: 'session_gone',
  BrowserUnavailable: 'unavailable',
  DependencyUnavailable: 'unavailable',
  InvalidArgument: 'rejected',
  UnsupportedOperation: 'rejected',
  OutputTooLarge: 'rejected',
  ToolTimeout: 'timeout',
  NavigationFailed: 'rejected',
  ElementNotFound: 'rejected',
  ActionFailed: 'rejected',
  Busy: 'busy',
  QuotaExceeded: 'quota',
  RateLimited: 'rate_limited',
  InternalError: 'unavailable',
};

export interface McpCallErrorDetail {
  kind: McpFailureKind;
  tool: string;
  /** Stable service code (`ElementNotFound`, ...) when the service sent one. */
  code?: string;
  /** HTTP status for transport-level failures. */
  status?: number;
  /** The service's own `retryable` signal. */
  retryable?: boolean;
  correlationId?: string;
  /** `no`: known to have failed before the operation ran, so repeating it is safe. `maybe`: it may have had an effect. */
  executed: 'no' | 'maybe';
}

/** A failed tool call. `message` is customer-safe and short; it never carries request arguments. */
export class McpCallError extends Error {
  readonly detail: McpCallErrorDetail;

  constructor(message: string, detail: McpCallErrorDetail) {
    super(clip(message));
    this.name = 'McpCallError';
    this.detail = detail;
  }

  get kind(): McpFailureKind {
    return this.detail.kind;
  }

  get code(): string | undefined {
    return this.detail.code;
  }
}

function pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

function pickBoolean(record: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  return undefined;
}

function tryJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function resultText(result: ToolResult): string {
  return result.content
    .map((part) => (part.type === 'text' && typeof part['text'] === 'string' ? part['text'] : ''))
    .filter(Boolean)
    .join('\n');
}

interface ErrorFields {
  code?: string;
  message?: string;
  retryable?: boolean;
  correlationId?: string;
}

function fieldsFrom(record: Record<string, unknown>): ErrorFields {
  const nested = isRecord(record['error']) ? record['error'] : undefined;
  const sources = nested ? [nested, record] : [record];
  const fields: ErrorFields = {};
  for (const source of sources) {
    fields.code ??= pickString(source, ['errorCode', 'code', 'error', 'type']);
    fields.message ??= pickString(source, ['message', 'errorMessage', 'detail', 'description']);
    fields.retryable ??= pickBoolean(source, ['retryable', 'isRetryable']);
    fields.correlationId ??= pickString(source, ['correlationId', 'correlation', 'traceId', 'requestId']);
  }
  return fields;
}

function knownCode(value: string | undefined): ServiceErrorCode | undefined {
  if (!value) return undefined;
  return SERVICE_ERROR_CODES.find((code) => code.toLowerCase() === value.toLowerCase());
}

/** Builds the error for a tool result with `isError: true`. */
export function parseToolError(tool: string, result: ToolResult): McpCallError {
  const text = resultText(result);
  let fields: ErrorFields = {};
  if (result.structuredContent) fields = fieldsFrom(result.structuredContent);
  if (!fields.code) {
    const parsed = tryJson(text);
    if (isRecord(parsed)) fields = { ...fieldsFrom(parsed), ...fields };
  }
  let code = knownCode(fields.code);
  if (!code) {
    const named = SERVICE_ERROR_CODES.find((candidate) => new RegExp(`\\b${candidate}\\b`).test(text));
    code = named;
  }
  const kind: McpFailureKind = code ? KIND_BY_CODE[code] : 'rejected';
  const message = fields.message ?? (text.trim() !== '' ? text : `${tool} failed`);
  const executed: 'no' | 'maybe' = kind === 'rate_limited' || kind === 'busy' ? 'no' : 'maybe';
  const detail: McpCallErrorDetail = { kind, tool, executed };
  if (code) detail.code = code;
  if (fields.retryable !== undefined) detail.retryable = fields.retryable;
  if (fields.correlationId) detail.correlationId = fields.correlationId;
  return new McpCallError(message, detail);
}

/** Error for an HTTP status returned by the MCP endpoint. */
export function httpError(tool: string, status: number, body?: string): McpCallError {
  const base = { tool, status };
  if (status === 401) return new McpCallError('The browser service rejected the credentials (401).', { ...base, kind: 'unauthorized', code: 'Unauthorized', executed: 'no' });
  if (status === 403) return new McpCallError('The browser service denied access (403).', { ...base, kind: 'forbidden', code: 'Forbidden', executed: 'no' });
  if (status === 404) return new McpCallError('The MCP session is gone (404).', { ...base, kind: 'transport_session_lost', executed: 'no' });
  if (status === 429) return new McpCallError('The browser service is rate limiting requests (429).', { ...base, kind: 'rate_limited', code: 'RateLimited', executed: 'no' });
  if (status === 503) return new McpCallError('The browser service is temporarily unavailable (503).', { ...base, kind: 'unavailable', executed: 'no' });
  if (status >= 500) return new McpCallError(`The browser service failed (${status}).`, { ...base, kind: 'unavailable', executed: 'maybe' });
  return new McpCallError(`The browser service rejected the request (${status}${body ? `: ${clip(body, 120)}` : ''}).`, { ...base, kind: 'rejected', executed: 'no' });
}

/**
 * Whether repeating the call is worthwhile. Calls known to have been rejected before they ran (rate limiting, busy, 503, never
 * connected) are always safe to repeat. After an ambiguous failure only `idempotent` calls (observations) are repeated: even
 * when the service flags an error `retryable`, a click or a form submission may already have happened.
 */
export function isRetryable(error: McpCallError, idempotent: boolean): boolean {
  const { kind, executed, retryable } = error.detail;
  switch (kind) {
    case 'rate_limited':
    case 'busy':
      return true;
    case 'unavailable':
      if (retryable === false) return false;
      return executed === 'no' || idempotent;
    default:
      return false;
  }
}

const HINTS: Partial<Record<string, string>> = {
  ElementNotFound: 'Element not found. Take a new snapshot and use a ref from it.',
  ToolTimeout: 'The action timed out and may still have had an effect. Take a snapshot to check the page before retrying.',
  OutputTooLarge: 'The result was too large to return.',
  RateLimited: 'The browser service is rate limiting requests. Try again shortly.',
  QuotaExceeded: 'The workspace reached its browser session quota. Close unused screens.',
  Unauthorized: 'The browser service rejected the credentials.',
  Forbidden: 'The browser service denied access to this session.',
};

/** Text for `SemanticResult.error` and thrown errors: short and free of arguments. */
export function describeFailure(error: McpCallError): string {
  if (error.kind === 'session_gone') return 'The browser session expired or was closed. Open a new screen to continue.';
  const hint = error.code ? HINTS[error.code] : undefined;
  if (hint) return hint;
  if (error.kind === 'timeout') return HINTS['ToolTimeout'] ?? error.message;
  return error.message;
}

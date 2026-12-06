import { newId, type AuditEvent, type Id } from '@botdesk/shared';
import type { DocStore } from '../store/doc-store';
import type { AuditService } from './types';
import { createMonotonicClock } from '../util/docs';

export const AUDIT_COLLECTION = 'audit';
const RETENTION_SECONDS = 180 * 24 * 3600;
const MAX_STRING = 300;
const MAX_ITEMS = 20;
const MAX_DEPTH = 3;
const MAX_JSON_CHARS = 4000;

/** Keys that can carry a secret. Their values never reach the audit log, whatever they hold. */
const SENSITIVE_KEY = /pass(word|phrase)?|secret|token|totp|otp|credential|api[-_]?key|authorization|cookie|bearer|private[-_]?key|\bpin\b/i;

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) return '[omitted]';
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => sanitizeValue(item, depth + 1));
  if (typeof value === 'object') return sanitizeAuditDetail(value as Record<string, unknown>, depth + 1);
  return String(value);
}

/**
 * Audit detail is metadata only: values under secret-looking keys are replaced, strings are bounded, nesting is
 * shallow and the whole record has a size cap. (Callers also avoid passing secrets; this is the safety net.)
 */
export function sanitizeAuditDetail(detail: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail).slice(0, 40)) {
    if (SENSITIVE_KEY.test(key) && typeof value !== 'boolean') out[key] = '[REDACTED]';
    else out[key] = sanitizeValue(value, depth);
  }
  if (depth === 0 && JSON.stringify(out).length > MAX_JSON_CHARS) return { truncated: true, keys: Object.keys(out) };
  return out;
}

export class AuditServiceImpl implements AuditService {
  readonly #clock = createMonotonicClock();

  constructor(private readonly store: DocStore) {}

  async record(userId: Id, kind: string, detail: Record<string, unknown>, botId?: Id): Promise<void> {
    const event: AuditEvent = {
      id: newId('aud'),
      userId,
      ...(botId ? { botId } : {}),
      ts: this.#clock(),
      kind,
      detail: sanitizeAuditDetail(detail),
    };
    await this.store.put(AUDIT_COLLECTION, event, { ttlSeconds: RETENTION_SECONDS });
  }

  /** Newest first. */
  async list(userId: Id, options: { limit: number; botId?: Id }): Promise<AuditEvent[]> {
    return this.store.list<AuditEvent>(AUDIT_COLLECTION, {
      userId,
      ...(options.botId ? { where: { botId: options.botId } } : {}),
      orderBy: { field: 'ts', dir: 'desc' },
      limit: options.limit,
    });
  }
}

/** For callers that must never fail because of the audit trail. */
export async function safeAudit(
  audit: AuditService | undefined,
  userId: Id,
  kind: string,
  detail: Record<string, unknown>,
  botId?: Id,
): Promise<void> {
  try {
    await audit?.record(userId, kind, detail, botId);
  } catch {
    // The audit trail is best effort; the action it describes already happened.
  }
}

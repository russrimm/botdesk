import { z } from 'zod';
import type { BackendKind, NetworkPolicy } from '@botdesk/shared';

export const BACKEND_KINDS = [
  'local-chromium',
  'local-linux-desktop',
  'aca-sandbox',
  'aca-session',
  'foundry-browser',
  'w365-agents',
  'mock',
] as const satisfies readonly BackendKind[];

export const BackendSchema = z.enum(BACKEND_KINDS);

export const NetworkPolicySchema: z.ZodType<NetworkPolicy> = z.object({
  mode: z.enum(['allow-all', 'allow-except', 'allowlist-only']),
  hosts: z.array(z.string().trim().min(1).max(253)).max(500),
  blockPrivateRanges: z.boolean(),
});

/** An id path parameter or body field: opaque, bounded. */
export const IdSchema = z.string().min(1).max(100);

/** `?limit=` style query values arrive as strings. */
export const QueryLimitSchema = z.string().regex(/^\d{1,4}$/);

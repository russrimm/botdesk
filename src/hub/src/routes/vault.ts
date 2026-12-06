import { z } from 'zod';
import { LIMITS, type VaultItemInput, type VaultItemPatch } from '@botdesk/shared';
import { core } from '../services/registry';
import type { RouteTable } from './define';

const ContactSchema = z.object({
  fullName: z.string().max(200).optional(),
  email: z.string().max(200).optional(),
  phone: z.string().max(200).optional(),
  address1: z.string().max(200).optional(),
  address2: z.string().max(200).optional(),
  city: z.string().max(200).optional(),
  region: z.string().max(200).optional(),
  postalCode: z.string().max(200).optional(),
  country: z.string().max(200).optional(),
});

const VaultInputSchema: z.ZodType<VaultItemInput> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('login'),
    site: z.string().min(1).max(2048),
    username: z.string().max(320),
    password: z.string().min(1).max(4096),
    totpSecret: z.string().max(2048).optional(),
    allowedDomains: z.array(z.string().min(1).max(253)).max(20).optional(),
    nickname: z.string().max(200).optional(),
    hints: z.string().max(600).optional(),
  }),
  z.object({
    type: z.literal('contact'),
    contact: ContactSchema,
    nickname: z.string().max(200).optional(),
    hints: z.string().max(600).optional(),
  }),
  z.object({
    type: z.literal('secret'),
    name: z.string().min(1).max(200),
    description: z.string().max(600).optional(),
    value: z.string().min(1).max(20_000),
    nickname: z.string().max(200).optional(),
  }),
]);

const VaultPatchSchema: z.ZodType<VaultItemPatch> = z.object({
  nickname: z.string().max(200).optional(),
  hints: z.string().max(600).optional(),
  contact: ContactSchema.optional(),
  password: z.string().max(4096).optional(),
  totpSecret: z.string().max(2048).optional(),
  username: z.string().max(320).optional(),
  site: z.string().max(2048).optional(),
  allowedDomains: z.array(z.string().min(1).max(253)).max(20).optional(),
  secretValue: z.string().max(20_000).optional(),
  description: z.string().max(600).optional(),
});

/** The vault is write-only: every response is `VaultItemMeta` (no passwords, TOTP seeds or secret values). */
export function vaultRoutes(): RouteTable {
  return {
    'GET /api/vault': {
      handler: async ({ hub, user }) => ({ items: await core(hub).vault.items(user.id) }),
    },
    'POST /api/vault': {
      body: VaultInputSchema,
      handler: async ({ hub, user, body }) => ({ item: await core(hub).vault.create(user.id, body) }),
    },
    'PATCH /api/vault/:itemId': {
      body: VaultPatchSchema,
      handler: async ({ hub, user, params, body }) => ({ item: await core(hub).vault.update(user.id, params['itemId'] as string, body) }),
    },
    'DELETE /api/vault/:itemId': {
      handler: async ({ hub, user, params }) => {
        await core(hub).vault.remove(user.id, params['itemId'] as string);
        return { ok: true as const };
      },
    },
    'POST /api/vault/import-csv': {
      body: z.object({ csv: z.string().max(8 * 1024 * 1024), source: z.string().max(60).optional() }),
      // The CSV travels as a JSON string (newlines and quotes escaped), so allow twice its size.
      bodyLimit: 2 * LIMITS.vault.csvMaxBytes + 1024 * 1024,
      handler: ({ hub, user, body }) => core(hub).vault.importCsv(user.id, body.csv, body.source),
    },
  };
}

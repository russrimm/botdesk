import { z } from 'zod';
import type { HealthResponse, MailAddress, UserSettings } from '@botdesk/shared';
import { safeAudit } from '../services/audit';
import type { ComputerManager } from '../services/computers/manager';
import { SERVICE_KEYS, type AuditService, type MailService } from '../services/types';
import type { RouteTable } from './define';
import { BackendSchema, NetworkPolicySchema } from './schemas';

const isTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export const SettingsPatchSchema = z
  .object({
    timezone: z.string().refine(isTimeZone, 'Unknown IANA time zone'),
    autoReview: z.boolean(),
    localExecution: z.enum(['ask', 'allow', 'never']),
    notifications: z.boolean(),
    defaultBackend: BackendSchema,
    networkPolicy: NetworkPolicySchema,
    facts: z.record(z.string().max(100), z.string().max(500)),
  })
  .partial();

export const VERSION = '0.1.0';

/** Health, identity, settings. Feature routes live in sibling modules and are registered in `routes/index.ts`. */
export function coreRoutes(): RouteTable {
  return {
    'GET /api/health': {
      public: true,
      handler: ({ hub }): HealthResponse => ({
        status: 'ok',
        version: VERSION,
        devMode: hub.config.authMode === 'dev',
        backend: hub.config.backend,
        model: {
          configured: hub.config.modelMode === 'foundry' && Boolean(hub.config.foundryEndpoint),
          ...(hub.config.modelMode === 'foundry' ? { deployment: hub.config.foundryDeployment } : {}),
          mode: hub.config.modelMode,
        },
      }),
    },
    'GET /api/me': {
      handler: async ({ hub, user }) => {
        // The mail address belongs to hub-features (H2); it is shown once that service is registered.
        const mail = hub.services.get(SERVICE_KEYS.mail) as MailService | undefined;
        const address: MailAddress | null = await mail?.getAddress(user.id).then(
          (found) => found,
          () => null,
        ) ?? null;
        return { user, settings: await hub.users.getSettings(user.id), mail: address };
      },
    },
    'PATCH /api/settings': {
      body: SettingsPatchSchema as never,
      handler: async ({ hub, user, body }) => {
        const patch = body as Partial<UserSettings>;
        const before = await hub.users.getSettings(user.id);
        // Settings that change the live computer take effect right away (the services are absent in bare test hubs).
        const computers = hub.services.get(SERVICE_KEYS.computers) as ComputerManager | undefined;
        // A backend this hub cannot run is refused before anything is saved, so the user is never left on it.
        if (patch.defaultBackend && patch.defaultBackend !== before.defaultBackend) computers?.assertBackendUsable(patch.defaultBackend);
        await hub.users.updateSettings(user.id, patch);
        if (computers) {
          const settings = await hub.users.getSettings(user.id);
          if (patch.networkPolicy) await computers.applyNetworkPolicy(user.id, settings.networkPolicy);
          if (patch.defaultBackend && patch.defaultBackend !== before.defaultBackend) {
            await computers.setBackend(user.id, patch.defaultBackend);
          }
        }
        void safeAudit(hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined, user.id, 'settings.updated', {
          fields: Object.keys(patch),
        });
        return { settings: await hub.users.getSettings(user.id) };
      },
    },
  };
}

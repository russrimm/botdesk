import { z } from 'zod';
import { core } from '../services/registry';
import type { RouteTable } from './define';
import { BackendSchema, NetworkPolicySchema } from './schemas';

/** The user's computer: lifecycle, network policy, backend. */
export function computerRoutes(): RouteTable {
  return {
    'GET /api/computer': {
      handler: ({ hub, user }) => core(hub).computers.snapshot(user.id),
    },
    'GET /api/computer/backends': {
      handler: ({ hub }) => core(hub).computers.backends(),
    },
    'POST /api/computer/start': {
      handler: ({ hub, user }) => core(hub).computers.startComputer(user.id),
    },
    'POST /api/computer/stop': {
      body: z.object({ suspend: z.boolean().optional() }),
      handler: ({ hub, user, body }) => core(hub).computers.stopComputer(user.id, body),
    },
    'POST /api/computer/recover': {
      handler: ({ hub, user }) => core(hub).computers.recover(user.id),
    },
    'POST /api/computer/reset': {
      handler: ({ hub, user }) => core(hub).computers.reset(user.id),
    },
    'PUT /api/computer/network-policy': {
      body: NetworkPolicySchema,
      handler: async ({ hub, user, body }) => ({ networkPolicy: await core(hub).computers.setNetworkPolicy(user.id, body) }),
    },
    'PUT /api/computer/backend': {
      body: z.object({ backend: BackendSchema }),
      handler: ({ hub, user, body }) => core(hub).computers.setBackend(user.id, body.backend),
    },
  };
}

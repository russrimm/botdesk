import type { FastifyRequest } from 'fastify';
import type { HubContext } from '../../context';

/** The hub's public origin as the caller reaches it: `PUBLIC_BASE_URL`, else the (forwarded) request host. */
export function publicBaseUrl(hub: HubContext, req: FastifyRequest): string {
  return (hub.config.publicBaseUrl ?? `${req.protocol}://${req.host}`).replace(/\/+$/, '');
}

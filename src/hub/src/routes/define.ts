import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, type ZodType } from 'zod';
import {
  BotdeskError,
  parseEndpoint,
  type Endpoint,
  type QueryOf,
  type ReqOf,
  type ResOf,
  type User,
} from '@botdesk/shared';
import type { HubContext } from '../context';

/** A plugin registers untyped routes: WebSockets, webhooks, file downloads, OAuth callbacks. */
export type HubPlugin = (app: FastifyInstance, hub: HubContext) => Promise<void> | void;

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook for authenticated requests. */
    user?: User;
  }
}

export interface RouteContext<K extends Endpoint> {
  hub: HubContext;
  user: User;
  params: Record<string, string>;
  query: QueryOf<K>;
  body: ReqOf<K>;
  req: FastifyRequest;
  reply: FastifyReply;
}

export interface RouteDef<K extends Endpoint> {
  handler: (ctx: RouteContext<K>) => Promise<ResOf<K>> | ResOf<K>;
  /** Runtime validation of the JSON body. Provide one for every endpoint that declares `req`. */
  body?: ZodType<ReqOf<K>>;
  /** No signed-in user required. */
  public?: boolean;
  /** Success status code (default 200). */
  status?: number;
  /** Largest accepted request body in bytes (the server default is 1 MiB). Raise it only for routes that take files. */
  bodyLimit?: number;
}

/** A typed table: keys are `ApiEndpoints` keys, so request/response types are enforced per route. */
export type RouteTable = { [K in Endpoint]?: RouteDef<K> };

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export function registerRoutes(app: FastifyInstance, hub: HubContext, table: RouteTable): void {
  for (const [key, def] of Object.entries(table) as [Endpoint, RouteDef<Endpoint>][]) {
    const { method, path } = parseEndpoint(key);
    app.route({
      method: method as HttpMethod,
      url: path,
      ...(def.bodyLimit !== undefined ? { bodyLimit: def.bodyLimit } : {}),
      handler: async (req, reply) => {
        if (!def.public && !req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
        const body = def.body ? def.body.parse(req.body ?? {}) : (req.body as unknown as ReqOf<Endpoint>);
        const result = await def.handler({
          hub,
          user: req.user as User,
          params: (req.params ?? {}) as Record<string, string>,
          query: (req.query ?? {}) as unknown as QueryOf<Endpoint>,
          body,
          req,
          reply,
        });
        if (reply.sent) return reply;
        return reply.code(def.status ?? 200).send(result);
      },
    });
  }
}

/** Uniform `{ error: { code, message } }` responses. */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof BotdeskError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: 'Invalid request',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status).send({ error: { code: 'bad_request', message: (err as Error).message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal', message: 'Internal error' } });
  });
}

import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { BotdeskError, LIMITS, type SkillImportRequest, type SkillListRequest, type SkillPin } from '@botdesk/shared';
import type { HubContext } from '../context';
import type { RouteTable } from '../routes/define';
import { getService } from '../services/types';
import { SKILL_IMPORT_SERVICE_KEY, type SkillImportServiceImpl } from './service';

const text = (max: number) => z.string().max(max);

const ListSchema: z.ZodType<SkillListRequest> = z.object({
  sourceId: text(60).optional(),
  repository: text(140).optional(),
  ref: text(120).optional(),
  folder: text(300).optional(),
  refresh: z.boolean().optional(),
});

const PinShape = { repository: text(140), commit: text(40) };
const folder = text(500);

const DescribeSchema: z.ZodType<SkillPin & { folders: string[] }> = z.object({
  ...PinShape,
  folders: z.array(folder).max(LIMITS.skillImport.maxPerDescribe),
});

const PreviewSchema: z.ZodType<SkillPin & { folder: string }> = z.object({ ...PinShape, folder });

const ImportSchema: z.ZodType<SkillImportRequest> = z.object({
  ...PinShape,
  folders: z.array(folder).min(1).max(LIMITS.skillImport.maxPerImport),
  onNameTaken: z.enum(['skip', 'number']),
  again: z.boolean().optional(),
  publish: z.boolean().optional(),
});

/**
 * Runs work that stops when the browser goes away before the answer is sent (the dialog was closed, or a newer request replaced
 * this one), so GitHub reads for it stop too. The abort that follows is not a server error: nobody is left to read the answer.
 */
async function whileConnected<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const hangUp = (): void => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once('close', hangUp);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') {
      throw new BotdeskError('bad_request', 'The request was cancelled.', 499);
    }
    throw error;
  } finally {
    reply.raw.off('close', hangUp);
  }
}

export function skillImportRoutes(): RouteTable {
  const svc = (hub: HubContext): SkillImportServiceImpl => getService<SkillImportServiceImpl>(hub, SKILL_IMPORT_SERVICE_KEY);
  return {
    'GET /api/skills/import/sources': { handler: ({ hub }) => ({ sources: svc(hub).sources() }) },
    'POST /api/skills/import/list': { body: ListSchema, handler: ({ hub, user, body }) => svc(hub).list(user.id, body) },
    'POST /api/skills/import/describe': {
      body: DescribeSchema,
      handler: async ({ hub, user, body, reply }) => ({
        skills: await whileConnected(reply, (signal) => svc(hub).describe(user.id, { repository: body.repository, commit: body.commit }, body.folders, signal)),
      }),
    },
    'POST /api/skills/import/preview': {
      body: PreviewSchema,
      handler: async ({ hub, body, reply }) => ({
        preview: await whileConnected(reply, (signal) => svc(hub).preview({ repository: body.repository, commit: body.commit }, body.folder, signal)),
      }),
    },
    'POST /api/skills/import': { body: ImportSchema, handler: ({ hub, user, body, reply }) => whileConnected(reply, (signal) => svc(hub).import(user.id, body, signal)) },
  };
}

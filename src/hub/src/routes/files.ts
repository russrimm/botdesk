import { BotdeskError } from '@botdesk/shared';
import { isInlineMime } from '../services/artifacts';
import { core } from '../services/registry';
import type { HubPlugin } from './define';

const MEDIA_MIME = /^(audio|video)\/[a-z0-9][a-z0-9.+-]*$/;

/** Header-safe file name: ASCII fallback plus the RFC 5987 form for the real name. */
export function contentDisposition(kind: 'inline' | 'attachment', name: string | undefined): string {
  if (!name) return kind;
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/**
 * `GET /files/:id`: attachment and thumbnail downloads. Authenticated like the API (same-origin cookie) and per-user: a file
 * of another user is a 404. Only raster images and audio/video play inline; everything else downloads, with `nosniff`
 * and a sandboxing CSP, so an uploaded HTML or SVG file can never run script on this origin.
 */
export const filesPlugin: HubPlugin = (app, hub) => {
  app.get('/files/:id', async (req, reply) => {
    if (!req.user) throw new BotdeskError('unauthorized', 'Sign in required', 401);
    const id = (req.params as { id: string }).id;
    const file = await core(hub).artifacts.read(req.user.id, id);
    if (!file) throw new BotdeskError('not_found', 'File not found', 404);
    const inline = isInlineMime(file.mime) || MEDIA_MIME.test(file.mime);
    return reply
      .header('content-type', file.mime)
      .header('content-length', file.bytes.byteLength)
      .header('content-disposition', contentDisposition(inline ? 'inline' : 'attachment', file.name))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cross-origin-resource-policy', 'same-origin')
      .header('cache-control', 'private, max-age=3600')
      .send(Buffer.from(file.bytes));
  });
};

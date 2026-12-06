import type { RawData, WebSocket } from 'ws';
import { z } from 'zod';
import type { Frame, HumanInputEvent, ScreenSocketServerMessage } from '@botdesk/shared';
import type { HubContext } from '../context';
import { core } from '../services/registry';
import type { ViewerHandle } from '../services/computers/manager';
import type { FastifyRequest } from 'fastify';
import type { HubPlugin } from './define';

const MAX_MESSAGE_BYTES = 64 * 1024;
/** Do not queue more than this many bytes of frames for a slow viewer: drop frames instead. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_PENDING_INPUTS = 500;
const MAX_INPUTS_PER_SECOND = 400;
const HEARTBEAT_MS = 30_000;

const QuerySchema = z.object({
  mode: z.enum(['watch', 'control']).optional(),
  fps: z.coerce.number().finite().optional(),
  quality: z.coerce.number().finite().optional(),
});

const MouseSchema = z.object({
  type: z.literal('mouse'),
  action: z.enum(['move', 'down', 'up', 'click', 'dblclick', 'contextmenu', 'wheel']),
  x: z.number().finite(),
  y: z.number().finite(),
  button: z.enum(['left', 'right', 'middle', 'back', 'forward']).optional(),
  deltaX: z.number().finite().optional(),
  deltaY: z.number().finite().optional(),
});
const KeySchema = z.object({
  type: z.literal('key'),
  action: z.enum(['down', 'up', 'press']),
  key: z.string().min(1).max(40),
  code: z.string().max(40).optional(),
  modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional(),
});
const TextSchema = z.object({ type: z.literal('text'), text: z.string().min(1).max(5000) });

const ClientMessageSchema = z.union([
  z.object({
    type: z.literal('hello'),
    mode: z.enum(['watch', 'control']),
    fps: z.number().finite().optional(),
    quality: z.number().finite().optional(),
  }),
  z.object({ type: z.literal('input'), event: z.discriminatedUnion('type', [MouseSchema, KeySchema, TextSchema]) }),
]);

/**
 * `/ws/screens/:screenId?mode=watch|control&fps=&quality=`: live view and take-over for one screen.
 *
 *  - server -> client: JSON `meta` (on connect), `control` (the controller changed), `ended`, `error`; binary JPEG frames.
 *  - client -> server: JSON `hello` (mode / fps / quality) and `input` (a `HumanInputEvent`).
 *  - The screen must belong to the signed-in user's computer. Input is applied ONLY when the viewer is in control mode AND
 *    the human holds control of the screen (the hub's own state; the adapter checks again); everything else is dropped.
 *  - Every viewer of a screen shares one frame subscription; frames are throttled per viewer (default 5 fps, max 15).
 */
export const screenSocketPlugin: HubPlugin = (app, hub) => {
  app.get('/ws/screens/:screenId', { websocket: true }, (socket, req) => {
    serve(hub, socket, req);
  });
};

function serve(hub: HubContext, socket: WebSocket, req: FastifyRequest): void {
  const user = req.user;
  if (!user) {
    socket.close(4401, 'unauthorized');
    return;
  }
  const screenId = (req.params as { screenId: string }).screenId;
  const query = QuerySchema.safeParse(req.query);
  let mode: 'watch' | 'control' = (query.success && query.data.mode) || 'watch';
  const s = core(hub);

  const send = (message: ScreenSocketServerMessage): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  // Messages that arrive while the viewer is still being attached (the client says hello right away) are kept.
  let viewer: ViewerHandle | undefined;
  let closed = false;
  const early: RawData[] = [];
  let pendingInputs = 0;
  let inputChain: Promise<unknown> = Promise.resolve();
  let windowStart = Date.now();
  let windowCount = 0;

  const onMessage = (raw: RawData): void => {
    if (!viewer) return;
    const size = Array.isArray(raw) ? raw.reduce((n, b) => n + b.length, 0) : raw instanceof ArrayBuffer ? raw.byteLength : raw.length;
    if (size > MAX_MESSAGE_BYTES) return;
    let json: unknown;
    try {
      json = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === 'hello') {
      mode = message.mode;
      viewer.update({
        ...(message.fps !== undefined ? { fps: message.fps } : {}),
        ...(message.quality !== undefined ? { quality: message.quality } : {}),
      });
      return;
    }
    // Input: only while this viewer is in control mode and the human holds the screen.
    if (mode !== 'control') return;
    if (s.computers.controllerOf(user.id, screenId) !== 'human') return;
    const now = Date.now();
    if (now - windowStart >= 1000) {
      windowStart = now;
      windowCount = 0;
    }
    if (++windowCount > MAX_INPUTS_PER_SECOND || pendingInputs >= MAX_PENDING_INPUTS) return;
    pendingInputs += 1;
    const event = message.event as HumanInputEvent;
    inputChain = inputChain
      .then(() => s.computers.humanInput(user.id, screenId, event))
      .catch(() => undefined)
      .finally(() => {
        pendingInputs -= 1;
      });
  };

  socket.on('message', (raw: RawData) => {
    if (viewer) onMessage(raw);
    else if (!closed && early.length < 20) early.push(raw);
  });

  const heartbeat = setInterval(() => {
    if (socket.readyState === socket.OPEN) socket.ping();
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    viewer?.detach();
    viewer = undefined;
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);

  void (async () => {
    try {
      // The client expects `meta` before the first frame, so frames that race ahead of it are held back (newest only).
      let ready = false;
      let latest: Frame | undefined;
      const sendFrame = (frame: Frame): void => {
        if (socket.readyState === socket.OPEN && socket.bufferedAmount < MAX_BUFFERED_BYTES) {
          socket.send(frame.data, { binary: true });
        }
      };
      const attached = await s.computers.attachViewer(
        user.id,
        screenId,
        { ...(query.success && query.data.fps !== undefined ? { fps: query.data.fps } : {}), ...(query.success && query.data.quality !== undefined ? { quality: query.data.quality } : {}) },
        {
          onFrame: (frame) => {
            if (ready) sendFrame(frame);
            else latest = frame;
          },
          onControl: (controller) => send({ type: 'control', controller }),
          onEnded: () => {
            send({ type: 'ended' });
            socket.close(1000, 'ended');
          },
        },
      );
      if (!attached) {
        send({ type: 'error', message: 'Screen not found' });
        socket.close(4404, 'not found');
        return;
      }
      if (closed) {
        attached.detach();
        return;
      }
      viewer = attached;
      send({
        type: 'meta',
        screenId,
        width: attached.screen.width,
        height: attached.screen.height,
        controller: attached.screen.controller,
        label: attached.screen.label,
      });
      ready = true;
      if (latest) sendFrame(latest);
      for (const raw of early.splice(0)) onMessage(raw);
    } catch (error) {
      hub.log.warn({ err: error instanceof Error ? error.message : String(error) }, 'screen socket failed');
      send({ type: 'error', message: 'The live view is unavailable.' });
      socket.close(1011, 'error');
    }
  })();
}

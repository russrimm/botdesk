export interface VoiceFragment {
  id: string; speaker: 'user' | 'assistant'; delta: string; start_ms: number; end_ms: number;
}
export interface SavedVoiceSession {
  id: string; createdAt: string; status: string; confirmed: boolean; seconds?: number; persona?: string; fragments: VoiceFragment[];
}
export interface LivePersonaOption { id: string; name: string; tagline: string }
export interface LiveCapabilities { enabled: boolean; model: string; voice: string; preview: boolean; maxDurationMs: number; personas: LivePersonaOption[] }
export type LiveChatEvent =
  | { type: 'answer'; id: string; sdp: string }
  | { type: 'state'; status: 'connecting' | 'active' | 'closing' | 'closed'; deadline: number }
  | { type: 'fragment'; fragment: VoiceFragment }
  | { type: 'closed'; confirmed: boolean; seconds?: number }
  | { type: 'error'; code: string; message: string };
export interface VoiceControl { send(event: object): void; close(): void }

function record(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === 'object'; }
function number(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v) && v >= 0; }
function fragment(v: unknown): v is VoiceFragment {
  return record(v) && typeof v['id'] === 'string' && (v['speaker'] === 'user' || v['speaker'] === 'assistant')
    && typeof v['delta'] === 'string' && v['delta'].length <= 16_384 && number(v['start_ms']) && number(v['end_ms']) && v['end_ms'] >= v['start_ms'];
}
export function parseLiveEvent(text: string): LiveChatEvent {
  if (text.length > 100_000) throw new Error('Native voice event is too large.');
  const v: unknown = JSON.parse(text);
  if (record(v)) {
    if (v['type'] === 'answer' && typeof v['id'] === 'string' && typeof v['sdp'] === 'string' && v['sdp'].length <= 65_536) return { type: 'answer', id: v['id'], sdp: v['sdp'] };
    if (v['type'] === 'fragment' && fragment(v['fragment'])) return { type: 'fragment', fragment: v['fragment'] };
    if (v['type'] === 'state' && ['connecting', 'active', 'closing', 'closed'].includes(String(v['status'])) && number(v['deadline'])) {
      return { type: 'state', status: v['status'] as 'connecting' | 'active' | 'closing' | 'closed', deadline: v['deadline'] };
    }
    if (v['type'] === 'closed' && typeof v['confirmed'] === 'boolean' && (v['seconds'] === undefined || number(v['seconds']))) return { type: 'closed', confirmed: v['confirmed'], ...(number(v['seconds']) ? { seconds: v['seconds'] } : {}) };
    if (v['type'] === 'error' && typeof v['code'] === 'string' && typeof v['message'] === 'string') return { type: 'error', code: v['code'], message: v['message'].slice(0, 500) };
  }
  throw new Error('Native voice returned an invalid event.');
}
async function read(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { credentials: 'same-origin', redirect: 'manual', signal });
  if (response.redirected || response.type === 'opaqueredirect' || response.status === 401) throw new Error('Sign in again to use native voice.');
  if (!response.ok) throw new Error(`Native voice request failed (${response.status}).`);
  return response.json();
}
function persona(v: unknown): v is LivePersonaOption {
  return record(v) && typeof v['id'] === 'string' && /^[a-z-]{1,40}$/.test(v['id'])
    && typeof v['name'] === 'string' && v['name'].length > 0 && v['name'].length <= 60
    && typeof v['tagline'] === 'string' && v['tagline'].length <= 120;
}
export async function loadLiveCapabilities(signal: AbortSignal): Promise<LiveCapabilities> {
  const v = await read('/api/chat/live/capabilities', signal);
  if (!record(v) || typeof v['enabled'] !== 'boolean' || typeof v['model'] !== 'string' || typeof v['voice'] !== 'string'
    || typeof v['preview'] !== 'boolean' || !number(v['maxDurationMs']) || v['maxDurationMs'] > 300_000
    || !Array.isArray(v['personas']) || v['personas'].length > 12 || !v['personas'].every(persona)) throw new Error('Native voice returned invalid capabilities.');
  return { enabled: v['enabled'], model: v['model'], voice: v['voice'], preview: v['preview'], maxDurationMs: v['maxDurationMs'], personas: v['personas'] };
}
export async function loadVoiceSessions(botId: string, signal: AbortSignal): Promise<SavedVoiceSession[]> {
  const v = await read(`/api/bots/${encodeURIComponent(botId)}/voice-sessions`, signal);
  if (!Array.isArray(v) || v.length > 10) throw new Error('Native voice history is invalid.');
  return v.map((s: unknown) => {
    if (!record(s) || typeof s['id'] !== 'string' || typeof s['createdAt'] !== 'string' || typeof s['status'] !== 'string'
      || typeof s['confirmed'] !== 'boolean' || !Array.isArray(s['fragments']) || s['fragments'].length > 500 || !s['fragments'].every(fragment)) throw new Error('Native voice history is invalid.');
    return { id: s['id'], createdAt: s['createdAt'], status: s['status'], confirmed: s['confirmed'], fragments: s['fragments'], ...(number(s['seconds']) ? { seconds: s['seconds'] } : {}), ...(typeof s['persona'] === 'string' ? { persona: s['persona'] } : {}) };
  });
}
export function openVoiceControl(botId: string, handlers: { open(): void; event(event: LiveChatEvent): void; error(message: string): void; closed(): void }): VoiceControl {
  const url = new URL(`/ws/bots/${encodeURIComponent(botId)}/voice`, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.onopen = handlers.open;
  socket.onmessage = (event: MessageEvent<unknown>) => {
    try { if (typeof event.data !== 'string') throw new Error('Invalid native voice event.'); handlers.event(parseLiveEvent(event.data)); }
    catch { handlers.error('Native voice returned an invalid event.'); }
  };
  socket.onerror = () => handlers.error('Native voice control could not connect.');
  socket.onclose = handlers.closed;
  return {
    send: (event) => { if (socket.readyState !== WebSocket.OPEN) throw new Error('Native voice control is not connected.'); socket.send(JSON.stringify(event)); },
    close: () => { socket.onopen = null; socket.onmessage = null; socket.onerror = null; socket.onclose = null; socket.close(); },
  };
}

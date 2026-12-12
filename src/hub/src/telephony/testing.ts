/**
 * Test doubles for the phone-call bridge. `FakeCarrier` plays Twilio (the REST API, signed status and answering-machine
 * webhooks, the Media Stream) and `FakeRealtimeServer` plays a speech-to-speech model behind the Realtime WebSocket
 * protocol. Both run on loopback. The hub's tests and the dev-mode demo (`demo.ts`) use them, so nothing here needs a
 * network, an account or a phone.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import type { RealtimeUsage } from './realtime-client';

type Json = Record<string, unknown>;

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const record = (value: unknown): Json | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
const firstOf = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
}

/** Lets a test wait for "something changed" until a condition holds, with a clear time-out message. */
class Waiters {
  readonly #listeners = new Set<() => void>();

  notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  until(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.#listeners.delete(poll);
      };
      const poll = (): void => {
        try {
          if (!check()) return;
          finish();
          resolve();
        } catch (error) {
          finish();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      this.#listeners.add(poll);
      poll();
    });
  }
}

// -- Twilio's signatures and forms ------------------------------------------------------------------------------------

type Form = Record<string, string | string[]>;

/** The algorithm of https://www.twilio.com/docs/usage/security#validating-requests, written out again here on purpose. */
function sign(authToken: string, url: string, params: Form): string {
  const data = Object.keys(params)
    .sort()
    .reduce((text, name) => {
      const value = params[name];
      const values = Array.isArray(value) ? [...new Set(value)].sort() : [value ?? ''];
      return text + values.map((item) => name + item).join('');
    }, url);
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

/** Twilio signs HTTPS voice callbacks without the port (HTTP ones with it). */
const dropHttpsPort = (url: string): string => url.replace(/^(https:\/\/[^/:@]+):\d+/i, '$1');

function parseForm(body: string): Form {
  const out: Form = {};
  for (const [name, value] of new URLSearchParams(body)) {
    const existing = out[name];
    out[name] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const twilioError = (status: number, code: number, message: string): Json => ({
  code,
  message,
  more_info: `https://www.twilio.com/docs/errors/${code}`,
  status,
});

async function postForm(url: string, params: Form, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) for (const item of Array.isArray(value) ? value : [value]) body.append(name, item);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'TwilioProxy/1.1', ...headers },
    body: body.toString(),
  });
  return { status: response.status, body: await response.text() };
}

const xmlEntities: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const xmlUnescape = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi, (_whole, entity: string) => {
    if (entity.startsWith('#')) return String.fromCodePoint(entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10));
    return xmlEntities[entity.toLowerCase()] ?? '';
  });

function attributesOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[match[1] ?? ''] = xmlUnescape(match[2] ?? match[3] ?? '');
  return out;
}

/** What the call's inline TwiML asks Twilio to do: the stream URL and its `<Parameter>`s. */
function readTwiml(twiml: string): { streamUrl: string | undefined; parameters: Record<string, string> } {
  const stream = /<Stream\b[^>]*>/i.exec(twiml);
  const parameters: Record<string, string> = {};
  for (const tag of twiml.matchAll(/<Parameter\b[^>]*>/gi)) {
    const { name, value } = attributesOf(tag[0]);
    if (name !== undefined && value !== undefined) parameters[name] = value;
  }
  return { streamUrl: stream ? attributesOf(stream[0])['url'] : undefined, parameters };
}

const rfc2822 = (date: Date): string => date.toUTCString().replace('GMT', '+0000');

// -- the fake carrier ---------------------------------------------------------------------------------------------------

export interface FakeCarrierOptions {
  /** Default `AC` + 32 hex digits. */
  accountSid?: string;
  /** Default `test-twilio-auth-token`. */
  authToken?: string;
  /** How the fake signs the WebSocket handshake URL (Twilio's docs say a trailing "/" may be needed). */
  streamSignatureUrl?: 'as-is' | 'https' | 'https-trailing-slash';
}

export type AnsweredBy = 'human' | 'machine_start' | 'machine_end_beep' | 'machine_end_silence' | 'machine_end_other' | 'fax' | 'unknown';
type CallStatus = 'queued' | 'ringing' | 'in-progress' | 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';
type Signature = 'valid' | 'invalid' | 'missing';

interface CarrierContext {
  readonly accountSid: string;
  readonly authToken: string;
  readonly streamSignatureUrl: NonNullable<FakeCarrierOptions['streamSignatureUrl']>;
}

/** What `FakeCarrier` needs from a call without making it part of the call's public face. */
interface CallHooks {
  endByHub(): Promise<void>;
  isEnded(): boolean;
  shutdown(): void;
}
const callHooks = new WeakMap<FakeCall, CallHooks>();

/** The same for the stream: what `FakeCall` needs to speak for the other party. */
interface StreamHooks {
  send(message: Json): void;
  closeFromThisSide(): void;
  onClosedByPeer(handler: () => void): void;
  opened: Promise<void>;
}
const streamHooks = new WeakMap<FakeStream, StreamHooks>();

const TERMINAL: ReadonlySet<CallStatus> = new Set<CallStatus>(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
/** Twilio runs `<Hangup/>` a moment after the hub closes the stream; a hub hang-up request in that moment still counts. */
const FALL_THROUGH_MS = 100;

export class FakeCarrier {
  static async start(options: FakeCarrierOptions = {}): Promise<FakeCarrier> {
    const carrier = new FakeCarrier(options);
    await new Promise<void>((resolve) => carrier.#server.listen(0, '127.0.0.1', resolve));
    carrier.#url = `http://127.0.0.1:${(carrier.#server.address() as AddressInfo).port}`;
    return carrier;
  }

  readonly accountSid: string;
  readonly authToken: string;
  /** In creation order. */
  readonly calls: FakeCall[] = [];
  readonly #context: CarrierContext;
  readonly #server: Server;
  readonly #waiters = new Waiters();
  readonly #unclaimed: FakeCall[] = [];
  #url = '';
  #rejected = 0;
  #failNext: { status: number; code: number; message: string; createCall: boolean } | undefined;

  private constructor(options: FakeCarrierOptions) {
    this.accountSid = options.accountSid ?? `AC${hex(16)}`;
    this.authToken = options.authToken ?? 'test-twilio-auth-token';
    this.#context = { accountSid: this.accountSid, authToken: this.authToken, streamSignatureUrl: options.streamSignatureUrl ?? 'as-is' };
    this.#server = createServer((req, res) => {
      this.#route(req, res).catch(() => {
        if (res.headersSent) res.end();
        else sendJson(res, 500, twilioError(500, 20500, 'The fake carrier failed'));
      });
    });
  }

  /** `TWILIO_API_BASE` for the hub under test. */
  get url(): string {
    return this.#url;
  }

  /** Requests refused for bad Basic credentials. */
  get rejectedRequests(): number {
    return this.#rejected;
  }

  /** Resolves with the next call created through the REST API (calls that were created earlier and not yet claimed come first). */
  async nextCall(timeoutMs = 5000): Promise<FakeCall> {
    await this.#waiters.until(() => this.#unclaimed.length > 0, timeoutMs, 'the hub to create a call');
    return this.#unclaimed.shift() as FakeCall;
  }

  /**
   * The next create-call request fails with a Twilio-style JSON error. With `createCall` the call is created anyway, like a
   * carrier that placed it and then failed to tell the hub (a server error, a lost answer).
   */
  failNextCreate(status: number, code: number, message: string, options: { createCall?: boolean } = {}): void {
    this.#failNext = { status, code, message, createCall: options.createCall === true };
  }

  /** Closes every stream and the server. */
  async stop(): Promise<void> {
    for (const call of this.calls) callHooks.get(call)?.shutdown();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #authorized(req: IncomingMessage, pathSid: string): boolean {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Basic ')) return false;
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const split = decoded.indexOf(':');
    return split > 0 && decoded.slice(0, split) === this.accountSid && decoded.slice(split + 1) === this.authToken && pathSid === this.accountSid;
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const match = /^\/2010-04-01\/Accounts\/([^/]+)\/Calls(?:\/([^/]+))?\.json$/.exec(path);
    if (!match) return sendJson(res, 404, twilioError(404, 20404, `The requested resource ${path} was not found`));
    if (req.method !== 'POST') return sendJson(res, 405, twilioError(405, 20405, 'Method not allowed'));
    if (!this.#authorized(req, match[1] ?? '')) {
      this.#rejected += 1;
      return sendJson(res, 401, twilioError(401, 20003, 'Authenticate'));
    }
    const params = parseForm(await readBody(req));
    const callSid = match[2];
    if (callSid === undefined) return this.#create(res, params);
    const call = this.calls.find((candidate) => candidate.sid === callSid);
    if (!call) return sendJson(res, 404, twilioError(404, 20404, `The requested resource ${path} was not found`));
    const status = firstOf(params['Status']);
    if (status === 'completed' || status === 'canceled') {
      const hooks = callHooks.get(call);
      if (hooks?.isEnded()) return sendJson(res, 400, twilioError(400, 21220, 'Call is not in-progress. Cannot redirect.'));
      await hooks?.endByHub();
    }
    return sendJson(res, 200, this.#describe(call));
  }

  #create(res: ServerResponse, params: Form): void {
    const forced = this.#failNext;
    const failNow = (): void => {
      this.#failNext = undefined;
      if (forced) sendJson(res, forced.status, twilioError(forced.status, forced.code, forced.message));
    };
    if (forced && !forced.createCall) return failNow();
    if (!firstOf(params['To'])) return sendJson(res, 400, twilioError(400, 21201, 'No To number is specified'));
    if (!firstOf(params['From'])) return sendJson(res, 400, twilioError(400, 21212, "Invalid 'From' Number"));
    if (!firstOf(params['Twiml']) && !firstOf(params['Url']) && !firstOf(params['ApplicationSid'])) {
      return sendJson(res, 400, twilioError(400, 21205, 'Url parameter is required'));
    }
    const call = new FakeCall(this.#context, `CA${hex(16)}`, params);
    this.calls.push(call);
    this.#unclaimed.push(call);
    this.#waiters.notify();
    if (forced) return failNow();
    sendJson(res, 201, this.#describe(call));
  }

  #describe(call: FakeCall): Json {
    return {
      sid: call.sid,
      account_sid: this.accountSid,
      to: call.to,
      from: call.from,
      status: call.status,
      direction: 'outbound-api',
      api_version: '2010-04-01',
      uri: `/2010-04-01/Accounts/${this.accountSid}/Calls/${call.sid}.json`,
    };
  }
}

export class FakeCall {
  readonly sid: string;
  /** Every form field of the create request (a repeated field, like `StatusCallbackEvent`, is an array). */
  readonly params: Form;
  readonly to: string;
  readonly from: string;
  readonly twiml: string;
  /** From the TwiML's `<Stream url>`. */
  readonly streamUrl: string | undefined;
  /** The TwiML's `<Parameter name value>` pairs. */
  readonly streamParameters: Record<string, string>;
  status: CallStatus = 'queued';
  /** The call's media stream: the first one the hub accepted from this call's own TwiML. */
  stream: FakeStream | undefined;
  /** Webhooks this call posted to the hub and what the hub answered (`status` 0: the hub could not be reached). */
  readonly callbacks: { url: string; params: Record<string, string>; status: number }[] = [];
  readonly #context: CarrierContext;
  #hungUpByHub = false;
  #answeredAt: number | undefined;
  #sequence = 0;
  #fallThrough: NodeJS.Timeout | undefined;
  /** Every stream opened for this call, the call's own or not, so none outlives the carrier. */
  readonly #opened: FakeStream[] = [];

  constructor(context: CarrierContext, sid: string, params: Form) {
    this.#context = context;
    this.sid = sid;
    this.params = params;
    this.to = firstOf(params['To']) ?? '';
    this.from = firstOf(params['From']) ?? '';
    this.twiml = firstOf(params['Twiml']) ?? '';
    const read = readTwiml(this.twiml);
    this.streamUrl = read.streamUrl;
    this.streamParameters = read.parameters;
    callHooks.set(this, {
      endByHub: () => this.#endByHub(),
      isEnded: () => TERMINAL.has(this.status),
      shutdown: () => {
        clearTimeout(this.#fallThrough);
        for (const stream of this.#opened) streamHooks.get(stream)?.closeFromThisSide();
      },
    });
  }

  /** Ended by the hub through the REST API. */
  get hungUpByHub(): boolean {
    return this.#hungUpByHub;
  }

  // -- the callee's side ---------------------------------------------------------------------------------------------------

  /** Signed status callbacks `initiated`, then `ringing`. */
  async ring(): Promise<void> {
    this.#assertLive();
    await this.#statusEvent('initiated', 'initiated');
    this.status = 'ringing';
    await this.#statusEvent('ringing', 'ringing');
  }

  /**
   * The call is answered: the `in-progress` status callback, then (unless `connectStream` is false) the media stream
   * described by the TwiML, then, when the create request asked for AsyncAmd, the signed answering-machine verdict.
   */
  async answer(options: { answeredBy?: AnsweredBy; connectStream?: boolean } = {}): Promise<void> {
    this.#assertLive();
    this.status = 'in-progress';
    this.#answeredAt = Date.now();
    await this.#statusEvent('answered', 'in-progress');
    if (options.connectStream !== false && this.streamUrl) {
      try {
        await this.connectStream();
      } catch {
        // Twilio carries on with the next verb when the stream cannot be opened: `<Hangup/>`.
        await this.#end('completed');
        return;
      }
    }
    const amdUrl = firstOf(this.params['AsyncAmdStatusCallback']);
    if (amdUrl && firstOf(this.params['AsyncAmd']) === 'true') {
      await this.#deliver(amdUrl, {
        AccountSid: this.#context.accountSid,
        AnsweredBy: options.answeredBy ?? 'human',
        CallSid: this.sid,
        MachineDetectionDuration: '1800',
      });
    }
  }

  async busy(): Promise<void> {
    await this.#endUnanswered('busy');
  }

  async noAnswer(): Promise<void> {
    await this.#endUnanswered('no-answer');
  }

  async fail(): Promise<void> {
    await this.#endUnanswered('failed');
  }

  /** The callee hangs up: `stop`, the stream closes, then the signed `completed` callback. */
  async hangUp(): Promise<void> {
    await this.#end('completed');
  }

  /** The other party's audio: `ms` of 20 ms inbound mu-law frames, sent without pacing. */
  async speak(ms: number, options: { byte?: number } = {}): Promise<void> {
    const hooks = this.stream ? streamHooks.get(this.stream) : undefined;
    if (!this.stream?.open || !hooks) throw new Error('The call has no open media stream to speak into');
    const frame = Buffer.alloc(160, options.byte ?? 0x7f).toString('base64');
    for (let chunk = 1; chunk <= Math.max(1, Math.ceil(ms / 20)); chunk += 1) {
      hooks.send({ event: 'media', media: { track: 'inbound', chunk: String(chunk), timestamp: String(chunk * 20), payload: frame } });
    }
    await sleep(0);
  }

  // -- security tests ------------------------------------------------------------------------------------------------------

  /** Posts a form to the hub the way the carrier would, with a valid, an invalid or no signature. */
  postWebhook(url: string, params: Form, options: { signature?: Signature } = {}): Promise<{ status: number; body: string }> {
    return postForm(url, params, this.#signatureHeader(options.signature ?? 'valid', dropHttpsPort(url), params));
  }

  /**
   * Opens the media stream by hand and sends `connected` and `start`. `token: null` sends no token parameter; `path`
   * replaces the path of the TwiML's stream URL. Resolves once the upgrade succeeded and rejects, with the HTTP status,
   * when the hub refused it.
   */
  async connectStream(options: { signature?: Signature; token?: string | null; path?: string } = {}): Promise<FakeStream> {
    if (!this.streamUrl) throw new Error('The call has no <Stream> in its TwiML');
    const target = new URL(this.streamUrl);
    if (options.path !== undefined) target.pathname = options.path;
    const url = target.toString();
    const spelled =
      this.#context.streamSignatureUrl === 'as-is' ? url : dropHttpsPort(url.replace(/^ws/i, 'http'));
    const signedUrl = this.#context.streamSignatureUrl === 'https-trailing-slash' && !spelled.endsWith('/') ? `${spelled}/` : spelled;
    const socket = new WebSocket(url, {
      headers: this.#signatureHeader(options.signature ?? 'valid', signedUrl, {}),
      perMessageDeflate: false,
    });
    const stream = new FakeStream(socket, `MZ${hex(16)}`);
    this.#opened.push(stream);
    const hooks = streamHooks.get(stream) as StreamHooks;
    await hooks.opened;
    const parameters = { ...this.streamParameters };
    if (options.token === null) delete parameters['token'];
    else if (options.token !== undefined) parameters['token'] = options.token;
    hooks.send({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    hooks.send({
      event: 'start',
      start: {
        accountSid: this.#context.accountSid,
        streamSid: stream.streamSid,
        callSid: this.sid,
        tracks: ['inbound'],
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        customParameters: parameters,
      },
    });
    const own = options.signature === undefined || options.signature === 'valid';
    if (own && options.token === undefined && options.path === undefined && (!this.stream || !this.stream.open)) {
      this.stream = stream;
      hooks.onClosedByPeer(() => this.#streamClosedByHub(stream));
    }
    return stream;
  }

  // -- internals -----------------------------------------------------------------------------------------------------------

  #assertLive(): void {
    if (TERMINAL.has(this.status)) throw new Error(`The call already ended (${this.status})`);
  }

  #signatureHeader(signature: Signature, signedUrl: string, params: Form): Record<string, string> {
    if (signature === 'missing') return {};
    const token = signature === 'valid' ? this.#context.authToken : `${this.#context.authToken}-forged`;
    return { 'x-twilio-signature': sign(token, signedUrl, params) };
  }

  #requestedEvents(): Set<string> {
    const raw = this.params['StatusCallbackEvent'];
    const events = (Array.isArray(raw) ? raw : raw ? [raw] : []).flatMap((value) => value.split(/\s+/).filter(Boolean));
    return new Set(events.length > 0 ? events : ['completed']);
  }

  async #deliver(url: string, params: Record<string, string>): Promise<void> {
    let status = 0;
    try {
      ({ status } = await postForm(url, params, this.#signatureHeader('valid', dropHttpsPort(url), params)));
    } catch {
      // Twilio carries on with the call when a webhook cannot be delivered; `status` 0 says so.
    }
    this.callbacks.push({ url, params, status });
  }

  async #statusEvent(event: 'initiated' | 'ringing' | 'answered' | 'completed', callStatus: string): Promise<void> {
    const url = firstOf(this.params['StatusCallback']);
    if (!url || !this.#requestedEvents().has(event)) return;
    const terminal = TERMINAL.has(callStatus as CallStatus);
    const seconds = this.#answeredAt === undefined ? 0 : Math.round((Date.now() - this.#answeredAt) / 1000);
    await this.#deliver(url, {
      AccountSid: this.#context.accountSid,
      ApiVersion: '2010-04-01',
      CallSid: this.sid,
      CallStatus: callStatus,
      CallbackSource: 'call-progress-events',
      Called: this.to,
      Caller: this.from,
      Direction: 'outbound-api',
      From: this.from,
      SequenceNumber: String(this.#sequence++),
      Timestamp: rfc2822(new Date()),
      To: this.to,
      ...(terminal ? { CallDuration: String(seconds) } : {}),
      ...(callStatus === 'completed' ? { Duration: String(Math.max(1, Math.ceil(seconds / 60))) } : {}),
    });
  }

  async #endUnanswered(status: 'busy' | 'no-answer' | 'failed'): Promise<void> {
    this.#assertLive();
    this.status = status;
    await this.#statusEvent('completed', status);
  }

  /** The call ends: the stream gets `stop` and closes, then the `completed` callback goes out. */
  async #end(status: 'completed' | 'canceled', options: { silent?: boolean } = {}): Promise<void> {
    if (TERMINAL.has(this.status)) return;
    clearTimeout(this.#fallThrough);
    this.status = status;
    const stream = this.stream;
    const hooks = stream ? streamHooks.get(stream) : undefined;
    if (stream?.open && hooks) {
      hooks.send({ event: 'stop', stop: { accountSid: this.#context.accountSid, callSid: this.sid } });
      hooks.closeFromThisSide();
    }
    if (!options.silent) await this.#statusEvent('completed', status);
  }

  async #endByHub(): Promise<void> {
    this.#hungUpByHub = true;
    // Cancelling a call that is still queued fires no status callbacks; one that rings or is answered ends normally.
    const wasQueued = this.status === 'queued';
    const answered = this.status === 'in-progress';
    await this.#end(answered ? 'completed' : 'canceled', { silent: wasQueued });
  }

  #streamClosedByHub(stream: FakeStream): void {
    if (this.stream !== stream || TERMINAL.has(this.status)) return;
    this.#fallThrough = setTimeout(() => void this.#end('completed').catch(() => undefined), FALL_THROUGH_MS);
    this.#fallThrough.unref();
  }
}

// -- the fake media stream ----------------------------------------------------------------------------------------------

/** The carrier's end of one media stream: what the hub sent over it, and the means to answer like Twilio does. */
export class FakeStream {
  readonly streamSid: string;
  /** Everything the hub sent, parsed. */
  readonly messages: Json[] = [];
  /** Decoded outbound `media` payloads, in order. */
  readonly media: Buffer[] = [];
  /** Mark names the hub sent. */
  readonly marks: string[] = [];
  /** `dtmf.digits` the hub sent. */
  readonly digits: string[] = [];
  /** `auto`: echo every mark back at once, like Twilio does when playback is done. */
  ackMarks: 'auto' | 'manual' = 'auto';
  readonly #socket: WebSocket;
  readonly #waiters = new Waiters();
  readonly #unacknowledged: string[] = [];
  #clears = 0;
  #closeCode: number | undefined;
  #closedFromHere = false;
  #sequence = 0;
  #peerClosed: (() => void) | undefined;

  constructor(socket: WebSocket, streamSid: string) {
    this.#socket = socket;
    this.streamSid = streamSid;
    // A refused upgrade or a dropped socket is reported through `opened` and `closeCode`; nothing may go unhandled.
    socket.on('error', () => undefined);
    socket.on('message', (data) => this.#receive(data));
    socket.on('close', (code) => {
      this.#closeCode = code;
      this.#waiters.notify();
      if (!this.#closedFromHere) this.#peerClosed?.();
    });
    const opened = new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        reject(Object.assign(new Error(`Unexpected server response: ${response.statusCode}`), { status: response.statusCode }));
      });
      socket.once('error', reject);
    });
    // The rejection is the caller's to handle (or ignore): it must not become an unhandled one first.
    opened.catch(() => undefined);
    streamHooks.set(this, {
      opened,
      send: (message) => this.#sendEvent(message),
      closeFromThisSide: () => this.#closeHere(),
      onClosedByPeer: (handler) => {
        this.#peerClosed = handler;
      },
    });
  }

  get open(): boolean {
    return this.#socket.readyState === WebSocket.OPEN;
  }

  /** The WebSocket close code, once it has closed (1008: the hub refused the stream). */
  get closeCode(): number | undefined {
    return this.#closeCode;
  }

  /** `clear` messages the hub sent. */
  get clears(): number {
    return this.#clears;
  }

  /** Manual mode: echo a mark (default the oldest one not yet echoed). A `clear` also echoes every pending mark. */
  ackMark(name?: string): void {
    const target = name ?? this.#unacknowledged[0];
    if (target === undefined) return;
    const at = this.#unacknowledged.indexOf(target);
    if (at >= 0) this.#unacknowledged.splice(at, 1);
    this.#sendEvent({ event: 'mark', mark: { name: target } });
  }

  waitFor(predicate: (stream: FakeStream) => boolean, timeoutMs = 5000): Promise<void> {
    return this.#waiters.until(() => predicate(this), timeoutMs, 'the stream to reach the expected state');
  }

  waitForMedia(minBytes: number, timeoutMs = 5000): Promise<void> {
    return this.#waiters.until(() => this.media.reduce((sum, chunk) => sum + chunk.length, 0) >= minBytes, timeoutMs, `${minBytes} bytes of audio`);
  }

  /** The carrier drops the stream. The call itself carries on: the hub has to hang it up. */
  close(): void {
    this.#closeHere();
  }

  #closeHere(): void {
    this.#closedFromHere = true;
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.close(1000);
  }

  #sendEvent(message: Json): void {
    if (!this.open) return;
    // Twilio's `connected` message carries neither a sequence number nor a stream id.
    const stamped = message['event'] === 'connected' ? message : { ...message, sequenceNumber: String((this.#sequence += 1)), streamSid: this.streamSid };
    this.#socket.send(JSON.stringify(stamped));
  }

  #receive(data: RawData): void {
    let message: Json | undefined;
    try {
      message = record(JSON.parse(rawText(data)));
    } catch {
      return;
    }
    if (!message) return;
    this.messages.push(message);
    switch (message['event']) {
      case 'media': {
        const payload = record(message['media'])?.['payload'];
        if (typeof payload === 'string') this.media.push(Buffer.from(payload, 'base64'));
        break;
      }
      case 'mark': {
        const name = record(message['mark'])?.['name'];
        if (typeof name !== 'string') break;
        this.marks.push(name);
        if (this.ackMarks === 'auto') this.#sendEvent({ event: 'mark', mark: { name } });
        else this.#unacknowledged.push(name);
        break;
      }
      case 'clear':
        this.#clears += 1;
        for (const name of this.#unacknowledged.splice(0)) this.#sendEvent({ event: 'mark', mark: { name } });
        break;
      case 'dtmf': {
        const digits = record(message['dtmf'])?.['digits'];
        if (typeof digits === 'string') this.digits.push(digits);
        break;
      }
      default:
    }
    this.#waiters.notify();
  }
}

// -- the fake realtime model ----------------------------------------------------------------------------------------------

export interface FakeRealtimeOptions {
  /** The bearer token the handshake must carry. Default `test-realtime-token`. */
  token?: string;
}

type ResponseStatus = 'completed' | 'cancelled' | 'failed' | 'incomplete';

/** What a scripted response does, step by step. The steps run in order once the script returned. */
export interface FakeResponse {
  /** Audio in the session's output format (mu-law: bytes 0x7f; PCM16 at 24 kHz: zero samples), `ms` long in 20 ms chunks (default 400), plus the transcript. */
  say(text: string, options?: { ms?: number }): void;
  /** A `function_call` output item with a generated `call_id`. */
  toolCall(name: string, args: Record<string, unknown>): void;
  usage(usage: Partial<RealtimeUsage>): void;
  /** How the response ends (default `completed`). Anything else leaves the open item unfinished, like a real interruption. */
  status(status: ResponseStatus): void;
  /** Pause before the next step; the response stays active meanwhile. */
  wait(ms: number): void;
}

type Script = (response: FakeResponse) => void | Promise<void>;
type Step =
  | { kind: 'say'; text: string; ms: number }
  | { kind: 'tool'; name: string; args: Record<string, unknown> }
  | { kind: 'wait'; ms: number };

class Recorder implements FakeResponse {
  readonly steps: Step[] = [];
  readonly usageParts: Partial<RealtimeUsage> = {};
  finalStatus: ResponseStatus = 'completed';

  say(text: string, options: { ms?: number } = {}): void {
    this.steps.push({ kind: 'say', text, ms: options.ms ?? 400 });
  }

  toolCall(name: string, args: Record<string, unknown>): void {
    this.steps.push({ kind: 'tool', name, args });
  }

  usage(usage: Partial<RealtimeUsage>): void {
    Object.assign(this.usageParts, usage);
  }

  status(status: ResponseStatus): void {
    this.finalStatus = status;
  }

  wait(ms: number): void {
    this.steps.push({ kind: 'wait', ms });
  }
}

interface OpenMessage {
  id: string;
  outputIndex: number;
  transcript: string;
  audioMs: number;
}

interface ActiveResponse {
  id: string;
  metadata: Json | undefined;
  finished: boolean;
  /** Finished output items, as `response.done` lists them. */
  output: Json[];
  openMessage: OpenMessage | undefined;
  usage: Partial<RealtimeUsage>;
  /** Ends a pending `wait` early. */
  wake: (() => void) | undefined;
}

interface Connection {
  socket: WebSocket;
  /** The effective session: the defaults plus every `session.update` so far. */
  session: Json;
  active: ActiveResponse | undefined;
  /** Assistant message items by id, with how much audio each holds. */
  items: Map<string, { audioMs: number }>;
  toolCalls: Set<string>;
  /** Milliseconds of audio the client appended so far. */
  audioMs: number;
  /** The other party's latest speech item. */
  speechItem: string | undefined;
}

const REALTIME_PATH = '/openai/v1/realtime';
const AUDIO_FORMATS = new Set(['audio/pcm', 'audio/pcmu', 'audio/pcma']);

const at = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>((current, key) => record(current)?.[key], value);

function merge(base: Json, patch: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const existing = record(out[key]);
    const incoming = record(value);
    out[key] = existing && incoming ? merge(existing, incoming) : value;
  }
  return out;
}

/** The API's own rules for what a `session.update` may contain, as far as this client could get them wrong. */
function sessionProblem(session: Json): { code: string; message: string } | undefined {
  if (session['type'] !== 'realtime') {
    return { code: 'missing_required_parameter', message: "Missing required parameter: 'session.type' (must be 'realtime')." };
  }
  for (const direction of ['input', 'output']) {
    const format = at(session, 'audio', direction, 'format');
    if (format === undefined) continue;
    const type = at(format, 'type');
    if (typeof type !== 'string' || !AUDIO_FORMATS.has(type) || (type === 'audio/pcm' && at(format, 'rate') !== 24000)) {
      return { code: 'invalid_value', message: `Invalid value for 'session.audio.${direction}.format': expected audio/pcm at 24000 Hz, audio/pcmu or audio/pcma.` };
    }
  }
  const transcription = at(session, 'audio', 'input', 'transcription');
  if (transcription !== undefined && transcription !== null && (typeof at(transcription, 'model') !== 'string' || at(transcription, 'model') === '')) {
    return { code: 'invalid_value', message: "Invalid value for 'session.audio.input.transcription.model': a deployment name is required." };
  }
  const tools = session['tools'];
  if (tools !== undefined && (!Array.isArray(tools) || tools.some((tool) => at(tool, 'type') !== 'function' || typeof at(tool, 'name') !== 'string' || at(tool, 'name') === ''))) {
    return { code: 'invalid_value', message: "Invalid value for 'session.tools': every tool must be a function with a name." };
  }
  return undefined;
}

/** A model that talks Realtime over a WebSocket on loopback: enough of the protocol (GA event names) to test the client against. */
export class FakeRealtimeServer {
  static async start(options: FakeRealtimeOptions = {}): Promise<FakeRealtimeServer> {
    const server = new FakeRealtimeServer(options);
    await new Promise<void>((resolve) => server.#http.listen(0, '127.0.0.1', resolve));
    server.#url = `http://127.0.0.1:${(server.#http.address() as AddressInfo).port}`;
    return server;
  }

  /** The bearer token a handshake must carry. */
  readonly token: string;
  /** Every handshake attempt, including refused ones. */
  readonly handshakes: { path: string; query: Record<string, string>; authorization: string | undefined }[] = [];
  /** Every JSON event a client sent, in order, over all connections. */
  readonly received: Json[] = [];
  /** Decoded `input_audio_buffer.append` payloads. */
  readonly audioChunks: Buffer[] = [];
  readonly #http: Server;
  readonly #sockets: WebSocketServer;
  readonly #connections = new Set<Connection>();
  readonly #scripts: Script[] = [];
  readonly #waiters = new Waiters();
  #url = '';
  #latestSession: Json | undefined;
  #counter = 0;

  private constructor(options: FakeRealtimeOptions) {
    this.token = options.token ?? 'test-realtime-token';
    this.#sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    this.#http = createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('Upgrade required');
    });
    this.#http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const authorization = req.headers.authorization;
      this.handshakes.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), authorization });
      const model = url.searchParams.get('model');
      const refuse = (status: number, reason: string, message: string): void => {
        const body = JSON.stringify({ error: { code: String(status), message } });
        socket.end(`HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
        this.#waiters.notify();
      };
      if (url.pathname !== REALTIME_PATH) return refuse(404, 'Not Found', 'Resource not found.');
      if (authorization !== `Bearer ${this.token}`) return refuse(401, 'Unauthorized', 'Access denied: the bearer token was not accepted.');
      if (!model) return refuse(400, 'Bad Request', "Missing required query parameter 'model'.");
      this.#sockets.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, model));
      this.#waiters.notify();
    });
  }

  /** `http://127.0.0.1:<port>`: the endpoint for the client under test. */
  get url(): string {
    return this.#url;
  }

  /** The `session` object of the latest `session.update`, as the client sent it. */
  get sessionConfig(): Json | undefined {
    return this.#latestSession;
  }

  get audioBytes(): number {
    return this.audioChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  /** Sockets that are open right now. */
  get connections(): number {
    return this.#connections.size;
  }

  /**
   * What the model does for the NEXT response, whoever triggers it: a client `response.create`, or server VAD when
   * `create_response` is on. With nothing queued a response says "OK." with 100 ms of audio.
   */
  respond(script: Script): void {
    this.#scripts.push(script);
  }

  /**
   * The other party speaks: `speech_started` (which, like the real server, interrupts a response that is running), then
   * `speech_stopped`, the committed item and (unless `transcribe` is false) the transcript. Then, if `create_response` is on,
   * a response runs as the automatic answer.
   */
  async hear(text: string, options: { transcribe?: boolean } = {}): Promise<void> {
    for (const connection of [...this.#connections]) {
      const itemId = this.#startSpeech(connection);
      this.#endSpeech(connection, itemId);
      if (options.transcribe !== false) {
        this.#emit(connection, {
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: itemId,
          content_index: 0,
          transcript: text,
          usage: { type: 'tokens', input_tokens: 0, output_tokens: Math.ceil(text.length / 4), total_tokens: Math.ceil(text.length / 4) },
        });
      }
      if (this.#detection(connection).createResponse && !connection.active) this.#startResponse(connection);
    }
    await sleep(0);
  }

  async speechStarted(): Promise<void> {
    for (const connection of [...this.#connections]) this.#startSpeech(connection);
    await sleep(0);
  }

  async speechStopped(): Promise<void> {
    for (const connection of [...this.#connections]) this.#endSpeech(connection, connection.speechItem ?? this.#id('item'));
    await sleep(0);
  }

  /** An `error` event to every client. */
  sendError(code: string, message: string): void {
    for (const connection of this.#connections) this.#error(connection, code, message);
  }

  /** Closes every socket with `code` (default 1011, an internal error on the server). */
  dropConnection(code = 1011): void {
    for (const { socket } of this.#connections) {
      try {
        socket.close(code);
      } catch {
        socket.terminate();
      }
    }
  }

  waitFor(predicate: (received: Json[]) => boolean, timeoutMs = 5000): Promise<void> {
    return this.#waiters.until(() => predicate(this.received), timeoutMs, 'the client to send the expected events');
  }

  async stop(): Promise<void> {
    for (const { socket } of this.#connections) socket.terminate();
    this.#sockets.close();
    this.#http.closeAllConnections();
    await new Promise<void>((resolve) => this.#http.close(() => resolve()));
  }

  // -- connections ---------------------------------------------------------------------------------------------------------

  #id(prefix: string): string {
    this.#counter += 1;
    return `${prefix}_${this.#counter.toString(36)}${hex(3)}`;
  }

  #accept(socket: WebSocket, model: string): void {
    const connection: Connection = {
      socket,
      session: {
        type: 'realtime',
        id: this.#id('sess'),
        object: 'realtime.session',
        model,
        output_modalities: ['audio'],
        instructions: '',
        audio: {
          input: { format: { type: 'audio/pcm', rate: 24000 }, turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500, create_response: true, interrupt_response: true } },
          output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'alloy' },
        },
        tools: [],
        tool_choice: 'auto',
      },
      active: undefined,
      items: new Map(),
      toolCalls: new Set(),
      audioMs: 0,
      speechItem: undefined,
    };
    this.#connections.add(connection);
    socket.on('message', (data) => {
      this.#onMessage(connection, data);
      this.#waiters.notify();
    });
    socket.on('close', () => {
      this.#connections.delete(connection);
      if (connection.active) {
        connection.active.finished = true;
        connection.active.wake?.();
      }
      this.#waiters.notify();
    });
    socket.on('error', () => undefined);
    this.#emit(connection, { type: 'session.created', session: connection.session });
  }

  #emit(connection: Connection, event: Json): void {
    if (connection.socket.readyState === WebSocket.OPEN) connection.socket.send(JSON.stringify({ event_id: this.#id('event'), ...event }));
  }

  #error(connection: Connection, code: string, message: string, cause?: Json): void {
    this.#emit(connection, {
      type: 'error',
      error: { type: 'invalid_request_error', code, message, param: null, event_id: typeof cause?.['event_id'] === 'string' ? cause['event_id'] : null },
    });
  }

  #detection(connection: Connection): { enabled: boolean; createResponse: boolean; interrupt: boolean } {
    const detection = record(at(connection.session, 'audio', 'input', 'turn_detection'));
    return { enabled: detection !== undefined, createResponse: detection !== undefined && detection['create_response'] !== false, interrupt: detection !== undefined && detection['interrupt_response'] !== false };
  }

  // -- what the client sends ---------------------------------------------------------------------------------------------

  #onMessage(connection: Connection, data: RawData): void {
    let event: Json | undefined;
    try {
      event = record(JSON.parse(rawText(data)));
    } catch {
      event = undefined;
    }
    if (!event) {
      this.#error(connection, 'invalid_json', 'The event is not valid JSON.');
      return;
    }
    this.received.push(event);
    switch (event['type']) {
      case 'session.update': {
        const session = record(event['session']);
        const problem = session ? sessionProblem(session) : { code: 'missing_required_parameter', message: "Missing required parameter: 'session'." };
        if (!session || problem) {
          this.#error(connection, problem?.code ?? 'invalid_value', problem?.message ?? 'Invalid session.', event);
          return;
        }
        this.#latestSession = session;
        connection.session = merge(connection.session, session);
        this.#emit(connection, { type: 'session.updated', session: connection.session });
        return;
      }
      case 'input_audio_buffer.append': {
        const audio = event['audio'];
        if (typeof audio !== 'string') {
          this.#error(connection, 'invalid_value', "Invalid value for 'audio': expected a base64 string.", event);
          return;
        }
        const bytes = Buffer.from(audio, 'base64');
        this.audioChunks.push(bytes);
        connection.audioMs += bytes.length / (at(connection.session, 'audio', 'input', 'format', 'type') === 'audio/pcm' ? 48 : 8);
        return;
      }
      case 'response.create':
        this.#onResponseCreate(connection, event);
        return;
      case 'response.cancel': {
        const target = event['response_id'];
        const active = connection.active;
        if (!active || (typeof target === 'string' && target !== active.id)) {
          this.#error(connection, 'response_cancel_not_active', 'Cancellation failed: no active response found.', event);
        } else {
          this.#finish(connection, active, 'cancelled', 'client_cancelled');
        }
        return;
      }
      case 'conversation.item.truncate': {
        const itemId = event['item_id'];
        const item = typeof itemId === 'string' ? connection.items.get(itemId) : undefined;
        const endMs = event['audio_end_ms'];
        if (!item) this.#error(connection, 'item_truncate_invalid_item_id', `Item '${String(itemId)}' is not an assistant message item of this conversation.`, event);
        else if (typeof endMs !== 'number' || endMs < 0 || endMs > item.audioMs) this.#error(connection, 'invalid_value', `Invalid value for 'audio_end_ms': ${String(endMs)} (the item holds ${item.audioMs} ms of audio).`, event);
        else this.#emit(connection, { type: 'conversation.item.truncated', item_id: itemId, content_index: event['content_index'] ?? 0, audio_end_ms: endMs });
        return;
      }
      case 'conversation.item.create':
        this.#onItemCreate(connection, event);
        return;
      default:
        this.#error(connection, 'unknown_event', `Unknown event type '${String(event['type'])}'.`, event);
    }
  }

  #onResponseCreate(connection: Connection, event: Json): void {
    if (connection.active) {
      this.#error(connection, 'conversation_already_has_active_response', `Conversation already has an active response in progress: ${connection.active.id}. Wait until the response is finished before creating a new one.`, event);
      return;
    }
    const response = event['response'];
    if (response !== undefined && !record(response)) {
      this.#error(connection, 'invalid_type', "Invalid type for 'response': expected an object.", event);
      return;
    }
    const metadata = record(at(response, 'metadata'));
    if (metadata && Object.values(metadata).some((value) => typeof value !== 'string' || value.length > 512)) {
      this.#error(connection, 'invalid_value', "Invalid value for 'response.metadata': every value must be a string of at most 512 characters.", event);
      return;
    }
    const instructions = at(response, 'instructions');
    if (instructions !== undefined && typeof instructions !== 'string') {
      this.#error(connection, 'invalid_type', "Invalid type for 'response.instructions': expected a string.", event);
      return;
    }
    this.#startResponse(connection, metadata);
  }

  #onItemCreate(connection: Connection, event: Json): void {
    const item = record(event['item']);
    const type = item?.['type'];
    if (type === 'function_call_output') {
      const callId = item?.['call_id'];
      if (typeof callId !== 'string' || !connection.toolCalls.has(callId) || typeof item?.['output'] !== 'string') {
        this.#error(connection, 'invalid_value', `No tool call found for function call output with call_id ${String(callId)}.`, event);
        return;
      }
    } else if (type === 'message') {
      const content = item?.['content'];
      const valid = Array.isArray(content) && content.length > 0 && content.every((part) => at(part, 'type') === 'input_text' && typeof at(part, 'text') === 'string');
      if (!valid || (item?.['role'] !== 'system' && item?.['role'] !== 'user')) {
        this.#error(connection, 'invalid_value', "Invalid value for 'item': a message needs a system or user role and input_text content.", event);
        return;
      }
    } else {
      this.#error(connection, 'invalid_value', `Invalid value for 'item.type': ${String(type)}.`, event);
      return;
    }
    const stored = { id: this.#id('item'), object: 'realtime.item', status: 'completed', ...item };
    this.#emit(connection, { type: 'conversation.item.added', previous_item_id: null, item: stored });
    this.#emit(connection, { type: 'conversation.item.done', previous_item_id: null, item: stored });
  }

  // -- the other party's speech ----------------------------------------------------------------------------------------

  #startSpeech(connection: Connection): string {
    const itemId = this.#id('item');
    connection.speechItem = itemId;
    this.#emit(connection, { type: 'input_audio_buffer.speech_started', audio_start_ms: Math.round(connection.audioMs), item_id: itemId });
    // Server VAD interrupts the response that is running, as the session's `interrupt_response` asks.
    if (connection.active && this.#detection(connection).interrupt) this.#finish(connection, connection.active, 'cancelled', 'turn_detected');
    return itemId;
  }

  #endSpeech(connection: Connection, itemId: string): void {
    this.#emit(connection, { type: 'input_audio_buffer.speech_stopped', audio_end_ms: Math.round(connection.audioMs), item_id: itemId });
    this.#emit(connection, { type: 'input_audio_buffer.committed', previous_item_id: null, item_id: itemId });
  }

  // -- responses ---------------------------------------------------------------------------------------------------------

  #responseBody(active: ActiveResponse, status: string, extra: Json = {}): Json {
    return { id: active.id, object: 'realtime.response', status, status_details: null, output: [], conversation_id: 'conv_fake', metadata: active.metadata ?? null, ...extra };
  }

  #startResponse(connection: Connection, metadata?: Json): void {
    const script = this.#scripts.shift() ?? ((response: FakeResponse) => response.say('OK.', { ms: 100 }));
    const active: ActiveResponse = { id: this.#id('resp'), metadata, finished: false, output: [], openMessage: undefined, usage: {}, wake: undefined };
    connection.active = active;
    this.#emit(connection, { type: 'response.created', response: this.#responseBody(active, 'in_progress') });
    void this.#run(connection, active, script);
  }

  async #run(connection: Connection, active: ActiveResponse, script: Script): Promise<void> {
    const recorder = new Recorder();
    try {
      await script(recorder);
    } catch {
      recorder.finalStatus = 'failed';
    }
    active.usage = recorder.usageParts;
    for (const step of recorder.steps) {
      if (active.finished) return;
      if (step.kind === 'wait') {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, step.ms);
          active.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        active.wake = undefined;
      } else if (step.kind === 'say') {
        this.#say(connection, active, step);
      } else {
        this.#callTool(connection, active, step);
      }
    }
    if (active.finished) return;
    if (recorder.finalStatus === 'completed') this.#closeMessage(connection, active);
    this.#finish(connection, active, recorder.finalStatus, 'turn_detected');
  }

  #outputFormat(connection: Connection): { chunkBytes: number; fill: number } {
    const type = at(connection.session, 'audio', 'output', 'format', 'type');
    if (type === 'audio/pcmu') return { chunkBytes: 160, fill: 0x7f };
    if (type === 'audio/pcma') return { chunkBytes: 160, fill: 0x55 };
    return { chunkBytes: 960, fill: 0 };
  }

  #say(connection: Connection, active: ActiveResponse, step: Extract<Step, { kind: 'say' }>): void {
    let message = active.openMessage;
    if (!message) {
      message = { id: this.#id('item'), outputIndex: active.output.length, transcript: '', audioMs: 0 };
      active.openMessage = message;
      connection.items.set(message.id, { audioMs: 0 });
      this.#emit(connection, { type: 'response.output_item.added', response_id: active.id, output_index: message.outputIndex, item: { id: message.id, object: 'realtime.item', type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
      this.#emit(connection, { type: 'response.content_part.added', response_id: active.id, item_id: message.id, output_index: message.outputIndex, content_index: 0, part: { type: 'audio', transcript: '' } });
    }
    const { chunkBytes, fill } = this.#outputFormat(connection);
    const audio = Buffer.alloc(chunkBytes, fill).toString('base64');
    const chunks = Math.max(1, Math.ceil(step.ms / 20));
    const words = step.text.match(/\S+\s*/g) ?? [];
    for (let i = 0; i < Math.max(chunks, words.length); i += 1) {
      if (active.finished) return;
      if (i < chunks) {
        this.#emit(connection, { type: 'response.output_audio.delta', response_id: active.id, item_id: message.id, output_index: message.outputIndex, content_index: 0, delta: audio });
        message.audioMs += 20;
        const held = connection.items.get(message.id);
        if (held) held.audioMs = message.audioMs;
      }
      if (i < words.length) {
        const word = words[i] ?? '';
        this.#emit(connection, { type: 'response.output_audio_transcript.delta', response_id: active.id, item_id: message.id, output_index: message.outputIndex, content_index: 0, delta: word });
        message.transcript += word;
      }
    }
  }

  #messageItem(message: OpenMessage, status: 'completed' | 'incomplete'): Json {
    return { id: message.id, object: 'realtime.item', type: 'message', status, role: 'assistant', content: [{ type: 'output_audio', transcript: message.transcript }] };
  }

  #closeMessage(connection: Connection, active: ActiveResponse): void {
    const message = active.openMessage;
    if (!message) return;
    active.openMessage = undefined;
    const where = { response_id: active.id, item_id: message.id, output_index: message.outputIndex, content_index: 0 };
    this.#emit(connection, { type: 'response.output_audio.done', ...where });
    this.#emit(connection, { type: 'response.output_audio_transcript.done', ...where, transcript: message.transcript });
    this.#emit(connection, { type: 'response.content_part.done', ...where, part: { type: 'audio', transcript: message.transcript } });
    const item = this.#messageItem(message, 'completed');
    active.output.push(item);
    this.#emit(connection, { type: 'response.output_item.done', response_id: active.id, output_index: message.outputIndex, item });
  }

  #callTool(connection: Connection, active: ActiveResponse, step: Extract<Step, { kind: 'tool' }>): void {
    this.#closeMessage(connection, active);
    const itemId = this.#id('item');
    const callId = this.#id('call');
    const outputIndex = active.output.length;
    const args = JSON.stringify(step.args);
    connection.toolCalls.add(callId);
    const base = { id: itemId, object: 'realtime.item', type: 'function_call', name: step.name, call_id: callId };
    this.#emit(connection, { type: 'response.output_item.added', response_id: active.id, output_index: outputIndex, item: { ...base, status: 'in_progress', arguments: '' } });
    this.#emit(connection, { type: 'response.function_call_arguments.delta', response_id: active.id, item_id: itemId, output_index: outputIndex, call_id: callId, delta: args });
    this.#emit(connection, { type: 'response.function_call_arguments.done', response_id: active.id, item_id: itemId, output_index: outputIndex, call_id: callId, name: step.name, arguments: args });
    const item = { ...base, status: 'completed', arguments: args };
    active.output.push(item);
    this.#emit(connection, { type: 'response.output_item.done', response_id: active.id, output_index: outputIndex, item });
  }

  /** Ends the response, whether it ran out of steps or was cancelled; the first ending wins. */
  #finish(connection: Connection, active: ActiveResponse, status: ResponseStatus, reason: 'client_cancelled' | 'turn_detected'): void {
    if (active.finished) return;
    active.finished = true;
    active.wake?.();
    if (connection.active === active) connection.active = undefined;
    const output = [...active.output];
    if (active.openMessage) output.push(this.#messageItem(active.openMessage, 'incomplete'));
    const details: Record<ResponseStatus, Json | null> = {
      completed: null,
      cancelled: { type: 'cancelled', reason },
      failed: { type: 'failed', error: { type: 'server_error', code: 'internal_error', message: 'The scripted response failed.' } },
      incomplete: { type: 'incomplete', reason: 'max_output_tokens' },
    };
    const { inputAudioTokens = 0, outputAudioTokens = 0, inputTextTokens = 0, outputTextTokens = 0 } = active.usage;
    const usage = {
      total_tokens: inputAudioTokens + inputTextTokens + outputAudioTokens + outputTextTokens,
      input_tokens: inputAudioTokens + inputTextTokens,
      output_tokens: outputAudioTokens + outputTextTokens,
      input_token_details: { audio_tokens: inputAudioTokens, text_tokens: inputTextTokens, cached_tokens: 0 },
      output_token_details: { audio_tokens: outputAudioTokens, text_tokens: outputTextTokens },
    };
    this.#emit(connection, { type: 'response.done', response: this.#responseBody(active, status, { status_details: details[status], output, usage }) });
  }
}

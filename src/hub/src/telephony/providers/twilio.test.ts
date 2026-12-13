import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { BotdeskError, Secret } from '@botdesk/shared';
import { callMayExist, toWebSocketUrl, type CarrierStream, type CarrierStreamHandlers, type PlaceCallRequest, type ProviderEvent } from '../provider';
import { FakeCarrier, type FakeCall, type FakeCarrierOptions } from '../testing';
import { TwilioProvider, computeTwilioSignature, type TwilioProviderOptions } from './twilio';

const TOKEN = 'test-twilio-auth-token';
const ACCOUNT_SID = `AC${'0123456789abcdef'.repeat(2)}`;
const CALL_SID = `CA${'fedcba9876543210'.repeat(2)}`;
const FROM = '+15555550100';
const TO = '+15555550123';
const PUBLIC = 'https://botdesk.example.com';

type Form = Record<string, string | string[]>;

/** Twilio's signature written out from the documented algorithm, apart from the code under test. */
function expectedSignature(token: string, url: string, params: Form): string {
  let data = url;
  for (const name of Object.keys(params).sort()) {
    const value = params[name];
    for (const part of Array.isArray(value) ? [...new Set(value)].sort() : [value ?? '']) data += name + part;
  }
  return createHmac('sha1', token).update(data).digest('base64');
}

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function failure(work: Promise<unknown>): Promise<BotdeskError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof BotdeskError) return error;
    throw error;
  }
  throw new Error('Expected the operation to fail');
}

const request = (overrides: Partial<PlaceCallRequest> = {}): PlaceCallRequest => ({
  callId: 'call_abc123',
  to: TO,
  token: 'tok_0123456789abcdefghijklmnopqrstuvwxyzABCD',
  maxSeconds: 300,
  ringTimeoutSeconds: 40,
  streamUrl: 'wss://botdesk.example.com/hooks/telephony/stream/call_abc123',
  statusUrl: 'https://botdesk.example.com/hooks/telephony/status/call_abc123',
  amdUrl: 'https://botdesk.example.com/hooks/telephony/amd/call_abc123',
  detectAnsweringMachine: true,
  ...overrides,
});

function provider(overrides: Partial<TwilioProviderOptions> = {}): TwilioProvider {
  return new TwilioProvider({
    accountSid: ACCOUNT_SID,
    authToken: new Secret(TOKEN),
    fromNumber: FROM,
    apiBase: 'http://127.0.0.1:1',
    publicBaseUrl: () => PUBLIC,
    ...overrides,
  });
}

// -- signatures ----------------------------------------------------------------------------------------------------

describe('Twilio request signatures', () => {
  it('matches independently computed signatures (Python hmac), including Twilio\'s own example shape', () => {
    // The same algorithm in Python reproduces the signature in Twilio's documentation (L/OH5YylLD5NRKLltdqwSvS0BnU= for its
    // example, token 12345); these inputs use fake numbers.
    const url = 'https://example.com/myapp.php?foo=1&bar=2';
    const params = { Digits: '1234', To: TO, From: FROM, Caller: FROM, CallSid: 'CA1234567890ABCDE' };
    expect(computeTwilioSignature('12345', url, params)).toBe('Xmea+2eGTeyoLyxvLmQiZx0Y90M=');
    expect(computeTwilioSignature('12345', 'https://example.com/hook', { CallSid: 'CA1', Tag: ['b', 'a', 'c'] })).toBe('qaIsdx9aehPOzATMqhLbfY4ozDQ=');
    expect(computeTwilioSignature('12345', 'https://example.com/hook', { CallSid: 'CA1', Tag: ['c', 'a', 'a', 'b'] })).toBe('qaIsdx9aehPOzATMqhLbfY4ozDQ=');
  });

  const params: Form = { CallSid: CALL_SID, CallStatus: 'ringing', From: FROM, To: TO, SequenceNumber: '1' };
  const path = '/hooks/telephony/status/call_abc123';
  const signed = (url: string, over: Form = params, token = TOKEN) => ({ 'x-twilio-signature': expectedSignature(token, url, over) });
  const verify = (headers: Record<string, string | string[] | undefined>, over: Form = params, p = provider(), requestPath = path) =>
    p.verifyWebhook({ path: requestPath, headers, params: over });

  it('accepts a webhook signed over the public URL', () => {
    expect(verify(signed(`${PUBLIC}${path}`))).toBe(true);
  });

  it('accepts the URL with and without the port Twilio drops from HTTPS callbacks', () => {
    const ported = provider({ publicBaseUrl: () => 'https://botdesk.example.com:8443' });
    expect(verify(signed(`https://botdesk.example.com${path}`), params, ported)).toBe(true);
    expect(verify(signed(`https://botdesk.example.com:8443${path}`), params, ported)).toBe(true);
    expect(verify(signed(`https://botdesk.example.com:443${path}`), params, provider())).toBe(true);
  });

  it('keeps the port of an HTTP URL, as Twilio does for HTTP callbacks', () => {
    const local = provider({ publicBaseUrl: () => 'http://127.0.0.1:8787' });
    expect(verify(signed(`http://127.0.0.1:8787${path}`), params, local)).toBe(true);
    expect(verify(signed(`http://127.0.0.1${path}`), params, local)).toBe(true);
    expect(verify(signed(`http://127.0.0.1:80${path}`), params, local)).toBe(true);
    expect(verify(signed(`https://127.0.0.1:8787${path}`), params, local)).toBe(false);
  });

  it('accepts a trailing slash on the path', () => {
    expect(verify(signed(`${PUBLIC}${path}/`))).toBe(true);
  });

  it('signs a field that was sent more than once with each of its values, sorted', () => {
    const repeated: Form = { CallSid: CALL_SID, Tag: ['b', 'a', 'c'] };
    const url = `${PUBLIC}${path}`;
    // CallSid + Tag a, Tag b, Tag c: the name is repeated for every value.
    expect(expectedSignature(TOKEN, url, repeated)).toBe(createHmac('sha1', TOKEN).update(`${url}CallSid${CALL_SID}TagaTagbTagc`).digest('base64'));
    expect(verify(signed(url, repeated), repeated)).toBe(true);
    expect(verify(signed(url, repeated), { CallSid: CALL_SID, Tag: ['c', 'a', 'b'] })).toBe(true);
    expect(verify(signed(url, repeated), { CallSid: CALL_SID, Tag: ['a', 'b'] })).toBe(false);
    expect(verify(signed(url, repeated), { CallSid: CALL_SID, Tag: 'a' })).toBe(false);
  });

  it('sorts field names case-sensitively', () => {
    const mixed: Form = { b: '2', B: '1', a: '3', A: '4' };
    const url = `${PUBLIC}${path}`;
    expect(computeTwilioSignature(TOKEN, url, mixed)).toBe(createHmac('sha1', TOKEN).update(`${url}A4B1a3b2`).digest('base64'));
    expect(verify(signed(url, mixed), mixed)).toBe(true);
  });

  it('rejects a wrong token, a missing header and a changed field, path or host', () => {
    const url = `${PUBLIC}${path}`;
    expect(verify(signed(url, params, 'another-token'))).toBe(false);
    expect(verify({})).toBe(false);
    expect(verify({ 'x-twilio-signature': undefined })).toBe(false);
    expect(verify({ 'x-twilio-signature': '' })).toBe(false);
    expect(verify(signed(url), { ...params, CallStatus: 'completed' })).toBe(false);
    expect(verify(signed(url), { ...params, Extra: 'x' })).toBe(false);
    expect(verify(signed(url), params, provider(), '/hooks/telephony/status/call_other')).toBe(false);
    expect(verify(signed(`https://evil.example.com${path}`))).toBe(false);
    expect(verify(signed(url), params, provider(), 'hooks/telephony/status/call_abc123')).toBe(false);
  });

  it('never builds the URL from the Host header', () => {
    const forged = { host: 'evil.example.com', ...signed(`https://evil.example.com${path}`) };
    expect(verify(forged)).toBe(false);
    expect(verify({ host: 'evil.example.com', ...signed(`${PUBLIC}${path}`) })).toBe(true);
  });

  it('is false without a public base URL, or with one that is not a URL', () => {
    expect(verify(signed(`${PUBLIC}${path}`), params, provider({ publicBaseUrl: () => undefined }))).toBe(false);
    expect(verify(signed(`${PUBLIC}${path}`), params, provider({ publicBaseUrl: () => 'not a url' }))).toBe(false);
  });

  it('reads the header whatever its case, and the first of several', () => {
    const url = `${PUBLIC}${path}`;
    expect(verify({ 'X-Twilio-Signature': expectedSignature(TOKEN, url, params) })).toBe(true);
    expect(verify({ 'x-twilio-signature': [expectedSignature(TOKEN, url, params), 'junk'] })).toBe(true);
    expect(verify({ 'x-twilio-signature': ['junk', expectedSignature(TOKEN, url, params)] })).toBe(false);
  });

  describe('of the media stream handshake', () => {
    const streamPath = '/hooks/telephony/stream/call_abc123';
    const verifyStream = (url: string, p = provider(), requestPath = streamPath, token = TOKEN) =>
      p.verifyStream({ path: requestPath, headers: { 'x-twilio-signature': expectedSignature(token, url, {}) } });

    it('accepts the wss and the https spelling, with and without a trailing slash', () => {
      expect(verifyStream(`wss://botdesk.example.com${streamPath}`)).toBe(true);
      expect(verifyStream(`wss://botdesk.example.com${streamPath}/`)).toBe(true);
      expect(verifyStream(`https://botdesk.example.com${streamPath}`)).toBe(true);
      expect(verifyStream(`https://botdesk.example.com${streamPath}/`)).toBe(true);
      expect(verifyStream(`wss://botdesk.example.com:443${streamPath}`)).toBe(true);
    });

    it('accepts the ws and http spelling of a loopback test URL, port included', () => {
      const local = provider({ publicBaseUrl: () => 'http://127.0.0.1:4321' });
      expect(verifyStream(`ws://127.0.0.1:4321${streamPath}`, local)).toBe(true);
      expect(verifyStream(`http://127.0.0.1:4321${streamPath}`, local)).toBe(true);
      expect(verifyStream(`http://127.0.0.1:4321${streamPath}/`, local)).toBe(true);
    });

    it('rejects a wrong token, another call, another host and a missing header', () => {
      expect(verifyStream(`wss://botdesk.example.com${streamPath}`, provider(), streamPath, 'wrong')).toBe(false);
      expect(verifyStream(`wss://botdesk.example.com${streamPath}`, provider(), '/hooks/telephony/stream/call_other')).toBe(false);
      expect(verifyStream(`wss://evil.example.com${streamPath}`)).toBe(false);
      expect(provider().verifyStream({ path: streamPath, headers: {} })).toBe(false);
      expect(verifyStream(`wss://botdesk.example.com${streamPath}`, provider({ publicBaseUrl: () => undefined }))).toBe(false);
    });
  });
});

// -- parseEvent ----------------------------------------------------------------------------------------------------

describe('parseEvent', () => {
  const p = provider();
  const status = (fields: Form) => p.parseEvent('status', { CallSid: CALL_SID, ...fields });

  it('maps Twilio call statuses', () => {
    const cases: [string, string][] = [
      ['initiated', 'initiated'],
      ['ringing', 'ringing'],
      ['in-progress', 'answered'],
      ['completed', 'completed'],
      ['busy', 'busy'],
      ['no-answer', 'no_answer'],
      ['failed', 'failed'],
      ['canceled', 'canceled'],
    ];
    for (const [twilio, mapped] of cases) {
      expect(status({ CallStatus: twilio })).toEqual({ type: 'status', providerCallId: CALL_SID, status: mapped });
    }
  });

  it('carries the billed seconds and the sequence number when they are there', () => {
    expect(status({ CallStatus: 'completed', CallDuration: '47', SequenceNumber: '3' })).toEqual({
      type: 'status',
      providerCallId: CALL_SID,
      status: 'completed',
      durationSeconds: 47,
      sequence: 3,
    });
    expect(status({ CallStatus: 'completed', CallDuration: 'many', SequenceNumber: '-1' })).toEqual({ type: 'status', providerCallId: CALL_SID, status: 'completed' });
    expect(status({ CallStatus: ['ringing', 'completed'], SequenceNumber: ['2', '9'] })).toEqual({ type: 'status', providerCallId: CALL_SID, status: 'ringing', sequence: 2 });
  });

  it('ignores what it does not use', () => {
    expect(status({ CallStatus: 'queued' })).toBeUndefined();
    expect(status({ CallStatus: 'teleported' })).toBeUndefined();
    expect(status({})).toBeUndefined();
    expect(p.parseEvent('status', { CallStatus: 'ringing' })).toBeUndefined();
    expect(p.parseEvent('amd', { AnsweredBy: 'human' })).toBeUndefined();
  });

  it('maps answering-machine verdicts', () => {
    const verdict = (answeredBy: string): ProviderEvent | undefined => p.parseEvent('amd', { CallSid: CALL_SID, AnsweredBy: answeredBy });
    for (const [twilio, mapped] of [
      ['human', 'human'],
      ['machine_start', 'machine'],
      ['machine_end_beep', 'machine'],
      ['machine_end_silence', 'machine'],
      ['machine_end_other', 'machine'],
      ['fax', 'fax'],
      ['unknown', 'unknown'],
    ] as const) {
      expect(verdict(twilio)).toEqual({ type: 'answered_by', providerCallId: CALL_SID, answeredBy: mapped });
    }
    expect(verdict('robot')).toBeUndefined();
    expect(p.parseEvent('amd', { CallSid: CALL_SID })).toBeUndefined();
  });
});

// -- placeCall and hangup ----------------------------------------------------------------------------------------------

describe('placeCall and hangup against the fake carrier', () => {
  let carrier: FakeCarrier;
  beforeEach(async () => {
    carrier = await FakeCarrier.start();
  });
  afterEach(async () => {
    await carrier.stop();
  });

  const live = (overrides: Partial<TwilioProviderOptions> = {}) =>
    provider({ accountSid: carrier.accountSid, authToken: new Secret(carrier.authToken), apiBase: carrier.url, ...overrides });

  it('creates the call with every field Twilio needs', async () => {
    const req = request();
    const placed = await live().placeCall(req);
    const call = await carrier.nextCall();
    expect(placed.providerCallId).toBe(call.sid);
    expect(carrier.rejectedRequests).toBe(0);
    expect(call.to).toBe(TO);
    expect(call.from).toBe(FROM);
    expect(call.params).toEqual({
      To: TO,
      From: FROM,
      Twiml: call.twiml,
      StatusCallback: req.statusUrl,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      Timeout: '40',
      TimeLimit: '330',
      Record: 'false',
      MachineDetection: 'Enable',
      AsyncAmd: 'true',
      AsyncAmdStatusCallback: req.amdUrl,
      AsyncAmdStatusCallbackMethod: 'POST',
    });
    expect(call.params).not.toHaveProperty('Url');
    expect(call.params).not.toHaveProperty('SendDigits');
  });

  it('leaves the machine detection fields out when it is off', async () => {
    await live().placeCall(request({ detectAnsweringMachine: false }));
    const { params } = await carrier.nextCall();
    for (const field of ['MachineDetection', 'AsyncAmd', 'AsyncAmdStatusCallback', 'AsyncAmdStatusCallbackMethod', 'SendDigits']) {
      expect(params).not.toHaveProperty(field);
    }
  });

  it('keeps the ring time and the call length within what Twilio accepts', async () => {
    await live().placeCall(request({ ringTimeoutSeconds: 9999, maxSeconds: 59.2 }));
    await live().placeCall(request({ ringTimeoutSeconds: 0 }));
    expect((await carrier.nextCall()).params).toMatchObject({ Timeout: '600', TimeLimit: '90' });
    expect((await carrier.nextCall()).params).toMatchObject({ Timeout: '1' });
  });

  it('puts the stream, the token and the call id in inline TwiML that hangs up after the stream', async () => {
    const req = request();
    await live().placeCall(req);
    const call = await carrier.nextCall();
    expect(call.twiml).toBe(
      `<Response><Connect><Stream url="${req.streamUrl}"><Parameter name="token" value="${req.token}"/><Parameter name="callId" value="call_abc123"/></Stream></Connect><Hangup/></Response>`,
    );
    expect(call.streamUrl).toBe(req.streamUrl);
    expect(call.streamParameters).toEqual({ token: req.token, callId: 'call_abc123' });
    expect(call.streamUrl).not.toContain('?');
  });

  it('escapes XML in attribute values', async () => {
    const token = `a&b<c>d"e'f\tg`;
    await live().placeCall(request({ token, callId: 'x"y', streamUrl: 'wss://botdesk.example.com/s?a=1&b=2' }));
    const call = await carrier.nextCall();
    expect(call.twiml).toContain('value="a&amp;b&lt;c&gt;d&quot;e&apos;f&#9;g"');
    expect(call.twiml).toContain('url="wss://botdesk.example.com/s?a=1&amp;b=2"');
    expect(call.twiml).not.toMatch(/[<>]"|"[^ />]*"[^ />]/);
    // Read back by the fake's own XML parser: what Twilio would hand to the stream.
    expect(call.streamParameters).toEqual({ token, callId: 'x"y' });
    expect(call.streamUrl).toBe('wss://botdesk.example.com/s?a=1&b=2');
  });

  it('refuses TwiML over the 4000 characters Twilio allows, without calling Twilio', async () => {
    const error = await failure(live().placeCall(request({ token: 'x'.repeat(4000) })));
    expect(error).toMatchObject({ code: 'bad_request', status: 400 });
    expect(carrier.calls).toHaveLength(0);
  });

  it('refuses an API base that would send credentials in the clear', () => {
    expect(() => provider({ apiBase: 'http://api.twilio.com' })).toThrow(BotdeskError);
    expect(() => provider({ apiBase: 'not a url' })).toThrow(BotdeskError);
    expect(() => provider({ apiBase: 'https://api.twilio.com/' })).not.toThrow();
    expect(() => provider({ apiBase: 'http://localhost:9' })).not.toThrow();
  });

  it('sends one authenticated form POST to the right URL and never follows a redirect', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const stub = provider({
      apiBase: 'https://api.twilio.com/',
      fetch: async (url, init) => {
        seen.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ sid: CALL_SID, status: 'queued' }), { status: 201 });
      },
    });
    await expect(stub.placeCall(request())).resolves.toEqual({ providerCallId: CALL_SID });
    await stub.hangup(CALL_SID);
    expect(seen.map((entry) => entry.url)).toEqual([
      `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Calls.json`,
      `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Calls/${CALL_SID}.json`,
    ]);
    for (const { init } of seen) {
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.headers).toMatchObject({
        authorization: `Basic ${Buffer.from(`${ACCOUNT_SID}:${TOKEN}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      });
    }
    expect(new URLSearchParams(String(seen[1]?.init.body)).get('Status')).toBe('completed');
    expect(String(seen[0]?.init.body)).toContain('To=%2B15555550123');
  });

  it('is refused with a clear error when the credentials are wrong, without leaking them', async () => {
    const error = await failure(live({ authToken: new Secret('a-wrong-auth-token') }).placeCall(request()));
    expect(carrier.rejectedRequests).toBe(1);
    expect(error).toMatchObject({ code: 'internal', status: 502, message: "The hub's carrier credentials were rejected" });
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('a-wrong-auth-token');
  });

  it('maps Twilio failures to BotDesk errors', async () => {
    carrier.failNextCreate(429, 20429, 'Too many requests');
    expect(await failure(live().placeCall(request()))).toMatchObject({ code: 'rate_limited', status: 429 });

    carrier.failNextCreate(503, 20503, 'Service unavailable');
    expect(await failure(live().placeCall(request()))).toMatchObject({ code: 'internal', status: 502, message: 'The phone carrier is unavailable' });

    carrier.failNextCreate(500, 20500, 'Oops');
    expect(await failure(live().placeCall(request()))).toMatchObject({ code: 'internal', status: 502, message: 'The phone carrier is unavailable' });

    carrier.failNextCreate(403, 20003, 'Permission denied');
    expect(await failure(live().placeCall(request()))).toMatchObject({ code: 'internal', status: 502, message: "The hub's carrier credentials were rejected" });

    carrier.failNextCreate(400, 21211, "The 'To' number is not a valid phone number.");
    const refused = await failure(live().placeCall(request()));
    expect(refused).toMatchObject({ code: 'policy_denied', status: 422, details: { carrierCode: 21211 } });
    expect(refused.message).toContain("The 'To' number is not a valid phone number.");
    // Only the one request that failed was affected.
    await expect(live().placeCall(request())).resolves.toBeDefined();
  });

  it('marks the failures after which the call may exist anyway, and only those', async () => {
    const unclear = async (): Promise<boolean> => callMayExist(await failure(live().placeCall(request())));
    // The carrier answered with a server error, or not at all, or with something unusable: it may have placed the call.
    for (const status of [500, 503]) {
      carrier.failNextCreate(status, 20500, 'Oops');
      expect(await unclear()).toBe(true);
    }
    expect(callMayExist(await failure(provider({ fetch: async () => Promise.reject(new TypeError('fetch failed')) }).placeCall(request())))).toBe(true);
    expect(callMayExist(await failure(provider({ fetch: async () => new Response('<html>hello</html>', { status: 200 }) }).placeCall(request())))).toBe(true);
    // The carrier said no: nothing was placed.
    for (const [status, code] of [[429, 20429], [403, 20003], [400, 21211]] as const) {
      carrier.failNextCreate(status, code, 'No');
      expect(await unclear()).toBe(false);
    }
    expect(callMayExist(await failure(live({ authToken: new Secret('a-wrong-auth-token') }).placeCall(request())))).toBe(false);
  });

  it('scrubs phone numbers and the per-call token out of what Twilio says, and caps its length', async () => {
    carrier.failNextCreate(400, 21211, `The 'To' number ${TO} is not valid; was ${FROM} and +15555550177 (token ${request().token}) ok`);
    const error = await failure(live().placeCall(request()));
    expect(error.message).toContain('[number]');
    expect(error.message).toContain('[redacted]');
    for (const secret of [TO, FROM, '+15555550177', request().token]) expect(error.message).not.toContain(secret);

    carrier.failNextCreate(400, 21000, 'x'.repeat(500));
    const long = await failure(live().placeCall(request()));
    expect(long.message).toBe(`The phone carrier refused the call: ${'x'.repeat(200)}`);

    carrier.failNextCreate(400, 21000, '');
    expect((await failure(live().placeCall(request()))).message).toBe('The phone carrier refused the call');
  });

  it('reports an unreachable carrier, a timeout and a nonsense answer as unavailable', async () => {
    const unavailable = { code: 'internal', status: 502, message: 'The phone carrier is unavailable' };
    expect(await failure(provider({ fetch: async () => Promise.reject(new TypeError('fetch failed')) }).placeCall(request()))).toMatchObject(unavailable);
    const timedOut = provider({ fetch: async () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')) });
    expect(await failure(timedOut.placeCall(request()))).toMatchObject(unavailable);
    expect(await failure(timedOut.hangup(CALL_SID))).toMatchObject(unavailable);

    const garbled = provider({ fetch: async () => new Response('<html>hello</html>', { status: 200 }) });
    expect(await failure(garbled.placeCall(request()))).toMatchObject({ code: 'internal', status: 502, message: 'The phone carrier returned an unexpected response' });
    const noSid = provider({ fetch: async () => new Response(JSON.stringify({ sid: '../Accounts' }), { status: 201 }) });
    expect(await failure(noSid.placeCall(request()))).toMatchObject({ code: 'internal', status: 502 });
  });

  it('treats a call that is already gone as hung up, but not other failures', async () => {
    const gone = provider({ fetch: async () => new Response(JSON.stringify({ code: 20404, message: 'not found' }), { status: 404 }) });
    await expect(gone.hangup(CALL_SID)).resolves.toBeUndefined();
    const ended = provider({ fetch: async () => new Response(JSON.stringify({ code: 21220, message: 'Call is not in-progress.' }), { status: 400 }) });
    await expect(ended.hangup(CALL_SID)).resolves.toBeUndefined();
    const other400 = provider({ fetch: async () => new Response(JSON.stringify({ code: 21211, message: 'bad' }), { status: 400 }) });
    expect(await failure(other400.hangup(CALL_SID))).toMatchObject({ code: 'policy_denied' });
    const down = provider({ fetch: async () => new Response('', { status: 502 }) });
    expect(await failure(down.hangup(CALL_SID))).toMatchObject({ code: 'internal', status: 502 });
    expect(await failure(live({ authToken: new Secret('nope-nope-nope') }).hangup(CALL_SID))).toMatchObject({ message: "The hub's carrier credentials were rejected" });
    // The fake carrier ends and forgets calls like Twilio does: 404 for a sid it never had.
    await expect(live().hangup(`CA${'0'.repeat(32)}`)).resolves.toBeUndefined();
  });

  it('only builds a URL from something that looks like a call id', async () => {
    let called = false;
    const p = provider({
      fetch: async () => {
        called = true;
        return new Response('{}');
      },
    });
    for (const bad of ['', 'CA123', '../Accounts/x', `${CALL_SID}/Recordings`, `CA${'g'.repeat(32)}`]) {
      expect(await failure(p.hangup(bad))).toMatchObject({ code: 'bad_request' });
    }
    expect(called).toBe(false);
  });
});

// -- the media stream --------------------------------------------------------------------------------------------------

interface Events {
  starts: { streamId: string; parameters: Record<string, string> }[];
  audio: Buffer[];
  marks: string[];
  digits: string[];
  errors: Error[];
  stops: number;
}

function makeHandlers(options: { accept?: boolean; throwIn?: 'start' | 'audio' } = {}): { events: Events; handlers: CarrierStreamHandlers } {
  const events: Events = { starts: [], audio: [], marks: [], digits: [], errors: [], stops: 0 };
  return {
    events,
    handlers: {
      onStart: (info) => {
        events.starts.push(info);
        if (options.throwIn === 'start') throw new Error('start failed');
        return options.accept ?? true;
      },
      onAudio: (payload) => {
        events.audio.push(payload);
        if (options.throwIn === 'audio') throw new Error('audio failed');
      },
      onMark: (name) => events.marks.push(name),
      onDigit: (digit) => events.digits.push(digit),
      onStop: () => {
        events.stops += 1;
      },
      onError: (error) => events.errors.push(error),
    },
  };
}

const START = { event: 'start', start: { streamSid: 'MZ00000000000000000000000000000001', callSid: CALL_SID, customParameters: { token: 'tok', callId: 'call_abc123' } } };

async function streamRig(options: Parameters<typeof makeHandlers>[0] = {}) {
  const { events, handlers } = makeHandlers(options);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  let serverSocket: WebSocket | undefined;
  let stream: CarrierStream | undefined;
  server.once('connection', (socket) => {
    serverSocket = socket;
    stream = provider().openStream(socket, handlers);
  });
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const received: Record<string, unknown>[] = [];
  client.on('message', (data) => received.push(JSON.parse(data.toString()) as Record<string, unknown>));
  const closed = new Promise<{ code: number }>((resolve) => client.once('close', (code) => resolve({ code })));
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });
  await until(() => stream !== undefined, 'the stream');
  return {
    events,
    received,
    closed,
    client,
    stream: stream as CarrierStream,
    serverSocket: serverSocket as WebSocket,
    send: (message: unknown) => client.send(typeof message === 'string' ? message : JSON.stringify(message)),
    async stop() {
      client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('openStream', () => {
  let rig: Awaited<ReturnType<typeof streamRig>> | undefined;
  afterEach(async () => {
    await rig?.stop();
    rig = undefined;
  });

  it('is mu-law at 8 kHz', async () => {
    rig = await streamRig();
    expect(rig.stream.format).toEqual({ encoding: 'mulaw', sampleRate: 8000 });
    expect(provider().audioFormat).toEqual({ encoding: 'mulaw', sampleRate: 8000 });
    expect(provider().kind).toBe('twilio');
  });

  it('hands the stream id and custom parameters to onStart, then forwards audio, marks, digits and stop', async () => {
    rig = await streamRig();
    rig.send({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    expect(rig.events.starts[0]).toEqual({ streamId: START.start.streamSid, parameters: { token: 'tok', callId: 'call_abc123' } });

    rig.send({ event: 'media', media: { track: 'inbound', chunk: '1', timestamp: '5', payload: Buffer.from([1, 2, 3]).toString('base64') } });
    rig.send({ event: 'media', media: { track: 'outbound', payload: Buffer.from([9, 9]).toString('base64') } });
    rig.send({ event: 'media', media: { payload: Buffer.from([4]).toString('base64') } });
    rig.send({ event: 'mark', mark: { name: 'm1' } });
    rig.send({ event: 'dtmf', dtmf: { track: 'inbound', digit: '5' } });
    rig.send({ event: 'dtmf', dtmf: { digit: '#' } });
    rig.send({ event: 'dtmf', dtmf: { digit: 'x' } });
    rig.send({ event: 'dtmf', dtmf: { digit: '12' } });
    await until(() => rig!.events.digits.length === 2 && rig!.events.marks.length === 1 && rig!.events.audio.length === 2, 'frames');
    expect(rig.events.audio).toEqual([Buffer.from([1, 2, 3]), Buffer.from([4])]);
    expect(rig.events.marks).toEqual(['m1']);
    expect(rig.events.digits).toEqual(['5', '#']);

    rig.send({ event: 'stop', stop: { callSid: CALL_SID } });
    expect((await rig.closed).code).toBe(1000);
    expect(rig.events.stops).toBe(1);
    expect(rig.events.errors).toEqual([]);
  });

  it('reports one stop however the stream ends', async () => {
    rig = await streamRig();
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.send({ event: 'stop' });
    rig.send({ event: 'stop' });
    rig.client.close(1000);
    await rig.closed;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.events.stops).toBe(1);
  });

  it('reports a stop when the carrier just drops the socket', async () => {
    rig = await streamRig();
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.client.terminate();
    await until(() => rig!.events.stops === 1, 'stop');
    expect(rig.events.errors).toEqual([]);
  });

  it('closes a refused stream with 1008 and ignores everything after, stop included', async () => {
    rig = await streamRig({ accept: false });
    rig.send(START);
    expect((await rig.closed).code).toBe(1008);
    expect(rig.events.starts).toHaveLength(1);
    // A refused socket is not a stream of the call: nothing about it may reach the call.
    expect(rig.events.stops).toBe(0);
    expect(rig.events.audio).toEqual([]);
    expect(rig.events.errors).toEqual([]);
  });

  it('ignores frames after a refusal even when they arrive in the same burst', async () => {
    rig = await streamRig({ accept: false });
    rig.send(START);
    rig.send({ event: 'media', media: { payload: 'AQID' } });
    rig.send({ event: 'mark', mark: { name: 'late' } });
    await rig.closed;
    expect(rig.events.audio).toEqual([]);
    expect(rig.events.marks).toEqual([]);
  });

  it('counts a throwing onStart as a refusal and reports the error', async () => {
    rig = await streamRig({ throwIn: 'start' });
    rig.send(START);
    expect((await rig.closed).code).toBe(1008);
    expect(rig.events.errors.map((error) => error.message)).toEqual(['start failed']);
    expect(rig.events.stops).toBe(0);
  });

  it('does not report a stop for a socket that never started', async () => {
    rig = await streamRig();
    rig.send({ event: 'connected' });
    rig.client.close(1000);
    await rig.closed;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.events.stops).toBe(0);
    expect(rig.events.starts).toEqual([]);
  });

  it('takes only the first start', async () => {
    rig = await streamRig();
    rig.send(START);
    rig.send({ ...START, start: { ...START.start, customParameters: { token: 'other' } } });
    await until(() => rig!.events.starts.length >= 1, 'start');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.events.starts).toHaveLength(1);
    expect(rig.events.starts[0]?.parameters).toEqual({ token: 'tok', callId: 'call_abc123' });
  });

  it('keeps only string custom parameters and falls back to the top-level stream id', async () => {
    rig = await streamRig();
    rig.send({ event: 'start', streamSid: 'MZtop', start: { customParameters: { a: 'x', b: 2, c: null, d: ['y'] } } });
    await until(() => rig!.events.starts.length === 1, 'start');
    expect(rig.events.starts[0]).toEqual({ streamId: 'MZtop', parameters: { a: 'x' } });
  });

  it('ignores malformed frames and unknown events without throwing', async () => {
    rig = await streamRig();
    for (const junk of ['not json', '[]', 'null', '42', '{}', '{"event":42}', '{"event":"unknown"}', '{"event":"media"}', '{"event":"media","media":{"payload":5}}', '{"event":"start"}', '{"event":"start","start":{"streamSid":""}}']) {
      rig.send(junk);
    }
    rig.client.send(Buffer.from([1, 2, 3]), { binary: true });
    // A start that is valid after all of that still works.
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.send({ event: 'media', media: { payload: '' } });
    rig.send({ event: 'media', media: { payload: 'AQ==' } });
    await until(() => rig!.events.audio.length === 1, 'audio');
    expect(rig.events.errors).toEqual([]);
    expect(rig.events.audio).toEqual([Buffer.from([1])]);
  });

  it('does not take media before the stream was accepted', async () => {
    rig = await streamRig();
    rig.send({ event: 'media', media: { payload: 'AQID' } });
    rig.send({ event: 'mark', mark: { name: 'early' } });
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    expect(rig.events.audio).toEqual([]);
    expect(rig.events.marks).toEqual([]);
  });

  it('closes with 1009 on a frame over 64 KB, before or after the start', async () => {
    rig = await streamRig();
    rig.send({ event: 'media', media: { payload: 'A'.repeat(70_000) } });
    expect((await rig.closed).code).toBe(1009);
    expect(rig.events.stops).toBe(0);
    await rig.stop();

    rig = await streamRig();
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.send({ event: 'media', media: { payload: 'A'.repeat(70_000) } });
    expect((await rig.closed).code).toBe(1009);
    expect(rig.events.audio).toEqual([]);
    await until(() => rig!.events.stops === 1, 'stop');
  });

  it('reports socket errors of an accepted stream through onError, not those of a stranger', async () => {
    rig = await streamRig();
    rig.serverSocket.emit('error', new Error('before the start'));
    expect(rig.events.errors).toEqual([]);
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.serverSocket.emit('error', new Error('boom'));
    expect(rig.events.errors.map((error) => error.message)).toEqual(['boom']);
  });

  it('turns an exception in a handler into an onError and keeps going', async () => {
    rig = await streamRig({ throwIn: 'audio' });
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.send({ event: 'media', media: { payload: 'AQ==' } });
    rig.send({ event: 'mark', mark: { name: 'after' } });
    await until(() => rig!.events.marks.length === 1, 'mark');
    expect(rig.events.errors.map((error) => error.message)).toEqual(['audio failed']);
  });

  it('speaks Twilio\'s protocol toward the carrier, stamped with the stream id', async () => {
    rig = await streamRig();
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.stream.sendAudio(Buffer.from([1, 2, 3, 4]));
    rig.stream.sendMark('a1');
    rig.stream.clearAudio();
    rig.stream.sendDigits('1w2W#abCD*');
    rig.stream.sendAudio(Buffer.alloc(0));
    await until(() => rig!.received.length === 4, 'messages');
    const sid = START.start.streamSid;
    expect(rig.received).toEqual([
      { event: 'media', streamSid: sid, media: { payload: 'AQIDBA==' } },
      { event: 'mark', streamSid: sid, mark: { name: 'a1' } },
      { event: 'clear', streamSid: sid },
      { event: 'dtmf', streamSid: sid, dtmf: { digits: '1w2W#ABCD*' } },
    ]);
  });

  it('refuses touch tones Twilio would not play, and sends nothing for them', async () => {
    rig = await streamRig();
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    for (const bad of ['', 'x', '12 3', 'E', 'e', '1,2', '12\n', '1'.repeat(33)]) {
      expect(() => rig!.stream.sendDigits(bad), JSON.stringify(bad)).toThrow(BotdeskError);
    }
    try {
      rig.stream.sendDigits('?');
    } catch (error) {
      expect(error).toMatchObject({ code: 'bad_request', status: 400 });
    }
    rig.stream.sendDigits('1'.repeat(32));
    await until(() => rig!.received.length === 1, 'the one valid message');
    expect(rig.received).toHaveLength(1);
  });

  it('drops outbound messages until the start has arrived, and after the stream is over', async () => {
    rig = await streamRig();
    rig.stream.sendAudio(Buffer.from([1]));
    rig.stream.sendMark('too-early');
    rig.stream.clearAudio();
    rig.stream.sendDigits('1');
    expect(() => rig!.stream.sendDigits('nope')).toThrow(BotdeskError);
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.send({ event: 'stop' });
    await rig.closed;
    rig.stream.sendAudio(Buffer.from([2]));
    rig.stream.sendMark('too-late');
    expect(rig.received).toEqual([]);
  });

  it('close() closes with 1000, reports one stop and drops later sends', async () => {
    rig = await streamRig();
    rig.send(START);
    await until(() => rig!.events.starts.length === 1, 'start');
    rig.stream.close();
    rig.stream.close();
    expect((await rig.closed).code).toBe(1000);
    rig.stream.sendMark('late');
    await until(() => rig!.events.stops === 1, 'stop');
    expect(rig.received).toEqual([]);
  });
});

// -- the whole path: the fake carrier calling a small hub ----------------------------------------------------------------

interface HubLog {
  webhooks: { kind: string; callId: string; accepted: boolean; event: ProviderEvent | undefined; params: Form }[];
  events: Events;
  stream: CarrierStream | undefined;
  /** Whether the hub accepts the streams that start. */
  acceptStreams: boolean;
}

/** What the hub's routes do with the carrier's requests, using only the provider under test. */
async function startHub(makeProvider: (baseUrl: () => string | undefined) => TwilioProvider) {
  const where: { baseUrl?: string } = {};
  const subject = makeProvider(() => where.baseUrl);
  const log: HubLog = { webhooks: [], events: makeHandlers().events, stream: undefined, acceptStreams: true };
  const handlers: CarrierStreamHandlers = {
    ...makeHandlers().handlers,
    onStart: (info) => {
      log.events.starts.push(info);
      return log.acceptStreams;
    },
    onAudio: (payload) => log.events.audio.push(payload),
    onMark: (name) => log.events.marks.push(name),
    onDigit: (digit) => log.events.digits.push(digit),
    onStop: () => {
      log.events.stops += 1;
    },
    onError: (error) => log.events.errors.push(error),
  };
  const sockets = new WebSocketServer({ noServer: true });
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const match = /^\/hooks\/telephony\/(status|amd)\/([^/]+)$/.exec(path);
    if (req.method !== 'POST' || !match) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const params: Form = {};
    for (const [name, value] of new URLSearchParams(Buffer.concat(chunks).toString('utf8'))) {
      const existing = params[name];
      params[name] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
    }
    const accepted = subject.verifyWebhook({ path, headers: req.headers, params });
    const kind = match[1] as 'status' | 'amd';
    log.webhooks.push({ kind, callId: match[2] ?? '', accepted, event: accepted ? subject.parseEvent(kind, params) : undefined, params });
    res.writeHead(accepted ? 200 : 403, { 'content-type': 'application/json' }).end('{}');
  });
  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (!/^\/hooks\/telephony\/stream\/[^/]+$/.test(path)) return void socket.destroy();
    if (!subject.verifyStream({ path, headers: req.headers })) {
      return void socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      log.stream = subject.openStream(ws, handlers);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  where.baseUrl = baseUrl;
  return {
    url: baseUrl,
    log,
    provider: subject,
    urls: (callId: string) => ({
      streamUrl: toWebSocketUrl(`${baseUrl}/hooks/telephony/stream/${callId}`),
      statusUrl: `${baseUrl}/hooks/telephony/status/${callId}`,
      amdUrl: `${baseUrl}/hooks/telephony/amd/${callId}`,
    }),
    async stop() {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('a call from placement to hang-up (fake carrier -> hub)', () => {
  let carrier: FakeCarrier;
  let hub: Awaited<ReturnType<typeof startHub>>;
  const open: FakeCarrier[] = [];

  async function setup(options: FakeCarrierOptions = {}): Promise<FakeCall> {
    carrier = await FakeCarrier.start({ authToken: TOKEN, ...options });
    open.push(carrier);
    hub = await startHub((baseUrl) =>
      provider({ accountSid: carrier.accountSid, authToken: new Secret(TOKEN), apiBase: carrier.url, publicBaseUrl: baseUrl }),
    );
    await hub.provider.placeCall(request({ callId: 'call_hub1', ...hub.urls('call_hub1') }));
    return carrier.nextCall();
  }

  afterEach(async () => {
    await hub?.stop();
    for (const fake of open.splice(0)) await fake.stop();
  });

  it('delivers signed status callbacks the provider verifies and understands', async () => {
    const call = await setup();
    await call.ring();
    await call.answer({ connectStream: false });
    await call.hangUp();
    expect(hub.log.webhooks.map((hook) => [hook.kind, hook.accepted])).toEqual([
      ['status', true],
      ['status', true],
      ['status', true],
      ['amd', true],
      ['status', true],
    ]);
    expect(hub.log.webhooks.map((hook) => hook.event)).toEqual([
      { type: 'status', providerCallId: call.sid, status: 'initiated', sequence: 0 },
      { type: 'status', providerCallId: call.sid, status: 'ringing', sequence: 1 },
      { type: 'status', providerCallId: call.sid, status: 'answered', sequence: 2 },
      { type: 'answered_by', providerCallId: call.sid, answeredBy: 'human' },
      { type: 'status', providerCallId: call.sid, status: 'completed', durationSeconds: 0, sequence: 3 },
    ]);
    expect(call.callbacks.map((callback) => callback.status)).toEqual([200, 200, 200, 200, 200]);
    const first = call.callbacks[0]?.params ?? {};
    expect(first).toMatchObject({ AccountSid: carrier.accountSid, CallSid: call.sid, CallStatus: 'initiated', From: FROM, To: TO, SequenceNumber: '0' });
    expect(first['Timestamp']).toMatch(/^\w{3}, \d{2} \w{3} \d{4} \d\d:\d\d:\d\d \+0000$/);
    expect(call.callbacks[4]?.params['CallDuration']).toBe('0');
    expect(call.callbacks[0]?.params).not.toHaveProperty('CallDuration');
  });

  it('opens the stream with the token and call id from the TwiML, then the machine verdict follows', async () => {
    const call = await setup();
    await call.ring();
    await call.answer({ answeredBy: 'machine_end_beep' });
    await until(() => hub.log.events.starts.length === 1, 'stream start');
    expect(hub.log.events.starts[0]?.parameters).toEqual({ token: request().token, callId: 'call_hub1' });
    expect(hub.log.events.starts[0]?.streamId).toBe(call.stream?.streamSid);
    expect(call.stream?.messages).toEqual([]);
    expect(hub.log.webhooks.at(-1)).toMatchObject({ kind: 'amd', accepted: true, event: { type: 'answered_by', providerCallId: call.sid, answeredBy: 'machine' } });
    expect(call.callbacks.at(-1)?.params).toEqual({ AccountSid: carrier.accountSid, AnsweredBy: 'machine_end_beep', CallSid: call.sid, MachineDetectionDuration: '1800' });
  });

  it('answers as a human by default, and not at all when AMD was not asked for', async () => {
    const call = await setup();
    await call.answer({ connectStream: false });
    expect(call.callbacks.at(-1)?.params['AnsweredBy']).toBe('human');

    await hub.provider.placeCall(request({ callId: 'call_hub2', detectAnsweringMachine: false, ...hub.urls('call_hub2') }));
    const quiet = await carrier.nextCall();
    await quiet.answer({ connectStream: false });
    expect(quiet.callbacks.map((callback) => callback.params['CallStatus'])).toEqual(['in-progress']);
  });

  it('carries audio both ways and answers marks and clears like Twilio', async () => {
    const call = await setup();
    await call.answer();
    await until(() => hub.log.events.starts.length === 1, 'stream start');
    const stream = call.stream!;

    await call.speak(100, { byte: 0x55 });
    await until(() => hub.log.events.audio.length === 5, 'inbound audio');
    expect(hub.log.events.audio.every((frame) => frame.length === 160 && frame.every((byte) => byte === 0x55))).toBe(true);

    hub.log.stream!.sendAudio(Buffer.alloc(320, 0x7f));
    hub.log.stream!.sendMark('m1');
    await stream.waitForMedia(320);
    await until(() => hub.log.events.marks.includes('m1'), 'mark echo');
    expect(stream.media).toEqual([Buffer.alloc(320, 0x7f)]);
    expect(stream.marks).toEqual(['m1']);

    stream.ackMarks = 'manual';
    hub.log.stream!.sendMark('m2');
    hub.log.stream!.sendMark('m3');
    await stream.waitFor((s) => s.marks.length === 3);
    expect(hub.log.events.marks).toEqual(['m1']);
    stream.ackMark();
    await until(() => hub.log.events.marks.includes('m2'), 'oldest mark');
    expect(hub.log.events.marks).toEqual(['m1', 'm2']);
    hub.log.stream!.clearAudio();
    await stream.waitFor((s) => s.clears === 1);
    await until(() => hub.log.events.marks.includes('m3'), 'mark echoed by the clear');
    stream.ackMark('unknown-mark');
    hub.log.stream!.sendDigits('4w2');
    await stream.waitFor((s) => s.digits.length === 1);
    expect(stream.digits).toEqual(['4w2']);
    expect(stream.messages.map((message) => message['event'])).toEqual(['media', 'mark', 'mark', 'mark', 'clear', 'dtmf']);
  });

  it('ends the call and the stream when the hub hangs up, and a second hang-up is harmless', async () => {
    const call = await setup();
    await call.answer();
    await until(() => hub.log.events.starts.length === 1, 'stream start');
    await hub.provider.hangup(call.sid);
    expect(call.hungUpByHub).toBe(true);
    expect(call.status).toBe('completed');
    expect(call.stream?.open).toBe(false);
    await until(() => hub.log.events.stops === 1, 'stop');
    expect(hub.log.webhooks.at(-1)?.event).toMatchObject({ type: 'status', status: 'completed' });
    // The call is over now: Twilio answers 400 / 21220, which counts as success.
    await expect(hub.provider.hangup(call.sid)).resolves.toBeUndefined();
    expect(carrier.rejectedRequests).toBe(0);
    expect(hub.log.webhooks.filter((hook) => hook.event?.type === 'status' && hook.event.status === 'completed')).toHaveLength(1);
  });

  it('cancels a call that is still ringing', async () => {
    const call = await setup();
    await call.ring();
    await hub.provider.hangup(call.sid);
    expect(call.status).toBe('canceled');
    expect(call.hungUpByHub).toBe(true);
    expect(hub.log.webhooks.at(-1)?.event).toMatchObject({ type: 'status', status: 'canceled' });
  });

  it('cancels a queued call without any status callback, like Twilio', async () => {
    const call = await setup();
    await hub.provider.hangup(call.sid);
    expect(call.status).toBe('canceled');
    expect(call.callbacks).toEqual([]);
  });

  it('shows the hub a callee hang-up as stop, a closed stream and a completed callback', async () => {
    const call = await setup();
    await call.answer();
    await until(() => hub.log.events.starts.length === 1, 'stream start');
    await call.hangUp();
    expect(call.hungUpByHub).toBe(false);
    expect(call.stream?.open).toBe(false);
    // The close code arrives with the close handshake, not with the `completed` callback.
    await call.stream?.waitFor((stream) => stream.closeCode !== undefined);
    expect(call.stream?.closeCode).toBe(1000);
    await until(() => hub.log.events.stops === 1, 'stop');
    expect(call.status).toBe('completed');
    expect(hub.log.webhooks.at(-1)?.event).toMatchObject({ status: 'completed' });
    await expect(call.ring()).rejects.toThrow(/already ended/);
  });

  it('reports a busy line, no answer and a failed call without ever opening a stream', async () => {
    const outcomes: [string, 'busy' | 'noAnswer' | 'fail', string][] = [
      ['call_busy', 'busy', 'busy'],
      ['call_none', 'noAnswer', 'no_answer'],
      ['call_fail', 'fail', 'failed'],
    ];
    const first = await setup();
    await first.busy();
    expect(first.status).toBe('busy');
    for (const [callId, method, mapped] of outcomes.slice(1)) {
      await hub.provider.placeCall(request({ callId, ...hub.urls(callId) }));
      const call = await carrier.nextCall();
      await call[method]();
      expect(hub.log.webhooks.at(-1)?.event).toMatchObject({ status: mapped, durationSeconds: 0 });
      expect(call.stream).toBeUndefined();
    }
    expect(hub.log.webhooks[0]?.event).toMatchObject({ status: 'busy' });
    expect(hub.log.events.starts).toEqual([]);
  });

  it('lets the carrier verify the handshake however it is signed (as is, https, https with a slash)', async () => {
    for (const streamSignatureUrl of ['as-is', 'https', 'https-trailing-slash'] as const) {
      const call = await setup({ streamSignatureUrl });
      await call.answer({ connectStream: false });
      const stream = await call.connectStream();
      await until(() => hub.log.events.starts.length === 1, `stream start (${streamSignatureUrl})`);
      expect(stream.open).toBe(true);
      expect(call.stream).toBe(stream);
      await hub.stop();
      await carrier.stop();
    }
  });

  it('refuses forged requests: callbacks and handshakes with a bad or no signature', async () => {
    const call = await setup();
    const url = hub.urls('call_hub1').statusUrl;
    const params = { CallSid: call.sid, CallStatus: 'completed' };
    expect(await call.postWebhook(url, params)).toMatchObject({ status: 200 });
    expect(await call.postWebhook(url, params, { signature: 'invalid' })).toMatchObject({ status: 403 });
    expect(await call.postWebhook(url, params, { signature: 'missing' })).toMatchObject({ status: 403 });
    expect(await call.postWebhook(url, { ...params, CallStatus: ['completed', 'busy'] })).toMatchObject({ status: 200 });
    expect(hub.log.webhooks.map((hook) => hook.accepted)).toEqual([true, false, false, true]);
    expect(call.callbacks).toEqual([]);

    await expect(call.connectStream({ signature: 'invalid' })).rejects.toMatchObject({ status: 403 });
    await expect(call.connectStream({ signature: 'missing' })).rejects.toThrow(/403/);
    expect(hub.log.events.starts).toEqual([]);
  });

  it('refuses a stream whose token is wrong or missing, and the call carries on', async () => {
    const call = await setup();
    await call.answer({ connectStream: false });
    hub.log.acceptStreams = false;
    for (const token of ['not-the-token', null]) {
      const rogue = await call.connectStream({ token });
      await rogue.waitFor((s) => s.closeCode !== undefined);
      expect(rogue.closeCode).toBe(1008);
    }
    expect(hub.log.events.starts.map((start) => start.parameters['token'])).toEqual(['not-the-token', undefined]);
    // The hub never saw these as streams of the call, and neither did the carrier.
    expect(hub.log.events.stops).toBe(0);
    expect(call.stream).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(call.status).toBe('in-progress');
  });

  it('falls through to <Hangup/> when the hub closes the stream and never hangs up', async () => {
    const call = await setup();
    await call.answer();
    await until(() => hub.log.events.starts.length === 1, 'stream start');
    hub.log.stream!.close();
    await until(() => call.status === 'completed', 'the call to end');
    expect(call.hungUpByHub).toBe(false);
    await until(() => hub.log.webhooks.at(-1)?.event?.type === 'status' && (hub.log.webhooks.at(-1)?.event as { status: string }).status === 'completed', 'completed callback');
  });

  it('closes the streams of every call when the carrier stops', async () => {
    const call = await setup();
    await call.answer();
    await until(() => hub.log.events.starts.length === 1, 'stream start');
    await carrier.stop();
    await until(() => hub.log.events.stops === 1, 'stop');
    expect(call.stream?.open).toBe(false);
  });
});

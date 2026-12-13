#!/usr/bin/env node
/**
 * Live check of the phone-call endpoints of a DEPLOYED hub (docs/VOICE-CALLS.md, "Check the endpoints"). It places no call,
 * needs no sign-in and costs nothing.
 *
 *   node scripts/live-voice-check.mjs https://<hub-host>
 *       Reachability and signature enforcement: the carrier endpoints must be reachable through the ingress without a
 *       sign-in (AUTH_EXCLUDED_PATHS covers /hooks/*) and must refuse anything the carrier did not sign.
 *
 *   TWILIO_AUTH_TOKEN=<token> node scripts/live-voice-check.mjs https://<hub-host> --hold-seconds 330
 *       Also opens a WebSocket to /hooks/telephony/selftest, signed the way Twilio signs a Media Stream handshake, and keeps
 *       it open while it exchanges a small message every 15 seconds. This is the check that the Container Apps ingress keeps
 *       a long-lived WebSocket open: a phone call on hold can last five minutes, longer than the ingress's 240 second request
 *       timeout. The URL must be exactly the hub's PUBLIC_BASE_URL.
 *
 * The auth token is read from the environment, used only to compute the signature, and never printed.
 * Exits non-zero when a check fails.
 */
import { createHmac } from 'node:crypto';
import WebSocket from 'ws';

const argv = process.argv.slice(2);
const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const base = argv.find((a) => /^https?:\/\//i.test(a))?.replace(/\/+$/, '');
const holdSeconds = Number(flag('--hold-seconds', '0'));
const token = process.env.TWILIO_AUTH_TOKEN;

if (!base || !Number.isFinite(holdSeconds) || holdSeconds < 0) {
  console.error('Usage: node scripts/live-voice-check.mjs https://<hub-host> [--hold-seconds 330]   (TWILIO_AUTH_TOKEN in the environment for the signed check)');
  process.exit(2);
}
if (!/^https:\/\//i.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(base)) {
  console.error('Refusing to run against a cleartext address: use the https URL of the hub.');
  process.exit(2);
}

let failed = 0;
const pass = (what) => console.log(`  ok    ${what}`);
const fail = (what, why) => {
  failed += 1;
  console.log(`  FAIL  ${what}${why ? `: ${why}` : ''}`);
};
const info = (what) => console.log(`  info  ${what}`);

/** Twilio's signature: base64(HMAC-SHA1(authToken, url + sorted POST fields)). A WebSocket handshake has no fields. */
const sign = (url) => createHmac('sha1', token).update(url, 'utf8').digest('base64');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const wsUrl = (path) => `${base.replace(/^http/i, 'ws')}${path}`;

/** Opens a WebSocket and reports either the HTTP status that refused the upgrade or that it opened. */
function handshake(path, headers = {}) {
  return new Promise((resolve) => {
    const socket = new WebSocket(wsUrl(path), { headers, handshakeTimeout: 20_000 });
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    });
    socket.on('open', () => resolve({ socket }));
    socket.on('error', (error) => resolve({ error: error.message }));
  });
}

async function main() {
  console.log(`Phone-call endpoints of ${base}`);

  try {
    const health = await fetch(`${base}/api/health`);
    if (health.ok) pass('GET /api/health answers (the hub is up and the ingress reaches it)');
    else fail('GET /api/health', `HTTP ${health.status}`);
  } catch (error) {
    fail('GET /api/health', error.message);
    return;
  }

  // The carrier's endpoints are outside the sign-in: an unsigned call is refused by the hub itself (403), never redirected.
  const hook = await fetch(`${base}/hooks/telephony/status/call_check`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'CallSid=CA00000000000000000000000000000000&CallStatus=completed',
  }).catch((error) => ({ status: 0, error: error.message }));
  if (hook.status === 403) pass('an unsigned status callback is refused with 403 by the hub');
  else if (hook.status === 404) info('POST /hooks/telephony/status answers 404: phone calls are turned off on this hub (VOICE_CALLS_ENABLED) or not fully configured');
  else if (hook.status === 401 || (hook.status >= 300 && hook.status < 400)) {
    fail('an unsigned status callback', `HTTP ${hook.status}: the sign-in is intercepting /hooks/*. Put /hooks/* in AUTH_EXCLUDED_PATHS (scripts/postprovision.ps1 does by default).`);
  } else fail('an unsigned status callback', hook.error ?? `HTTP ${hook.status}`);

  const unsigned = await handshake('/hooks/telephony/stream/call_check');
  if (unsigned.status === 403) pass('an unsigned media-stream handshake is refused with 403');
  else if (unsigned.status === 404) info('the media-stream endpoint answers 404: phone calls are off on this hub');
  else if (unsigned.socket) {
    unsigned.socket.close();
    fail('an unsigned media-stream handshake', 'the upgrade was accepted without a signature');
  } else fail('an unsigned media-stream handshake', unsigned.error ?? `HTTP ${unsigned.status}`);

  const forged = await handshake('/hooks/telephony/stream/call_check', { 'x-twilio-signature': createHmac('sha1', 'not-the-token').update('x').digest('base64') });
  if (forged.status === 403) pass('a forged signature is refused with 403');
  else if (forged.status === 404) info('a forged signature got 404: phone calls are off on this hub');
  else if (forged.socket) {
    forged.socket.close();
    fail('a forged signature', 'the upgrade was accepted');
  } else fail('a forged signature', forged.error ?? `HTTP ${forged.status}`);

  if (!token) {
    info('TWILIO_AUTH_TOKEN is not set: skipping the signed long-lived WebSocket check');
    return;
  }

  console.log(`Signed self-test WebSocket (kept open ${holdSeconds > 0 ? `${holdSeconds} s` : 'briefly'})`);
  const path = '/hooks/telephony/selftest';
  const opened = await handshake(path, { 'x-twilio-signature': sign(`${base}${path}`) });
  if (!opened.socket) {
    if (opened.status === 403) fail('the signed self-test handshake', '403: the signature did not match. The URL given here must be exactly the hub\'s PUBLIC_BASE_URL, and TWILIO_AUTH_TOKEN the one the hub uses.');
    else if (opened.status === 404) info('the self-test endpoint answers 404: phone calls are off on this hub');
    else fail('the signed self-test handshake', opened.error ?? `HTTP ${opened.status}`);
    return;
  }
  const socket = opened.socket;
  pass('the signed self-test handshake was accepted through the ingress');

  const started = Date.now();
  let closed;
  let echoes = 0;
  socket.on('close', (code, reason) => {
    closed = { code, reason: reason.toString('utf8').slice(0, 80) };
  });
  socket.on('message', () => {
    echoes += 1;
  });
  let sent = 0;
  const send = () => {
    if (socket.readyState === WebSocket.OPEN) {
      sent += 1;
      socket.send(`self-test ${sent}`);
    }
  };
  send();
  const until = started + holdSeconds * 1000;
  while (Date.now() < until && !closed) {
    await sleep(Math.min(15_000, Math.max(100, until - Date.now())));
    send();
  }
  await sleep(500);
  const seconds = Math.round((Date.now() - started) / 1000);
  if (closed) fail(`the WebSocket stayed open for ${holdSeconds} s`, `closed after ${seconds} s (code ${closed.code}${closed.reason ? `, ${closed.reason}` : ''}). Something in the path closes long-lived WebSockets; see docs/VOICE-CALLS.md (Troubleshooting).`);
  else {
    pass(`the WebSocket stayed open for ${seconds} s`);
    socket.close(1000);
  }
  if (echoes >= Math.max(1, sent - 1)) pass(`the hub answered ${echoes} of ${sent} messages`);
  else fail('messages over the open WebSocket', `${echoes} answers to ${sent} messages`);
}

await main();
console.log(failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);

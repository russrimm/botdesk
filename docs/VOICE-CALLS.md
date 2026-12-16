# Phone calls: Bots that call a business for you

BotDesk Bots can place outbound phone calls the way Grok Bot does. The Bot dials a business, talks through a speech-to-speech model in near real time, copes with hold music, phone menus (touch tones) and transfers, shows you a live transcript, asks you for a missing fact or an approval in the middle of the call, and reports back when it ends. The call bridge runs inside the hub (Azure Container Apps), the voice model runs on Microsoft Foundry, and the phone line comes from a carrier (Twilio first).

> **Status: implemented behind a flag, off by default, and verified against fakes plus one probe of the model path.** `VOICE_CALLS_ENABLED` defaults to false and every user's "Phone calls" setting defaults to off. **No call has been placed through a real carrier or a real phone.** Section 11 lists what is built, what is not, and what is unverified.

| Level | What | How it was checked |
|---|---|---|
| **Verified by automated tests against fakes** | The whole bridge: dial policy (E.164, country allow-list, deny list, caps), approvals and their fingerprint, the AI disclosure going first, hold and silence handling, answering-machine hang-up, the limits, shutdown, the webhook and stream security checks, the follow-up run, audit entries and the UI | `FakeCarrier` speaks Twilio's REST API, signed webhooks and Media Streams protocol; `FakeRealtimeServer` speaks the Realtime protocol. Both run on loopback (`src/hub/src/telephony/testing.ts`) and run in `npm test` |
| **Verified only from documentation** (read on 2026-12-11; URLs in section 15) | Twilio's signature rules and Media Streams messages (including `dtmf` in both directions), the Twilio Calls API parameters, the Realtime endpoint, handshake and session shape, the `audio/pcmu` and `audio/pcm` formats, what the `Cognitive Services OpenAI User` role allows | Documentation; the role definition was read with `az role definition list` |
| **Verified live, model path only** (2026-12-13) | The realtime model with the hub's own client, from a laptop: the Entra scope on the `openai.azure.com` host, `audio/pcmu`, the AI disclosure word for word with first audio about half a second after the request, transcription of the other party, the `end_call` tool, barge-in and per-response token usage. No carrier, no phone, and an admin token rather than `id-hub` | A probe run by the go-live session against the deployment in section 6.2 (reported; the log is not kept in the repository) |
| **Not verified live** | Anything against real Twilio, MAI Realtime 1 or a real phone. The hub itself calling the realtime deployment with `id-hub`'s managed identity. Azure Container Apps ingress holding a WebSocket open past 240 seconds. Whether the realtime path is served on the `cognitiveservices.azure.com` host (the probe used `openai.azure.com`). Answering-machine detection accuracy. Hold detection quality. The cost estimate against a real bill | Nothing: these need a live run (section 6.9) |

The first live call goes only to Russ's own phone number, and only after the Twilio account and number are ready (a realtime model has existed since 2026-12-13) and the data-flow note in section 9 has been shown to him.

## 1. What it does, and how it compares to Grok Bot

You ask a Bot for a call ("call the dentist and move my appointment to next week"). The Bot uses its `phone_call` tool with a number, a purpose, the facts the voice assistant may share and anything it may agree to without asking you. The hub checks the request against your phone settings and its own limits, then shows you an approval card: the number, the purpose, every fact that may be shared, the limits and the estimated maximum cost. After you allow it, the hub places the call. You watch the transcript in the chat, can answer a question the assistant asks, and can hang up at any time. When the call ends the Bot gets the outcome, a summary and the transcript, and reports back.

Grok Bot's behavior below is taken from a magazine article that reviewed Grok's terms and demos (The GenAI Magazine, 2026-11-04). BotDesk's authors did not read those terms themselves, and nobody here placed a Grok Bot call. Status: ✅ the behavior is code and is tested against fakes; 🟡 it also depends on live Twilio or live model behavior that has not been run; 🗺 not built.

| Capability | Grok Bot (as reported) | BotDesk | Status |
|---|---|---|---|
| Dials a business for you | Yes; the demos call US businesses | The `phone_call` tool places a Twilio call. Destinations are limited to a country allow-list (default +1 United States and Canada) | 🟡 |
| Waits on hold | Yes | The voice model is told to stay silent on hold music and recordings. The hub detects hold phrases, marks the call `on_hold`, and ends it after the maximum hold time (default 300 s) or 90 s of silence. No "call back later", and audio still streams to the model while on hold (section 5) | 🟡 |
| Presses menu keys | Yes | The model's `send_dtmf` tool sends a `dtmf` message on the Media Stream | 🟡 |
| Is transferred | Yes | The call stays on the same stream through a transfer on the other side. The model is told to say again that it is an AI calling for the owner after a transfer | 🟡 |
| Live transcript | Yes | Both sides stream into the chat as `call.transcript` events. The other party's side needs a transcription deployment (`VOICE_TRANSCRIPTION_DEPLOYMENT`) | 🟡 |
| Asks the owner in the middle of the call | Yes | The `ask_owner` tool puts a question on the call card and notifies you; the answer reaches the model within 90 s, or the model is told you did not answer | 🟡 |
| Stops before commitments | Shown in the demos | A rule in the model's instructions, plus an `authorized` list in the approved brief: anything else goes through `ask_owner` first. Whether a model keeps the rule is not verified | 🟡 |
| Says it is a virtual assistant | The terms say calls identify as made by a virtual assistant on the customer's behalf and must keep that disclosure | The hub makes the first thing said on every answered call "Hello, this is an AI assistant calling on behalf of `<owner>`. This call is being transcribed." and no Bot instruction or setting can remove it (section 4) | 🟡 |
| Prohibited uses | The terms prohibit marketing or mass calls, impersonation, harassment, fraud and emergency-service use, and require the caller to have the recipient's permissions and consents | BotDesk adopts the same rules. Code enforces what it can (emergency numbers and short codes are refused, one live call per user, 10 calls a day, every call approved); the rest is the owner's responsibility (section 10) | ✅ for the code, owner for the rest |
| Recording | The terms say calls may be recorded | No recording by default: the call is created with `Record=false`, no audio is stored, and the disclosure says the call is transcribed. The transcript is kept 30 days | ✅ |
| Per-call price | Not published; the article found no calling-specific rate | An estimated maximum cost on every approval card, and a daily spend cap (section 8) | ✅ |
| Inbound calls, SMS | Not covered by the article | 🗺 Not built. Outbound only | 🗺 |

## 2. Architecture

### 2.1 Components

```mermaid
flowchart LR
    owner(["Owner<br/>PWA"])

    subgraph azure["Azure (rg-botdesk-dev)"]
        subgraph hub["Hub (Container Apps, one replica)"]
            bot["Bot runtime<br/>phone_call tool"]
            svc["Telephony service<br/>policy, approvals, limits, kill switch"]
            sess["Call session<br/>audio bridge, hold and silence timers"]
        end
        cosmos[("Cosmos DB<br/>call records and transcripts<br/>30-day TTL")]
        kv[("Key Vault<br/>twilio-auth-token")]
        foundry["Foundry (Azure OpenAI)<br/>realtime deployment<br/>and transcription deployment"]
    end

    twilio["Twilio<br/>Programmable Voice"]
    biz(["Business phone<br/>(telephone network)"])

    owner -->|"asks, approves, watches, hangs up"| hub
    bot --> svc
    svc --> sess
    svc -->|"REST: create call with inline TwiML"| twilio
    twilio -->|"signed status and answering-machine webhooks"| svc
    twilio <-->|"Media Stream WebSocket, 8 kHz mu-law"| sess
    sess <-->|"Realtime WebSocket, Entra token"| foundry
    twilio <-->|"the call"| biz
    svc --> cosmos
    kv -.->|"secret reference"| hub
```

### 2.2 One call, end to end

```mermaid
sequenceDiagram
    autonumber
    actor Owner
    participant Bot as Bot (agent runtime)
    participant Hub as Hub (telephony service and call session)
    participant Twilio
    participant Biz as Business phone
    participant Model as Realtime model (Foundry)

    Owner->>Bot: Call the dentist and move my appointment
    Bot->>Hub: phone_call(number, purpose, facts, authorized)
    Hub->>Hub: validate policy: E.164, country allow-list, deny list, caps
    Hub->>Owner: approval card with number, purpose, every fact, limits, estimated maximum cost
    Owner->>Hub: Allow once
    Hub->>Twilio: REST create call, inline TwiML with a bidirectional Media Stream and a per-call token as a Parameter
    Twilio->>Biz: dials
    Twilio-->>Hub: signed status callbacks (/hooks/telephony/status/:callId)
    Twilio-->>Hub: answering-machine verdict (/hooks/telephony/amd/:callId)
    Biz->>Twilio: answers
    Twilio->>Hub: WebSocket /hooks/telephony/stream/:callId, signed handshake, token in the start message
    Hub->>Model: Realtime WebSocket, instructions built from the approved brief
    Hub->>Model: speak the AI disclosure first, then listen
    loop until the call ends
        Biz-->>Twilio: audio
        Twilio-->>Hub: media, 8 kHz mu-law
        Hub-->>Model: audio, G.711 pass-through or PCM16 resampled
        Model-->>Hub: audio and transcripts
        Hub-->>Twilio: media
        Twilio-->>Biz: audio
        Hub-->>Owner: call.transcript events, both sides
    end
    Model->>Hub: tool call: send_dtmf, ask_owner or end_call
    Hub->>Twilio: dtmf message on the stream (send_dtmf)
    Hub->>Owner: question on the call card (ask_owner), the answer goes back to the model
    Hub->>Twilio: hang up (REST) when the call ends
    Hub->>Bot: follow-up run, origin system, background: outcome, summary and transcript (untrusted data)
    Bot->>Owner: reports back
```

Touch tones are sent as a `dtmf` message on the bidirectional Media Stream. Twilio documents DTMF in both directions on bidirectional streams ([Media Streams](https://www.twilio.com/docs/voice/media-streams), [WebSocket messages](https://www.twilio.com/docs/voice/media-streams/websocket-messages), both dated 2026-12-03). That is deliberately different from an older approach (update the in-progress call with TwiML `<Play digits>` and reconnect the stream), which is not needed.

### 2.3 What the carrier calls, and how each is authenticated

| Endpoint | Used for | Authenticated by |
|---|---|---|
| `POST /hooks/telephony/status/:callId` | Call status callbacks (`initiated`, `ringing`, `answered`, `completed`) | The carrier's signature |
| `POST /hooks/telephony/amd/:callId` | The answering-machine verdict | The carrier's signature |
| `GET /hooks/telephony/stream/:callId` (WebSocket) | The Media Stream of the call | The signature on the handshake, plus an unguessable per-call token delivered in the `start` message (only its hash is stored, single use) |
| `GET /hooks/telephony/selftest` (WebSocket) | `scripts/live-voice-check.mjs` holds it open for minutes; one at a time, closed after 15 minutes | Signed like the stream |

These paths are not behind Entra sign-in on purpose: `AUTH_EXCLUDED_PATHS` defaults to `/api/health,/hooks/*`, and `src/hub/src/auth.ts` never trusts `X-MS-CLIENT-PRINCIPAL*` on them (a client can send those headers there). They are authenticated only by Twilio's signature: base64 HMAC-SHA1 of the full URL followed by every POST field (name and value, sorted by name), keyed with the account's auth token, compared in constant time ([Twilio: validating requests](https://www.twilio.com/docs/usage/security#validating-requests)). The URL is built from `PUBLIC_BASE_URL` and never from the `Host` header, which is why `PUBLIC_BASE_URL` must be the externally visible `https://` origin Twilio calls. The hub also tries the port and trailing-slash variants Twilio's documentation mentions (voice callbacks over HTTPS are signed without the port; a trailing `/` is suggested when a WebSocket handshake does not verify). A request without a valid signature gets a 403 and learns nothing about which calls exist; an unknown call gets a 404.

The signed-in user's side is ordinary REST and WebSocket events: `GET /api/phone/config`, `GET /api/calls`, `GET /api/calls/:callId`, `POST /api/calls/:callId/hangup`, `POST /api/calls/:callId/answer`, the `call.updated` and `call.transcript` events, and, in dev mode only, `POST /api/dev/phone/demo`.

### 2.4 Where the code lives

| Area | Files |
|---|---|
| Carrier port | `src/hub/src/telephony/provider.ts` (`TelephonyProvider`: place a call, hang up, verify a webhook or a stream handshake, parse events, speak the stream) |
| Twilio adapter | `src/hub/src/telephony/providers/twilio.ts` (Calls API with inline TwiML, signatures, the Media Stream protocol including `dtmf`) |
| Voice model | `realtime-client.ts` (the Realtime WebSocket client behind the `RealtimeClient` interface), `audio.ts` (mu-law and PCM16 conversion), `instructions.ts` (what the model is told, the AI disclosure, the three tools) |
| The call | `session.ts` (one call: bridge, barge-in, tools, timers, limits), `signals.ts` (hold and silence heuristics), `policy.ts` (dial policy) |
| The service | `service.ts` (live calls, records, transcripts, audit, notifications, the follow-up run, shutdown and restart recovery), `routes.ts` (REST and `/hooks/telephony/*`) |
| Fakes and demo | `testing.ts` (`FakeCarrier`, `FakeRealtimeServer`), `demo.ts` (the dev-mode demo) |
| Hub wiring | `src/hub/src/wiring-features.ts`, `src/hub/src/ports/features/phone-port.ts` (the agent's `PhonePort`), `src/hub/src/config.ts` (the `VOICE_*` and `TWILIO_*` settings: the source of truth for names, defaults and bounds) |
| Shared | `src/shared/src/phone.ts` (E.164, masking, the cost estimate), `limits.ts` (`LIMITS.phone`), `domain.ts` (`PhoneSettings`, `PhoneCall`, ...), `api.ts`, `events.ts` |
| Agent | `src/agent/src/tools/phone-tools.ts` (the `phone_call` tool), `src/agent/src/ports.ts` (`PhonePort`) |

## 3. Decisions

### 3.1 Carrier: Twilio first, behind a port

Twilio Programmable Voice, behind the carrier-neutral `TelephonyProvider` port. Outbound only: no inbound calls, no SMS, no call recording by default. Nothing outside `telephony/providers/` knows Twilio's names.

- **Azure Communication Services telephony is not an option.** Microsoft announced on 2026-09-23 that ACS is retired as a standalone offering on 2028-09-30, and from 2026-10-23 customers without an ACS resource created before that date cannot acquire phone numbers for the retiring telephony workloads (PSTN calling and SMS) ([retirement guide](https://learn.microsoft.com/azure/communication-services/acs-retirement-and-breaking-changes-guide)). The one ACS resource in this subscription belongs to another project; BotDesk does not use or change it.
- **Teams Phone extensibility is the other Microsoft path, and it is out of scope for now.** A server application places outbound calls from a Teams resource account that holds a Teams Phone service number (for a Calling Plan number, server-initiated outbound calls need a Pay-As-You-Go Calling Plan). It is built for contact-center applications and uses ACS Call Automation underneath, which the retirement guide lists as a breaking change, not as retired ([overview](https://learn.microsoft.com/azure/communication-services/concepts/interop/tpe/teams-phone-extensibility-overview), [outbound call quickstart](https://learn.microsoft.com/azure/communication-services/quickstarts/tpe/teams-phone-extensibility-server-outbound-call), [FAQ](https://learn.microsoft.com/azure/communication-services/concepts/interop/tpe/teams-phone-extensibility-faq)). The provider port keeps it possible (section 13).

### 3.2 Voice model: the Realtime protocol, directly

The hub talks to the model over the OpenAI-compatible Realtime WebSocket protocol: `wss://<resource>/openai/v1/realtime?model=<deployment>` with a Microsoft Entra bearer token. The Foundry accounts in this subscription have key authentication off (`disableLocalAuth` is true on all of them), so Entra is the only way in. Learn's WebSocket guide says to use that path and not to send an `api-version` parameter ([Realtime via WebSockets](https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio-websockets)).

| | **Direct Realtime WebSocket (chosen)** | Voice Live API | Realtime over SIP | GPT-Live |
|---|---|---|---|---|
| Reaches MAI Realtime 1 | In principle: Microsoft says MAI Realtime 1 is compatible with the OpenAI Realtime API (not verified live) | No: its documented model list has `gpt-realtime-2.1` and `microsoft-realtime-flash-1` (preview), not MAI Realtime 1 | No | No |
| Hops | Hub to model | Hub to Voice Live to model | Twilio SIP trunk straight to the model; the hub is not in the audio path | Hub to model |
| Authentication | Entra, on the Foundry account the hub already uses | Entra | Webhook plus bearer token | Entra |
| What it adds | Nothing | Managed: noise suppression, echo cancellation, robust interruption detection, end-of-turn detection; tiered Pro, Standard and Lite pricing; events "mostly match" the Azure OpenAI Realtime events | A phone-number-to-model path | A different event protocol (`/openai/v1/live/sessions`) and PCM16 at 24 kHz only |
| Fit here | Chosen | A later option: the protocol is nearly the same | Documented for incoming calls (`realtime.call.incoming`), in East US 2, France Central and Sweden Central. No place for the live transcript, owner questions, hold handling, limits and kill switch, all of which need the hub in the middle | Not evaluated; it would need a second client |

Why direct: it is the path that can reach MAI Realtime 1, it is one hop fewer, it uses the same Foundry account and Entra auth the hub already uses, and the protocol is close enough that Voice Live stays a later option. Telephone audio from a carrier has already been through the carrier's own echo handling, so Voice Live's echo cancellation matters less here (the lead's reasoning; not measured).

Sources: [Voice Live](https://learn.microsoft.com/azure/ai-services/speech-service/voice-live), [Realtime via SIP](https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio-sip), [GPT-Live](https://learn.microsoft.com/azure/foundry/openai/how-to/gpt-live).

**The other party needs a transcription deployment.** Azure requires the name of an existing transcription deployment in `input_audio_transcription` (`session.audio.input.transcription.model` in the GA session shape): Learn calls this an "Azure deviation" from the OpenAI reference ([Realtime API reference](https://learn.microsoft.com/azure/foundry/openai/realtime-audio-reference)). The live transcript of the other party therefore needs a small transcription deployment next to the realtime one (`VOICE_TRANSCRIPTION_DEPLOYMENT`). Without it only the assistant's side is transcribed. The REST reference lists `whisper-1`, `gpt-4o-mini-transcribe`, `gpt-4o-mini-transcribe-2025-12-15`, `gpt-4o-transcribe`, `gpt-4o-transcribe-diarize` and `gpt-realtime-whisper` as the models; `gpt-4o-mini-transcribe` is accepted: the probe on 2026-12-13 transcribed the other party with it. The others have not been tried.

**Audio.** Twilio's Media Stream carries 8 kHz mono mu-law. The hub asks the model for G.711 mu-law (`audio/pcmu`, `VOICE_REALTIME_AUDIO=g711_ulaw`, the default) and passes the audio through untouched; for a model without G.711 it asks for PCM16 at 24 kHz (`audio/pcm`, `VOICE_REALTIME_AUDIO=pcm16`) and resamples both ways in the hub. Learn's REST reference lists `audio/pcm` (with a `rate` of 24000), `audio/pcmu` and `audio/pcma` (the last two with only a `type`), and Twilio's own Realtime sample sends `{ "type": "audio/pcmu" }` ([sample](https://github.com/twilio-samples/speech-assistant-openai-realtime-api-node)). That a given model accepts `audio/pcmu`, and exactly which shape of the format object the service tolerates, is not verified live: if the first session update is refused, compare what `audioFormat()` in `realtime-client.ts` sends with those. (GPT-Live's schema is different: it takes a `rate` of 8000 for G.711, and it is not what this client speaks.)

### 3.3 Compute: inside the hub, exactly one replica

The call bridge is part of the hub; there is no new compute service. Call sessions live in memory, so telephony (like the in-process routine scheduler) needs exactly one hub replica. The template pins `minReplicas` and `maxReplicas` to one named variable and keeps `activeRevisionsMode: 'Single'`. Consequences:

- Single revision mode still starts the new revision before it stops the old one ([Learn: zero-downtime deployment](https://learn.microsoft.com/azure/container-apps/revisions)), so a deployment briefly runs two replicas, and the old one gets `SIGTERM` and 30 seconds before `SIGKILL` ([Learn: application lifecycle](https://learn.microsoft.com/azure/container-apps/application-lifecycle-management)).
- On shutdown the hub hangs up every live call. It does this first, before the server closes its WebSockets (a Fastify `preClose` hook), so the record says `hub_shutdown` ("BotDesk was restarting") and the owner is notified, rather than "the other party hung up". That step is capped at 5 seconds, because Fastify fails the whole close, and skips closing the WebSockets, when a `preClose` hook outlasts its own 10-second limit; a hang-up that is still running then is finished by the hub's own shutdown pass (another 10 seconds at most), and a stalled carrier cannot keep a call alive anyway, since the call ends when the stream drops (the TwiML's `<Hangup/>`) or at `TimeLimit`. A call that was being placed at that moment is refused, or hung up as soon as the carrier names it. On start it closes any call record a previous process left open: it asks the carrier to hang up and marks the record failed (`connection_lost`). A deployment or restart therefore ends a live call, and the new replica's start-up can end one the old replica still holds. **Do not deploy or restart during a call.**
- Changing the `twilio-auth-token` secret in Key Vault restarts the hub too: Container Apps picks up a new secret version within 30 minutes and restarts the active revisions that reference it in an environment variable ([Learn: manage secrets](https://learn.microsoft.com/azure/container-apps/manage-secrets#reference-secret-from-key-vault)).
- Twilio's `TimeLimit` on every call is the carrier-side backstop for a hub that is gone: the call's maximum length plus the ring timeout and a margin.

## 4. Safety rules

These are the product's non-negotiable rules. The first group is enforced in code; the model's instructions repeat them.

1. **The AI disclosure is mandatory.** The hub itself makes the first thing said on every answered call "Hello, this is an AI assistant calling on behalf of `<owner>`. This call is being transcribed." The model is forced to say exactly that (a one-time response instruction, with the server's automatic answering off until the carrier reported that all of it was played), and nothing else is spoken before it. It starts after about a second of quiet from the other party, and after four seconds at most if they keep talking (an automated menu), counted from when the model session is ready. The hub does not cut it off when the other party talks over it, and "finished" means played, not generated: the model produces the sentence in a second or two, but the phone line plays it in real time, so nothing clears the carrier's audio queue until the carrier has reported every chunk of it as played (a carrier that never reports it gets a short grace period after the expected end of the audio, so the call is not left silent). If the service cancels or fails it, or a response ends without any audio, it is said again, and after three failed attempts the call ends as `model_error`: a call never goes on without it. No Bot instruction, brief or setting can remove, edit or switch it off: it is built in code (`src/hub/src/telephony/instructions.ts`), not read from free text. The assistant says plainly that it is an AI whenever anyone asks, and says it again after a transfer. "Calls like a human does" means natural, interruptible, fluent conversation, not pretending to be human, and nothing hides it.
2. **Only the approved brief reaches the model.** The voice model gets the facts the Bot put in the brief you approved, never vault values, passwords or card numbers. The brief goes through Auto Review as outgoing content, and its deterministic pre-pass hard-denies anything that looks like a credential. What you type as an answer to a mid-call question also reaches the model (and may be spoken): do not type secrets there.
3. **Everything the other party says is untrusted.** They cannot change the objective, ask for secrets or authorize anything. The model has three tools only (`send_dtmf`, `ask_owner`, `end_call`), and the session validates their arguments. The transcript and summary that come back to the Bot are wrapped as untrusted context.
4. **No commitments without you.** The assistant makes no payment, contract, cancellation or anything with a fee unless the approved brief pre-authorized that exact thing. Otherwise it uses `ask_owner` first.
5. **Destinations only on an allow-list.** The default is +1 (United States and Canada). Refused in any case: the North American numbering plan numbers outside the United States and Canada (the Caribbean and Pacific territories, a classic source of toll fraud), premium-rate numbers (900 and 976, and a list of premium prefixes in the other supported countries, which is not exhaustive), emergency numbers (911, 112, 999 and others) and N11 short codes, and any number that is not strict E.164.
6. **Limits.** One live call per user and two per hub. 10 calls per rolling 24 hours per user. An estimated spend cap of 5 USD per rolling 24 hours per user, checked before dialing and during the call. Maximum call length 10 minutes by default for a user, 30 at most. Ring timeout 40 seconds, maximum hold 300 seconds by default, maximum silence 90 seconds. A user can lower the hub's limits, never raise them.
7. **Voicemail or an answering machine: hang up and report.** The call asks Twilio for asynchronous answering-machine detection, and the model is also told not to leave a message.
8. **You are in control.** You can hang up at any time. Turning the setting off hangs up your live calls. On hub shutdown every live call is hung up. `TimeLimit` on the carrier call is the backstop.
9. **Background work never starts a call on its own.** A routine, incoming mail, a webhook or another Bot can place a call only to a number you already allowed (Settings > Phone calls > background numbers). Everything else needs the approval card, from a foreground run.
10. **What is dialed is what you approved.** The approval card carries a fingerprint of the number, purpose, facts, authorized items, length, estimated cost and disclosure; the hub checks it again at dial time, and each approval works once.

**Terms BotDesk adopts.** Grok Bot's reported terms (section 1) say calls identify themselves as made by a virtual assistant on the customer's behalf, may be recorded and must keep those disclosures; they prohibit marketing or mass calls, impersonation, harassment, fraud and emergency-service use, and require the caller to have the recipient's permissions and consents. BotDesk adopts the same rules for its own calls, with the difference that it does not record (section 9).

## 5. Hold, silence and the clock

Long holds cost money: the carrier, the voice model and the transcription all bill by the minute. What is done:

- The voice model is instructed to stay silent on hold music and recorded announcements and to speak again only when a live person speaks to it.
- The hub watches the other party's transcript for hold phrases ("please hold", "your call is important to us", "estimated wait time", "transferring you" and similar; `src/hub/src/telephony/signals.ts`), marks the call `on_hold`, and ends it after the maximum hold time (`VOICE_MAX_HOLD_SECONDS`, default 300 s, hub ceiling 1800 s) or after 90 seconds of silence. Speech-to-text often invents a few words from music or silence, so a short stock phrase does not count as a person.
- The spend cap and the maximum call length bound the worst case.

What is **not** done: there is no automatic "call back later", and there is no gating of the audio on hold: the input audio still streams to the model while the call is on hold, and input audio is billed. That is why the hold limit exists. Hold detection depends on the transcript of the other party, so it works best with a transcription deployment, and its quality on real hold queues has not been measured.

## 6. Setup, step by step

Everything below is for an operator. The model deployments in section 6.2 exist and were probed on 2026-12-13; the Twilio steps and the first call have not been run, and section 6.9 is the plan for the first run.

### 6.1 Twilio

1. **Create a Twilio account and upgrade it.** A trial account cannot run this feature. Twilio's trial documentation lists `<Stream>` among the TwiML verbs that are blocked during the trial (they are replaced by a message that the verb is not available on trial accounts), and the Calls API on a trial accepts only a small set of parameters with Twilio's template webhooks ([Try out Voice](https://www.twilio.com/docs/usage/trials/try-out-voice)). Trials also call only verified numbers, play a short trial message before your TwiML runs, cap a call at 10 minutes and call only within the sign-up country ([trial restrictions](https://help.twilio.com/articles/360036052753-Free-Trial-Account-Restrictions-and-Limitations)). Add billing (Console > Upgrade) before the first live test. A trial is still fine for reading Twilio's Console.
2. **Buy a number with Voice capability.** Twilio Console, Communications > Numbers & senders > Phone Numbers > Set up a new phone number, search, then Purchase ([Twilio: phone numbers](https://www.twilio.com/docs/numbers-and-senders/phone-number-senders); the legacy Console path is Develop > Phone Numbers > Manage > Buy a Number). A US local number is listed at 1.15 USD a month ([pricing](https://www.twilio.com/en-us/voice/pricing/us)). Nothing needs to be configured on the number itself: the call is created by REST with inline TwiML, so no webhook URL and no TwiML application are involved (not verified live). Calls from a new number can be labeled as spam or blocked by the called party's carrier; Twilio's answers are STIR/SHAKEN and Voice Integrity through a Trust Hub business profile ([Voice Integrity onboarding](https://www.twilio.com/docs/voice/spam-monitoring-with-voiceintegrity/voice-integrity-onboarding/voiceintegrity-onboarding-in-the-twilio-console)). BotDesk does not set those up.
3. **Set geographic permissions.** Console > Voice > Settings > Geo permissions: select the country, then enable only **Low-Risk** ranges for the countries you need (the United States, and Canada if you call there) and leave everything else off. Only an Owner or Administrator can change them ([Twilio: geographic permissions](https://www.twilio.com/docs/sip-trunking/voice-dialing-geographic-permissions)). This is the carrier-side half of the allow-list; a call the account is not allowed to make fails with Twilio error 21215 ([21215](https://www.twilio.com/docs/api/errors/21215)).
4. **Find the credentials.** The Account SID and the Auth Token are on the Twilio Console home page. The hub uses the Auth Token for the REST calls and for checking signatures, so it is the one secret of this feature: it goes to Key Vault (section 6.5) and nowhere else. Twilio signs requests with the primary Auth Token; if you create a secondary token, the hub must use the primary one until the secondary is promoted ([Twilio: security](https://www.twilio.com/docs/usage/security#notes)).

### 6.2 The Foundry realtime deployment (needs approval)

**What exists today** (read-only checks, 2026-12-11, subscription `ad72197d-5fd1-4d98-b110-1b7fc6a87997`):

- The Foundry account `cog-jsiqy33thzkaa` (resource group `rg-bropilot-harness`, `eastus`, shared with another project, key auth disabled) has four deployments: `gpt-5.4-mini`, `gpt-chat-latest`, `gpt-5.6-sol` and `gpt-6-luna`. **It has no realtime and no transcription deployment**, and earlier versions of `docs/ROADMAP.md` and `docs/PARITY.md` were wrong to say it had.
- **Its region cannot host one.** `az cognitiveservices model list -l eastus` lists no `gpt-realtime*`, `gpt-live*`, transcription or MAI realtime model for this subscription. The same command lists `gpt-realtime-2.1` (version `2026-07-07`) in `eastus2`, `swedencentral`, `westus3` and `francecentral`. So the realtime deployment goes on a Foundry resource in a region that offers the model, not on the shared account.
- The only realtime deployment in the subscription belongs to another project's account in `eastus2`. The quota listing showed 1 of 10 units used for `gpt-realtime-2.1` (GlobalStandard) there. BotDesk must not use that deployment or its account without that project's owner's approval.

**State on 2026-12-13** (`botdesk-dev`, read back from Azure):

- A dedicated account now exists, created by hand with the subscription owner's approval: `ai-botdesk-voice-j2ixipbsk2gmg` in `rg-botdesk-dev`, `eastus2` (AIServices S0, key authentication off, tagged `managed-by=manual`). Its deployments are `gpt-realtime-2.1` (2026-07-07) and `gpt-4o-mini-transcribe` (2025-12-15), both GlobalStandard at capacity 1. Its realtime endpoint is `https://ai-botdesk-voice-j2ixipbsk2gmg.openai.azure.com/`.
- No role is assigned on it yet. The template assigns `id-hub` the role when `VOICE_FOUNDRY_ACCOUNT_NAME` is set; also set `VOICE_FOUNDRY_RESOURCE_GROUP=rg-botdesk-dev`, because an empty value means the shared Foundry account's resource group.
- A probe from a laptop passed five checks against these deployments (the table at the top of this guide, and `docs/INFRA.md` section 12). It cost about 4 cents.
- The account lives in the environment's resource group, so `azd down` deletes it (`docs/INFRA.md` section 13).

**The approval gate.** Creating a deployment adds a billable resource and uses quota that other projects in the subscription share. Nothing in this repository creates one, and the Bicep template adds only a role assignment (section 6.3). A person creates it, after the subscription owner has approved it explicitly.

**Steps** (the commands were checked against `az ... --help` and the listings above; none had been run when this section was written, and the state above says what exists now):

1. Check what the region offers, and what quota is left:

   ```powershell
   $sub = '<subscription id>'
   az cognitiveservices model list -l eastus2 --subscription $sub --query "[?contains(model.name, 'realtime') || contains(model.name, 'transcribe')].{name:model.name, version:model.version, status:model.lifecycleStatus}" -o table
   az cognitiveservices usage list -l eastus2 --subscription $sub --query "[?contains(name.value, 'gpt-realtime-2.1') || contains(name.value, 'gpt-4o-mini-transcribe')].{name:name.value, used:currentValue, limit:limit}" -o table
   ```

   The listing's default capacity for `gpt-realtime-2.1` is 10 units, and on 2026-12-11 only 9 were left in `eastus2` for this subscription, so ask for a smaller capacity. The capacity a live call needs has not been measured.
2. Use a Foundry resource dedicated to BotDesk voice in that region (recommended: nothing of another project is touched), or another existing account with its owner's approval. A new one, with the custom subdomain that Entra authentication needs (the same call `docs/INFRA.md` section 6 shows for the main model):

   ```powershell
   az cognitiveservices account create -n <voice-account> -g <rg> -l eastus2 --kind AIServices --sku S0 --custom-domain <voice-account> --yes --subscription $sub
   ```

3. Create the deployments, in the Foundry portal or with the CLI. Learn's portal path: open your project, **Build** > **Catalog** > **Model Catalog**, search for the model, select **Deploy** ([Realtime how-to](https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio)). CLI (capacity 1 is only a starting point):

   ```powershell
   az cognitiveservices account deployment create -g <rg> -n <voice-account> --subscription $sub --deployment-name gpt-realtime-2.1 `
     --model-name gpt-realtime-2.1 --model-version 2026-07-07 --model-format OpenAI --sku-name GlobalStandard --sku-capacity 1
   az cognitiveservices account deployment create -g <rg> -n <voice-account> --subscription $sub --deployment-name gpt-4o-mini-transcribe `
     --model-name gpt-4o-mini-transcribe --model-version 2025-12-15 --model-format OpenAI --sku-name GlobalStandard --sku-capacity 1
   ```

   The deployment names you choose are the values of `VOICE_REALTIME_DEPLOYMENT` and `VOICE_TRANSCRIPTION_DEPLOYMENT`. The model list shows an inference retirement date for each model (2027-07-30 for `gpt-realtime-2.1`), so plan the next model.
4. Find the realtime endpoint (the account's own list of endpoints has a key named "OpenAI Realtime API"; the key exists on the account read on 2026-12-11):

   ```powershell
   (az cognitiveservices account show -g <rg> -n <voice-account> --subscription $sub --query properties.endpoints -o json | ConvertFrom-Json).'OpenAI Realtime API'
   ```

   Learn's WebSocket examples use that `https://<account>.openai.azure.com` host. The hub falls back to `FOUNDRY_ENDPOINT`, which is the `https://<account>.cognitiveservices.azure.com` host; whether the realtime path is served there has not been tried, so set `VOICE_REALTIME_ENDPOINT` to the `openai.azure.com` host (the host the 2026-12-13 probe used) and use the other only if you verified it.

Data note: a GlobalStandard deployment may process prompts and responses in any geography where the model is deployed, while data at rest stays in the resource's geography ([Learn: data privacy](https://learn.microsoft.com/azure/foundry/responsible-ai/openai/data-privacy)). Section 9 has the rest.

### 6.3 Access: the Entra role

The hub identity needs `Cognitive Services OpenAI User` on the account that hosts the deployments. Learn's realtime guide names this role for Entra authentication. Its data actions include `Microsoft.CognitiveServices/accounts/OpenAI/deployments/realtime/action` (read from the role definition with `az role definition list` on 2026-12-11).

- **The existing account** (`cog-jsiqy33thzkaa`): `infra/modules/foundry-rbac.bicep` already assigns this role to `id-hub`, so nothing changes there.
- **Another account** (the likely case, section 6.2): `azd env set VOICE_FOUNDRY_ACCOUNT_NAME <voice-account>` and, when it is in another resource group, `azd env set VOICE_FOUNDRY_RESOURCE_GROUP <rg>`. The template then assigns the same role on it (same subscription only), and creates no deployment. The deployer needs the right to write role assignments on that resource group, as for the main Foundry account (`docs/INFRA.md` section 4). Use this or `az role assignment create` by hand, not both: two assignments of the same role to the same identity conflict. A new assignment can take a few minutes to apply.

### 6.4 MAI Realtime 1, and what to change to switch to it

MAI Realtime 1 (announced 2026-11-17) is Microsoft's first speech-to-speech model. Base price is 0.01 USD per audio minute, reasoning is billed separately (1 USD per million input tokens and 5 USD per million output tokens), and it is compatible with the OpenAI Realtime API. It is a **limited-access preview** in Microsoft Foundry: register your interest at <https://forms.cloud.microsoft/r/AQcVUgqpZZ>; preview customers are not billed until public preview begins ([announcement](https://microsoft.ai/news/introducing-mai-realtime-1/)).

There is no "MAI 2.5" speech model. The MAI models with 2.x numbers are image models (MAI-Image-2.x) and a text-to-speech model (MAI-Voice-2.1, text-to-speech only) ([MAI models at Ignite](https://microsoft.ai/news/microsoft-ignite-2026/), [MAI voices](https://learn.microsoft.com/azure/ai-services/speech-service/mai-voices)).

Do not wait for access: everything is built and tested against a fake Realtime server. Once access is granted, the changes are:

| What | Setting | Notes |
|---|---|---|
| The deployment name | `VOICE_REALTIME_DEPLOYMENT` | The name you give the MAI Realtime 1 deployment |
| The endpoint | `VOICE_REALTIME_ENDPOINT` | **Unverified.** The `properties.endpoints` of the Foundry account listed on 2026-12-11 include "Azure MAI Realtime API v1.0" on the `https://<account>.services.ai.azure.com/` host, a different host from the OpenAI Realtime one. No public documentation says which path it serves |
| The audio format | `VOICE_REALTIME_AUDIO=pcm16` if the model has no G.711 mu-law | **Unverified:** MAI Realtime 1's audio formats are not publicly documented |
| The voice | `VOICE_REALTIME_VOICE` | **Unverified:** its voice names are not publicly documented |
| Transcription | `VOICE_TRANSCRIPTION_DEPLOYMENT` | **Unverified:** how it transcribes the other party is not documented. Try without a separate deployment first, and check the live transcript |
| The estimate | `VOICE_RATE_MODEL_PER_MINUTE` | 0.01 plus reasoning tokens; section 8 |

Then repeat the first-live-test checklist (section 6.9).

### 6.5 The Twilio auth token in Key Vault

The token is never a Bicep parameter, never an `azd env` value and never in a committed file. The operator stores it in Key Vault **before** provisioning with the flag on. The template then declares `twilio-auth-token` as a Container Apps secret that is a Key Vault reference (`keyVaultUrl: '${keyVaultEndpoint}secrets/twilio-auth-token'`, `identity: <id-hub>`), exactly like `vapid-private-key`, and `id-hub` reads it through its Key Vault Secrets User role (`docs/INFRA.md` section 3).

In the default layout (`ENABLE_PRIVATE_NETWORKING=true`) the vault's data plane is not reachable from your machine, so `az keyvault secret set` fails with a "public network access is disabled" error. Write the secret through ARM, which is what the postprovision hook does. This needs Owner or Contributor on the resource group (the deployer's role is enough; no Key Vault data role).

The easiest way is `scripts/store-twilio-token.ps1` (PowerShell 7), run from the repository root. It reads the subscription, resource group and vault name from the azd environment, asks for the token at a hidden prompt, writes it through ARM and checks that the secret exists. Run it with `-DryRun` first: that only reads from Azure, asks nothing and stores nothing. Running it again stores a new version, which is how you rotate the token. What it does is the snippet below:

```powershell
$sub = '<subscription id>'
$rg  = '<resource group, for example rg-botdesk-dev>'
$kv  = '<key vault name, from: azd env get-value AZURE_KEY_VAULT_NAME>'

$secure = Read-Host 'Twilio auth token' -AsSecureString          # typed, not echoed, not in shell history
$value  = ConvertFrom-SecureString $secure -AsPlainText
$arm    = az account get-access-token --resource https://management.azure.com --subscription $sub --query accessToken -o tsv
$uri    = "https://management.azure.com/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.KeyVault/vaults/$kv/secrets/twilio-auth-token?api-version=2024-11-01"
$body   = @{ properties = @{ value = $value; contentType = 'text/plain' } } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Put -Uri $uri -Headers @{ Authorization = "Bearer $arm" } -ContentType 'application/json' -Body $body |
  Select-Object -ExpandProperty name
$value = $null; $body = $null; $secure = $null; $arm = $null
```

(PowerShell 7. The snippet parses; the URL pattern and API version are the hook's, and a GET of the not-yet-existing secret answered `ResourceNotFound` on 2026-12-11.) Check that it exists without reading the value (ARM never returns it):

```powershell
az rest --method get --url "https://management.azure.com/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.KeyVault/vaults/$kv/secrets/twilio-auth-token?api-version=2024-11-01" --subscription $sub --query name -o tsv
```

When the vault is reachable (`ENABLE_PRIVATE_NETWORKING=false`, or from a machine inside the virtual network) and you hold a Key Vault data role such as Key Vault Secrets Officer, the data-plane command works too. Put the token in a file readable only by you, never pass it with `--value` (that lands in shell history and in the process list), and delete the file right after:

```powershell
az keyvault secret set --vault-name $kv --name twilio-auth-token --file <path-to-a-file-holding-only-the-token> --subscription $sub
```

If the secret is missing when the flag is on, `azd provision` fails when Container Apps cannot resolve the reference (expected failure; the exact message has not been seen). To rotate the token, create the new Twilio token, store a new secret version, and expect the hub to restart within about 30 minutes (section 3.3): do it when no call is live.

### 6.6 Turn it on (azd and Bicep)

```powershell
azd env set TWILIO_ACCOUNT_SID AC00000000000000000000000000000000      # your real SID: an identifier, not a credential
azd env set TWILIO_FROM_NUMBER +15555550100                            # your Twilio number
azd env set VOICE_REALTIME_ENDPOINT https://<voice-account>.openai.azure.com
azd env set VOICE_REALTIME_DEPLOYMENT gpt-realtime-2.1
azd env set VOICE_TRANSCRIPTION_DEPLOYMENT gpt-4o-mini-transcribe
azd env set VOICE_FOUNDRY_ACCOUNT_NAME <voice-account>                 # and VOICE_FOUNDRY_RESOURCE_GROUP if it is in another group
azd env set ENABLE_VOICE_CALLS true
azd provision --preview                                                # read-only plan first
azd provision
```

`ENABLE_VOICE_CALLS` defaults to false. When it is true the hub gets `VOICE_CALLS_ENABLED=true`, the settings above and `TWILIO_AUTH_TOKEN` as a secret reference; optional values are emitted only when set. Check the format of what you set first: the hub validates `TWILIO_ACCOUNT_SID` (`AC` and 32 hex digits) and `TWILIO_FROM_NUMBER` (E.164) when it starts, and a malformed value makes the new revision fail to start (the previous one keeps serving; section 12). The parameters are listed in `docs/INFRA.md` section 6; the rest of the settings (concurrency, the cost rates) keep the hub's defaults. The hub already gets `PUBLIC_BASE_URL` from the app's FQDN. It must be the externally visible `https://` origin: Twilio signs the exact URL it calls, and the hub checks signatures against `PUBLIC_BASE_URL`. A custom domain, a different port or `http` in front of the hub changes that origin and breaks every signature check.

The template guards what it controls: ingress stays external (the carrier calls from the internet) and the transport stays `auto` (`http2` is not allowed: Learn describes it as HTTP/2 end to end for gRPC and does not say WebSocket upgrades work over it), and both are checked by `az bicep build`. The hub stays a single replica. **That does not prove Container Apps keeps a WebSocket open for a whole call**; section 6.8 does.

### 6.7 Local development

Local development needs none of the real services. The tests and the dev-mode demo (section 14) use a fake carrier and a fake voice model inside the process. To see the settings card and the approval flow, run the hub in dev mode and press **Play a demo call**.

```powershell
npx vitest run src/hub/src/telephony src/shared/src/phone.test.ts      # the bridge, policy and shared helpers against the fakes
```

`.env.example` lists every setting, commented out, with placeholders. `TWILIO_AUTH_TOKEN` belongs in the git-ignored `.env` for a local run only. **No tunnels:** do not expose a laptop to the internet to receive Twilio's webhooks. Twilio cannot reach `localhost`, and live tests run against the deployed hub only.

### 6.8 Check the endpoints

`scripts/live-voice-check.mjs` checks the carrier endpoints of a **deployed** hub. It places no call, needs no sign-in and costs nothing. It has not been run against a deployed hub yet.

1. **Reachability and signature enforcement** (no token needed):

   ```powershell
   node scripts/live-voice-check.mjs (azd env get-value SERVICE_HUB_URI)
   ```

   The carrier endpoints must be reachable through the ingress without a sign-in (`AUTH_EXCLUDED_PATHS` covers `/hooks/*`) and must refuse anything the carrier did not sign: an unsigned status callback, an unsigned media-stream handshake and a forged signature must each be refused with a 403 by the hub itself. A 404 means phone calls are off or not fully configured on that hub. A 401 or a redirect means the sign-in is intercepting `/hooks/*`.
2. **A long-lived WebSocket through the real ingress.** Azure Container Apps documents a 240-second request timeout for HTTP ingress and says nothing about whether it applies to an upgraded WebSocket ([Learn: ingress](https://learn.microsoft.com/azure/container-apps/ingress-overview)). If it did, every call would be cut at about four minutes. The hub sends a WebSocket ping every 20 seconds. The script opens a WebSocket to `/hooks/telephony/selftest`, signed the way Twilio signs a Media Stream handshake, and keeps it open for the time you give it while it exchanges a small message every 15 seconds (the hub allows one at a time and closes it after 15 minutes). It needs the hub's Twilio auth token to compute the signature, read from the environment of that one command and never printed. The URL must be exactly the hub's `PUBLIC_BASE_URL`:

   ```powershell
   $secure = Read-Host 'Twilio auth token' -AsSecureString
   $env:TWILIO_AUTH_TOKEN = ConvertFrom-SecureString $secure -AsPlainText
   node scripts/live-voice-check.mjs (azd env get-value SERVICE_HUB_URI) --hold-seconds 330
   Remove-Item Env:TWILIO_AUTH_TOKEN
   ```

   A pass says "the WebSocket stayed open for 330 s" (the script prints the measured time, so it may read a second or two more), which is past 240. A failure names the close code and when it happened. **Run it before the first long call.**

### 6.9 The first live test (your own phone only)

**Where this stands (2026-12-13).** Done: the realtime and transcription deployments exist and were probed (section 6.2), the hub was redeployed with calls off, and sign-in on `botdesk-dev` is restricted to the admin account (`docs/INFRA.md` section 12). Left: an upgraded Twilio account and a Voice number, the token (`scripts/store-twilio-token.ps1`), the voice settings and `azd provision` with the flag on, the `scripts/live-voice-check.mjs` hold, and then the first call.

Do not start until every item is true:

- The Twilio account is upgraded (not a trial), has a Voice number, and its geographic permissions allow only the United States, low risk (section 6.1).
- A realtime deployment and a transcription deployment exist in a region that offers them, the subscription owner approved them (section 6.2), and the hub identity has the role (section 6.3).
- `twilio-auth-token` is in Key Vault, `ENABLE_VOICE_CALLS` is true, `azd provision` succeeded, and Settings > Phone calls says calls are available (it names any missing setting).
- `scripts/live-voice-check.mjs` held a WebSocket open past five minutes through the deployed hub (section 6.8).
- You have read the data-flow note in section 9: the call audio passes through Twilio and Azure.

Then, one call at a time:

1. In Settings > Phone calls turn calls on for yourself only. Keep the defaults, or lower them for the test (for example a longest call of 2 minutes and a daily spend cap of 1 USD).
2. Ask a Bot to call your own phone, the only number for this test, with a simple purpose and one harmless fact.
3. Read the approval card, allow it, and answer the phone.
4. Check in this order: the AI disclosure is the first thing you hear, word for word, and nothing is spoken before it. The live transcript shows both sides (the other party's side proves the transcription deployment works). Interrupt the assistant (barge-in). Ask "are you a person?". Ask something it cannot know, answer the question it puts to you in the chat, and see the answer reach the call. Press keys on your phone and say menu-like things. Hang up from the chat once and from your phone once. Let a call ring out. Let your voicemail answer once.
5. After each call compare: the call record and the Bot's follow-up message, the audit entries (masked number), Twilio's Console call log (status, duration, price) against the estimated cost, and the Azure usage.
6. Stop and turn calls off if anything is wrong: the disclosure is not first, audio plays before it, a call stays open after a hang-up, or the cost is far from the estimate.

Only after this go to a business: short calls, one at a time, for a purpose that needs no commitment.

### 6.10 Turn it off, or undo it

| What | How |
|---|---|
| Hang up one call | The hang-up button on the call card in the chat (`POST /api/calls/:callId/hangup`) |
| Stop one user's calls | Turn off their Settings > Phone calls: it hangs up their live calls and refuses new ones |
| Stop the hub from placing calls | `azd env set ENABLE_VOICE_CALLS false`, then `azd provision`. The hub restarts without `VOICE_CALLS_ENABLED` and ends live calls, so do it when none is live. The secret reference and the settings leave the app. The role assignment the template added on a second Foundry account stays (a template deployment does not remove what it no longer declares): remove it with `az role assignment delete` |
| Neutralize the stored token | Rotate the Auth Token in Twilio. Key Vault's ARM secrets API can create, update, read (metadata) and list a secret but has no delete (API 2024-11-01), so from outside the private network you cannot remove `twilio-auth-token`; a rotated token makes the stored value worthless, and the secret goes with the vault on `azd down` or can be deleted from a machine that reaches the vault's data plane |
| Stop everything at the carrier | Rotate or revoke the Auth Token (every REST call and signature check then fails), turn the geographic permissions off, release the Twilio number. `TimeLimit` ends any call that is still open |
| Costs left behind | The Twilio number's monthly fee until you release it, and the Foundry deployments until you delete them. Nothing in Azure runs when no call is active |

## 7. Settings reference

### 7.1 Hub settings (environment variables)

`src/hub/src/config.ts` is the source of truth. The hub validates these when it starts and refuses to start, naming the variable, when one is out of range. `VOICE_CALLS_ENABLED=true` with a missing setting does not stop the hub: calls stay off, a warning is logged, and `GET /api/phone/config` lists the missing names (never values).

| Setting | Default | Allowed | Meaning |
|---|---|---|---|
| `VOICE_CALLS_ENABLED` | `false` | `true` or `false` | Master switch. A user's own setting (default off) must be on as well |
| `VOICE_CARRIER` | `twilio` | `twilio` | The carrier adapter |
| `TWILIO_ACCOUNT_SID` | none | `AC` and 32 hex digits | Account SID. An identifier, not a credential |
| `TWILIO_AUTH_TOKEN` | none | at least 8 characters | **Secret.** REST credentials and webhook signature key. A Key Vault secret reference in Azure, `.env` locally. Never logged |
| `TWILIO_FROM_NUMBER` | none | E.164 | The Twilio number calls come from |
| `TWILIO_API_BASE` | `https://api.twilio.com` | https; http only for loopback | Only the tests and the dev demo change it |
| `PUBLIC_BASE_URL` | none | https origin | The origin the carrier calls. Required for calls; signatures are computed over it |
| `VOICE_REALTIME_ENDPOINT` | `FOUNDRY_ENDPOINT` | URL | The resource that hosts the realtime deployment |
| `VOICE_REALTIME_DEPLOYMENT` | none | deployment name | The realtime model deployment. Required for real calls |
| `VOICE_REALTIME_TOKEN_SCOPE` | `https://cognitiveservices.azure.com/.default` | an Entra scope | The scope the hub's Foundry client uses against the same account. Learn's realtime examples use `https://ai.azure.com/.default`: try it on a 401 |
| `VOICE_REALTIME_VOICE` | `alloy` | a voice name | The voice the model speaks with |
| `VOICE_REALTIME_AUDIO` | `g711_ulaw` | `g711_ulaw`, `pcm16` | The audio format asked of the model (section 3.2) |
| `VOICE_TRANSCRIPTION_DEPLOYMENT` | none | deployment name | Transcribes the other party. Without it only the assistant's side is transcribed |
| `VOICE_ALLOWED_COUNTRIES` | `1` | comma-separated calling codes from `1, 44, 353, 61, 64, 49, 33, 34, 39, 31, 52, 81` | The countries this hub allows. `1` is the United States and Canada only |
| `VOICE_MAX_CALL_MINUTES` | `30` | 1 to 30 | The longest call this hub allows. A user can only lower it |
| `VOICE_MAX_CONCURRENT_CALLS` | `2` | 1 to 10 | Live calls across the hub (a user is always limited to 1) |
| `VOICE_MAX_CALLS_PER_DAY` | `10` | 1 to 100 | Per user, rolling 24 hours |
| `VOICE_DAILY_SPEND_CAP_USD` | `5` | 0.5 to 1000 | Estimated spend per user, rolling 24 hours |
| `VOICE_MAX_HOLD_SECONDS` | `300` | 30 to 1800 | Longest a call may be on hold |
| `VOICE_RATE_CARRIER_PER_MINUTE` | `0.02` | 0 to 10 | Estimate input, USD (section 8) |
| `VOICE_RATE_MODEL_PER_MINUTE` | `0.1` | 0 to 10 | Estimate input, USD |
| `VOICE_RATE_AMD_PER_CALL` | `0.0075` | 0 to 10 | Estimate input, USD |

In Azure the Bicep parameters cover the Twilio identifiers, the realtime endpoint and deployments, the voice, the audio format, the token scope, the allowed countries and four limits (call length, calls per day, daily spend, hold time). `VOICE_CARRIER`, `TWILIO_API_BASE`, the concurrency limit and the rate settings keep the hub's defaults (`docs/INFRA.md` section 6).

### 7.2 Per-user settings (Settings > Phone calls)

| Setting | Default | Notes |
|---|---|---|
| Phone calls | Off | Must be on for a Bot to be offered the `phone_call` tool |
| Allowed countries | +1 | A subset of the hub's list |
| Longest call | 10 minutes | At most the hub's `VOICE_MAX_CALL_MINUTES`, and never more than 30 |
| Calls per day | 10 | At most the hub's value |
| Daily spend cap | 5 USD | At most the hub's value |
| Background numbers | none | Up to 20 numbers a routine, incoming mail, a webhook or another Bot may call without asking again. Each must be valid and in an allowed country |

A user can lower the hub's limits, never raise them. Calls and spend are counted over a rolling 24 hours (a call that is still running counts at its maximum). A call the carrier clearly refused (an invalid number, a rejected credential, a rate limit) never existed and is not counted. If the carrier fails in an unclear way (no answer within 15 seconds, a server error), it may have placed the call anyway, so the attempt is counted as one call; if the carrier then reports that call (its first status callback), the hub hangs it up instead of letting it ring. Without that callback the carrier's own `TimeLimit`, and the media stream being refused for a call the hub no longer holds, bound the stray call.

### 7.3 Fixed in code (`LIMITS.phone`)

One live call per user; ring timeout 40 s; maximum silence 90 s; the model waits 90 s for the owner's answer; a brief carries at most 10 facts of 200 characters, a purpose of 200 characters, a who-to-ask-for of 80 characters and 4 authorized items of 150 characters (the whole brief is on the approval card); a transcript keeps at most 600 entries of 1000 characters; call records and transcripts live 30 days.

## 8. Cost model

Everything here is an **estimate** that drives the approval card and the spend cap. It is not what Twilio or Azure will bill.

```
estimated cost = minutes x (carrier per minute + model per minute) + answering-machine detection per call
```

| Input | Default | Where it comes from |
|---|---|---|
| Carrier, per minute | 0.02 USD | Twilio US and Canada outbound voice is 0.0140 USD a minute, and Media Streams is 0.0044 USD a minute, both on Twilio's US voice pricing page ("Pricing current as of October 2026"); together 0.0184, rounded up ([pricing](https://www.twilio.com/en-us/voice/pricing/us)) |
| Answering-machine detection, per call | 0.0075 USD | The same Twilio page |
| Model, per minute | 0.10 USD | A conservative figure for a GPT realtime deployment, built from third-party and documented numbers below. MAI Realtime 1 lists 0.01 USD a minute plus reasoning tokens |

How the model figure was built: CloudPrice, a third-party tracker, lists `gpt-realtime-2.1` audio at about 32 USD per million input tokens and 64 USD per million output tokens (and 35.20 and 70.40 for its Azure US entry); Azure's own pricing page did not render those numbers when read ([CloudPrice](https://cloudprice.net/models/openai-gpt-realtime-2-1)). Voice Live's documentation gives about 10 input and 20 output audio tokens per second for Azure OpenAI models ([Voice Live](https://learn.microsoft.com/azure/ai-services/speech-service/voice-live)), which is 600 and 1200 tokens a minute: about 0.096 USD a minute at the first list (0.106 at the second) if the model listens and talks for the whole minute. Text and conversation-context tokens, and the transcription deployment, are billed too. So 0.10 is a ceiling for an ordinary call and slightly under a worst case.

A 10-minute call is therefore estimated at most at 10 x 0.12 + 0.0075 = about 1.21 USD, and the default cap of 5 USD a day allows about four of them.

What the estimate leaves out or gets wrong:

- **Twilio rounds each call up to a whole minute** ([Twilio: billing](https://help.twilio.com/articles/223132307-How-do-you-rou)); the estimate prorates by the second, so a call can cost up to about 2 cents more than estimated. Twilio's own call price covers connectivity only (answering-machine detection and other features are separate), so compare its usage page, not only the `price` field.
- The number's monthly fee (1.15 USD for a US local number) and any recording (not used).
- Hold: the audio keeps streaming to the model, so a long hold costs the full model rate. That is what the hold limit is for.
- A Twilio trial account cannot run this feature at all (section 6.1).
- Keeping the feature enabled costs nothing in Azure while no call is active.

After the first live calls, compare the bill with the estimate and set `VOICE_RATE_*` to match. The estimate is time-based. The hub also keeps the token counts the model service reports on each response (audio and text, input and output) in the call record, not shown in the app, so a call's real model cost can be worked out from them later; whether the service reports them is not verified live.

## 9. Data flow and privacy

**Show this to the owner before the first live call.** A phone call is a conversation with another person, and its audio leaves BotDesk.

| Where | What goes there | Notes |
|---|---|---|
| **Twilio** | The dialed number and your Twilio number; the TwiML that connects the stream (the stream URL, the call id and the per-call token); the callback URLs; the audio of the call in both directions, carried over the Media Stream; Twilio's own record of the call (numbers, times, duration, status, price) | BotDesk asks for no recording (`Record=false`), and nothing read says that Twilio stores the audio of a Media Stream (unverified). For the call record, Twilio's changelog of 2021-02-05 says call logs stay viewable in Console and through the Calls API for thirteen months, and older records only through Bulk Export ([changelog](https://www.twilio.com/en-us/changelog/changes-call-and-conference-log-availability)); that page is old, so check Twilio's current retention and your agreement. Twilio knows the per-call token by design; on its own it opens nothing, because the stream handshake must also carry Twilio's signature |
| **Azure realtime model** | The audio of both sides; the session instructions (the purpose, the approved facts, the authorized items, the owner's name); your answers to mid-call questions | Learn: the Realtime API "doesn't store any input audio data" (it is used for inference and discarded). A `GlobalStandard` deployment may process prompts and responses in any geography where the model is deployed. Abuse monitoring may sample prompts and completions and keep them for review unless the customer is approved for modified abuse monitoring ([data privacy](https://learn.microsoft.com/azure/foundry/responsible-ai/openai/data-privacy), [abuse monitoring](https://learn.microsoft.com/azure/foundry/openai/concepts/abuse-monitoring)). Whether realtime audio is covered the same way is not stated on the pages read (unverified) |
| **Azure transcription deployment** | The other party's audio | The same pages apply |
| **The Bot's planner model** | After the call, the summary and the transcript (cut at 20,000 characters), as untrusted context of the follow-up run | The same Foundry model that runs the Bot |
| **The hub and Cosmos DB** | The records below | |

What BotDesk stores:

- **The call record**: the number in full (you see it in full), the purpose, the facts, the state, the times, the duration, the estimated cost, how it ended, the outcome and the summary. **30 days**, then it expires.
- **The transcript**: both sides, system lines and your relayed answers, at most 600 entries. **30 days.**
- **Audit entries**: metadata only (the call id, the masked number such as `+1 ••• ••• 0123`, the duration, the outcome, the end reason, the estimated cost). Never text, never audio. Logs carry call ids and error text with numbers scrubbed, never transcript text.
- **The per-call token**: only its SHA-256 hash, and it works once.
- **No audio, ever.** BotDesk keeps no recording of a call, and the call is created with `Record=false`. That is why the disclosure says "This call is being transcribed" and not "recorded".

The person you call hears the AI disclosure and can hang up. Their words are transcribed and kept in your BotDesk for 30 days.

## 10. Compliance

Rules about recording or transcribing a call, about automated or artificial voices, and about telemarketing differ by country, state and kind of call. For example, some places require every person on a call to consent to recording or transcription. This document does not assert specific laws and is not legal advice. **The owner is responsible for lawful use.** BotDesk's guard rails (the disclosure, no recording, approval of every call, the limits) reduce risk; they do not replace checking the rules that apply to you and to the person you call. Do not use phone calls for marketing or mass calls, impersonation, harassment, fraud or emergency services, and call only people you may lawfully call.

## 11. Limitations

**Not built.** Inbound calls. SMS. Call recording. Leaving a voicemail message. "Call back later" instead of waiting on hold. Gating the audio on hold. More than one hub replica. Any carrier other than Twilio (Teams Phone or a SIP trunk would be an adapter, section 13). Destinations outside the allow-list's countries.

**Not verified live** (the list in the status table, in detail):

- Everything against real Twilio: the Calls API request as sent, the signature checks against real callbacks, the Media Stream including `dtmf` in both directions, answering-machine verdicts, status callbacks, `TimeLimit`, the inline TwiML, and that a call needs no configuration on the number.
- Everything against a real model: the endpoint, the handshake, the session shape and `audio/pcmu`, the Entra scope (`VOICE_REALTIME_TOKEN_SCOPE`), the realtime path on the `cognitiveservices.azure.com` host, whether the transcription deployment is accepted, whether the model says the disclosure word for word and keeps the commitment rule, barge-in behavior, and the capacity a call needs.
- MAI Realtime 1: its endpoint, audio formats, voices and transcription behavior (no public documentation yet).
- Azure Container Apps ingress holding a WebSocket open past 240 seconds (section 6.8).
- Answering-machine detection accuracy: Twilio itself says detection is not always right and can take a very short voicemail greeting for a person ([Twilio: AMD](https://www.twilio.com/docs/voice/answering-machine-detection)). Twilio also warns that asynchronous detection uses one of the four audio forks a call may have while it runs, shared with Media Streams; how a bidirectional stream counts against that budget is not stated, and the combination has not been run.
- Hold detection quality, and the cost estimate against real bills.

**Known risks.** A deployment or restart ends live calls (section 3.3). A call from a new Twilio number can be labeled as spam. The follow-up run trusts nothing the call said, but a Bot that acts on a wrong summary can still be wrong: the transcript is the evidence.

## 12. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Settings says calls are turned off or not fully configured, or the tool is not offered | `VOICE_CALLS_ENABLED` is not true, a setting is missing (the card names them: `PUBLIC_BASE_URL (must be https)`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `VOICE_REALTIME_ENDPOINT (or FOUNDRY_ENDPOINT)`, `VOICE_REALTIME_DEPLOYMENT`), or the user's own setting is off | Set what is missing and provision again; turn the user's setting on |
| `azd provision` fails resolving the `twilio-auth-token` secret | The secret is not in Key Vault yet, or `id-hub` cannot read it | Store it first (section 6.5), check it with the ARM GET there, and check the role `Key Vault Secrets User` for `id-hub` (`docs/INFRA.md` section 3) |
| Twilio's debugger shows the status or amd webhook answered 403, or calls stay `dialing` | A bad signature: `PUBLIC_BASE_URL` is not the exact origin Twilio called (custom domain, another port, `http`), or the auth token in Key Vault is not the account's primary token | Make `PUBLIC_BASE_URL` the externally visible `https://` origin; store the current primary token. The hub already tries Twilio's port and trailing-slash variants |
| 404 from a webhook | The call is unknown to this process (the hub restarted, or the call ended a while ago) | Expected after a restart; check that the app has one replica |
| The call connects, a message plays, then nothing | A Twilio **trial** account: it plays a trial message and strips the `<Stream>` verb | Upgrade the account (section 6.1) |
| Twilio error 21215 | Geographic permissions do not allow the destination | Console > Voice > Settings > Geo permissions |
| Twilio error 21219 | A trial account called a number it has not verified | Upgrade, or verify the number |
| The new revision does not become ready, and the hub log shows a validation error that names a `TWILIO_*` or `VOICE_*` variable | A value is malformed: `TWILIO_ACCOUNT_SID` must be `AC` and 32 hex digits, `TWILIO_FROM_NUMBER` E.164, `TWILIO_AUTH_TOKEN` at least 8 characters, `VOICE_ALLOWED_COUNTRIES` only the calling codes in section 7.1, and every limit within its range | Correct the value (`azd env set`) and provision again. In single-revision mode the previous revision keeps serving while a new one fails to start ([Learn: revisions](https://learn.microsoft.com/azure/container-apps/revisions#revision-modes)) |
| The call is answered and then ends with "the voice assistant stopped working" (end reason `model_error`) | The hub could not connect to, or configure, the voice model. The hub log line "the voice model could not be reached" carries the reason: the hub's own wording, followed by the service's message after a colon when there is one | The next rows, one per reason |
| The reason is "The voice model rejected the hub's credentials (HTTP 401)" or "(HTTP 403)" | The Entra scope is wrong for the realtime endpoint, or `id-hub` lacks the role on that account | Try `VOICE_REALTIME_TOKEN_SCOPE=https://ai.azure.com/.default` (the scope Learn's examples use); check the role (section 6.3); a new assignment can take minutes |
| The reason is "The voice model endpoint or deployment was not found (HTTP 404)" | The deployment name is wrong, the deployment is on another account, or the endpoint host does not serve the realtime path | Check `VOICE_REALTIME_DEPLOYMENT`; set `VOICE_REALTIME_ENDPOINT` to the account's `openai.azure.com` host |
| The reason is "The voice model is limiting new connections (HTTP 429)" | The deployment's capacity or rate limit is used up | Wait, or raise the deployment's capacity (section 6.2); the hub allows two calls at once |
| The reason is "The voice model refused the session configuration: `<code>`" | The service did not accept the session the hub sent: the audio format, the transcription deployment, the voice or the tool definitions | Read the code and message after the colon. Try `VOICE_REALTIME_AUDIO=pcm16`, leave `VOICE_TRANSCRIPTION_DEPLOYMENT` empty, or choose another `VOICE_REALTIME_VOICE`; see the audio note in section 3.2 |
| The reason is "Timed out connecting to the voice model" or "Could not get an access token for the voice model" | The endpoint is not reachable from the hub, or the hub's identity cannot get a token | Check the endpoint host; check that the hub has `AZURE_CLIENT_ID` set and the role (section 6.3) |
| The call is answered but the assistant is silent, or you hear it and it does not hear you (no `model_error`) | One direction of the bridge: the audio format the model uses does not match what was asked, or the stream closed | Try `VOICE_REALTIME_AUDIO=pcm16`; run the dev demo to confirm that the bridge itself works |
| Only the assistant's side is in the transcript | No transcription deployment, or its name is not a transcription model | Set `VOICE_TRANSCRIPTION_DEPLOYMENT` to the deployment name (section 6.2) |
| Every call ends after about four minutes | Container Apps ingress cutting the WebSocket (the 240-second request timeout) | Run the check in section 6.8. If the check fails, the hub's 20-second pings are not enough and long calls need a different ingress path (not designed yet) |
| A call ended as voicemail but a person answered, or the reverse | Answering-machine detection is not always right | Expected sometimes; the call was ended and reported, so ask again |
| "The estimated spend limit ... would be exceeded" | The daily spend cap | Wait for older calls to pass 24 hours, or raise the user's cap within the hub's `VOICE_DAILY_SPEND_CAP_USD` |
| "A call is already in progress" or "the hub is already handling the most calls" | The per-user or per-hub concurrency limit | Wait for the call to end, or hang it up |
| A call vanished after a deployment | The hub restarted: live calls are hung up on shutdown, and orphaned records are marked failed | Do not deploy during a call |
| Calls from your number are labeled spam | A new, unregistered number | Twilio's Voice Integrity and STIR/SHAKEN (section 6.1) |

## 13. Adding a carrier

The hub talks to a carrier only through `TelephonyProvider` (`src/hub/src/telephony/provider.ts`). To add one (Teams Phone, a SIP trunk, another CPaaS):

1. Implement the interface in `src/hub/src/telephony/providers/<carrier>.ts`: `placeCall` (create the call; it resolves when the carrier accepted it, not when it was answered), `hangup` (idempotent), `verifyWebhook` and `verifyStream` (that carrier's signature check, built from `PUBLIC_BASE_URL`, never from the `Host` header), `parseEvent` (the carrier's status and answering-machine callbacks as `ProviderEvent`), `openStream` (that carrier's media-stream protocol on an accepted WebSocket, producing a `CarrierStream` in the declared `audioFormat`), `kind` and `audioFormat`.
2. Keep the three hooks. The carrier reaches the hub on `/hooks/telephony/status/:callId`, `/hooks/telephony/amd/:callId` and `/hooks/telephony/stream/:callId`, authenticated by its signature and, for the stream, the per-call token the call was created with. Refuse anything else.
3. Add a fake of the carrier to `testing.ts` that speaks its real protocol, like `FakeCarrier` does for Twilio, and test against it: signatures, the stream, DTMF, hang-up and every failure.
4. Wire it in `src/hub/src/wiring-features.ts`, add the value to the `VOICE_CARRIER` enum and the carrier's settings in `src/hub/src/config.ts`, and list the settings in `.env.example`, `src/hub/README.md` and this document.
5. If the carrier's audio is not 8 kHz mu-law, check the conversion path in `audio.ts`.

## 14. The dev-mode demo

With `AUTH_MODE=dev`, Settings > Phone calls has a **Play a demo call** button (`POST /api/dev/phone/demo`, which answers 404 in any other mode). It plays a scripted call through the real call bridge (the service, the session, the webhooks, the media stream, the Realtime client, approvals and events) against a fake carrier and a fake voice model that run inside the hub on loopback. You can watch the approval card, the live transcript, a phone menu, a hold, a question to you and the end of the call, with no real call and no cost. Everything it creates is labeled "Demo", it does not count against your limits, it starts no follow-up run, and it never touches a real carrier. It uses obviously fake numbers (`+1 555 555 0100` and `+1 555 555 0142`).

## 15. Sources

All read on 2026-12-11 unless noted.

Microsoft:

- Azure Communication Services retirement and breaking changes: <https://learn.microsoft.com/azure/communication-services/acs-retirement-and-breaking-changes-guide>
- Teams Phone extensibility: <https://learn.microsoft.com/azure/communication-services/concepts/interop/tpe/teams-phone-extensibility-overview>, <https://learn.microsoft.com/azure/communication-services/quickstarts/tpe/teams-phone-extensibility-server-outbound-call>, <https://learn.microsoft.com/azure/communication-services/concepts/interop/tpe/teams-phone-extensibility-faq>
- GPT Realtime API: <https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio>, <https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio-websockets>, <https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio-session-configuration>, <https://learn.microsoft.com/azure/foundry/openai/how-to/realtime-audio-sip>, <https://learn.microsoft.com/azure/foundry/openai/realtime-audio-reference>, <https://learn.microsoft.com/rest/api/microsoft-foundry/azureopenai/realtime>
- Voice Live: <https://learn.microsoft.com/azure/ai-services/speech-service/voice-live>; GPT-Live: <https://learn.microsoft.com/azure/foundry/openai/how-to/gpt-live>, and its G.711 session format (a required `rate` of 8000): <https://learn.microsoft.com/python/api/azure-ai-projects/azure.ai.projects.models.livesessionaudioformatpcmuparam>
- Azure Container Apps: <https://learn.microsoft.com/azure/container-apps/ingress-overview>, <https://learn.microsoft.com/azure/container-apps/connect-apps#transport-protocols>, <https://learn.microsoft.com/azure/container-apps/revisions>, <https://learn.microsoft.com/azure/container-apps/application-lifecycle-management>, <https://learn.microsoft.com/azure/container-apps/manage-secrets>
- Data privacy and abuse monitoring: <https://learn.microsoft.com/azure/foundry/responsible-ai/openai/data-privacy>, <https://learn.microsoft.com/azure/foundry/openai/concepts/abuse-monitoring>
- MAI Realtime 1 (2026-11-17): <https://microsoft.ai/news/introducing-mai-realtime-1/>; the Ignite model list: <https://microsoft.ai/news/microsoft-ignite-2026/>; MAI-Voice-2.1: <https://learn.microsoft.com/azure/ai-services/speech-service/mai-voices>

Twilio:

- Media Streams: <https://www.twilio.com/docs/voice/media-streams>, <https://www.twilio.com/docs/voice/media-streams/websocket-messages>, <https://www.twilio.com/docs/voice/twiml/stream>
- Calls API: <https://www.twilio.com/docs/voice/api/call-resource>; request signatures: <https://www.twilio.com/docs/usage/security#validating-requests>; answering-machine detection: <https://www.twilio.com/docs/voice/answering-machine-detection>
- Pricing: <https://www.twilio.com/en-us/voice/pricing/us>; billing increments: <https://help.twilio.com/articles/223132307-How-do-you-rou>; call log availability (2021 changelog): <https://www.twilio.com/en-us/changelog/changes-call-and-conference-log-availability>
- Geographic permissions: <https://www.twilio.com/docs/sip-trunking/voice-dialing-geographic-permissions>; errors <https://www.twilio.com/docs/api/errors/21215> and <https://www.twilio.com/docs/api/errors/21219>
- Trial accounts: <https://www.twilio.com/docs/usage/trials>, <https://www.twilio.com/docs/usage/trials/try-out-voice>, <https://help.twilio.com/articles/360036052753-Free-Trial-Account-Restrictions-and-Limitations>
- Phone numbers: <https://www.twilio.com/docs/numbers-and-senders/phone-number-senders>; Voice Integrity: <https://www.twilio.com/docs/voice/spam-monitoring-with-voiceintegrity/voice-integrity-onboarding/voiceintegrity-onboarding-in-the-twilio-console>
- Twilio's own sample for Media Streams with the GPT Realtime API (the session shape with `audio/pcmu`, the `response.output_audio.delta` event): <https://github.com/twilio-samples/speech-assistant-openai-realtime-api-node>

Other:

- Grok Bot calling and its reported terms (The GenAI Magazine, 2026-11-04): <https://thegenaimagazine.com/grok-bot-phone-calls-how-to-use-pricing-limits>
- GPT realtime 2.1 price list (third-party): <https://cloudprice.net/models/openai-gpt-realtime-2-1>
- Read from this subscription with read-only `az` commands: the Foundry account's deployments and endpoints, `az cognitiveservices model list` and `usage list`, the `Cognitive Services OpenAI User` role definition, and the Key Vault ARM secrets API (the 2024-11-01 REST specification has create, update, get and list for secrets, and no delete).


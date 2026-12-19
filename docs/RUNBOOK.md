# Runbook

## Native voice (GPT-Live-1.1 preview)

Native voice is opt-in for Bot conversations. Configure `LIVE_CHAT_ENABLED`,
`LIVE_CHAT_ENDPOINT` (HTTPS Azure OpenAI resource root), and
`LIVE_CHAT_DEPLOYMENT`; the default voice is `marin`. Existing Fast chat must
also be configured for tool-free delegated reasoning. Give the hub identity
resource-scoped Azure OpenAI inference access; credentials never reach the browser.

Select a **Call** button to start a voice call with one of the built-in personas (Assistant,
Comedian, Brainstorm partner, Call coach, Study buddy) and speak and listen concurrently, with native interruptions
and live speaker captions. Personas are defined on the hub (`liveChatPersonas.ts`); the browser sends only a persona
id, never instruction text, and every persona shares the same AI-disclosure, no-tools, and no-invented-facts rules.
The call bypasses Dragon playback and the dictation silence
timer. Headphones are recommended; custom echo cancellation is not implemented.
Starting a call stops dictation and buffered playback without deleting the draft. Typed Send,
mode/replay changes, Stop, leaving the conversation, microphone or connection failure,
and the five-minute deadline stop capture. Switching to another window (alt-tab) does not end a call. Nothing automatically restarts.

Voice time, including silence, is billable; WebRTC has a 15-second minimum.
One session per user, two hub-wide, and five starts per minute per user are allowed. Azure also
throttles call setup per deployment: capacity 1 allows one call start per 60 seconds, so raise the
`gpt-live-1.1` deployment capacity (the per-minute request rate scales with it) if calls are refused.
Saved native captions appear separately from normal chat messages. They can overlap,
are approximate, and are not authoritative completed turns. Raw audio is not stored.
An unconfirmed close is labeled explicitly: process/network failure can prevent
remote closure and final usage confirmation. Local timers are not an Azure spending cap.
Each persistence wait is bounded to two seconds; stalled storage reports incomplete
history but cannot hold a capture/session slot indefinitely. A known remote session
whose startup attachment fails gets one bounded cleanup attachment, never a new session.
Existing Fast chat/Dragon and Computer agent modes remain available.

How to run, inspect and fix BotDesk. Azure operations are in `docs/INFRA.md` section 8; this page covers the day-to-day and local parts.

## Run it

| Goal | Command |
|---|---|
| Develop (scripted model, local Chromium, reload on change) | `npm run build:web` once, then `npm run dev`. Open `http://localhost:8787` |
| Use the real model | Set `FOUNDRY_ENDPOINT` (and `FOUNDRY_DEPLOYMENT`), run `az login`, then `npm run dev` |
| Run the production bundle | `npm run build`, then `node src/hub/dist/main.mjs` with the environment you want. The bundle loads Playwright from `node_modules`, where only `src/computer-core` has it, so on a workstation the Bot's computer will not start from the bundle: use `npm start -w @botdesk/hub` there (or the container image, which installs it). |
| Dedicated Linux desktop (Windows) | `scripts\wsl-setup.ps1`, `npm run build:computer`, then `COMPUTER_BACKEND=local-linux-desktop` |
| Everything that checks it works | `npm run lint && npm run typecheck && npm test && npm run build && npm run e2e` |
| Real model, real browser | `FOUNDRY_ENDPOINT=... node scripts/live-e2e.mjs --start` (add `--suite wsl` for the Linux desktop) |

`AUTH_MODE=dev` (the default) is for one person on one machine: it listens on loopback only, and everybody is the same user. Use `AUTH_MODE=entra` behind Container Apps authentication for anything shared.

## Hands-free chat dictation

Enable **Hands-free auto-send** in the composer and choose **Silence** from 500 to 1000 milliseconds
(default 750). The preference is saved in this browser, but enabling it never opens the microphone.
Send or clear an existing typed draft first; turn hands-free off to append speech with manual dictation.

In a Bot's **Fast chat**, select **Dictate** once to start a continuous hands-free conversation.
The microphone pauses while waiting for the AI and while Dragon speaks, then resumes after the
matching reply finishes. With spoken replies disabled or unavailable, it resumes after the text
reply arrives. It never listens during playback. Select **Stop hands-free** to end the session.
Computer agent and Group chat remain one utterance per mic click: those replies do not provide a
reliable matching-turn completion signal for safely reopening the microphone.

Recognition results and the browser's speech-start/end events
reset the inactivity timer; a missing speech-end event never disables the result-inactivity fallback.
This measures recognition inactivity, not microphone audio levels, so a pause in transcription can
also end an utterance. After inactivity, BotDesk requests final recognition results
and waits for recognition to end before sending. A finalization delay can make the actual send later
than the selected silence duration. An unresolved interim tail is never automatically submitted.
This sends finalized text through the normal selected chat mode, not streamed microphone audio.

**Stop hands-free** (or **Stop dictation** in one-shot mode) keeps the recognized draft without sending.
**Send** remains a manual escape and ends the session;
review any provisional words first. Editing the draft, changing the silence setting, disabling
hands-free, hiding or leaving the conversation, muting voice, and starting reply playback cancel
pending recognition callbacks. Starting dictation stops Dragon playback and invalidates pending
autoplay; manual replay ends the hands-free session before audio can play. Recognition, send, and
playback errors end the session rather than retrying microphone access. A missing reply or stalled
playback ends the session after 90 seconds with an error. Select **Dictate** to start again.

Recognition and auto-send failures retain the draft. If a POST failed, use the failed message's
**Retry** or review the retained draft before sending again; do not do both. A missing final result
reports a review-and-send error instead of sending a truncated utterance.

This uses the existing browser Web Speech API service, with no new transcription provider. A
`network` recognition error after microphone permission is accepted is a service/network failure,
not proof of permission denial or blanket WebView2 incompatibility. On the reported Windows VDI,
standalone Edge dictation worked while the embedded host returned `network`; this feature does not
repair that host path. Physical microphone and speaker behavior still require a user-operated check
in a browser whose recognition service works.

## Where the data is

`BOTDESK_HOME` (default `%LOCALAPPDATA%\botdesk`, or `$XDG_DATA_HOME/botdesk`):

| Path | Holds |
|---|---|
| `botdesk.db` | Bots, conversations, memory, rules, routines, vault items (sealed) |
| `keys/` | The local master key. On Windows it is protected with DPAPI for the signed-in user |
| `computers/<userId>/` | The local browser profile and the workspace |
| `artifacts/<userId>/` | Attachments and thumbnails |
| `session-state/` | Sealed state of ephemeral computers (when Blob storage is not configured) |
| `wsl/` | The Linux desktop's token and disk |
| `outbox/`, mail files | Outgoing mail from the local provider |

- **Back up** the whole folder while the hub is stopped. **The master key matters most**: without it the vault cannot be decrypted. On Windows the key file only opens for the same Windows user, so a backup restored for another user loses the vault. In Azure the key lives in Key Vault (soft delete and purge protection are on).
- **Start fresh** by stopping the hub and deleting the folder.

## Operate a computer

From the UI (Computer panel) or the API:

| Action | UI (Settings, Computer controls) | API |
|---|---|---|
| Start, suspend (also automatic after 15 idle minutes by default, `COMPUTER_IDLE_SUSPEND_MINUTES`), stop | Start, Suspend, Stop | `POST /api/computer/start`, `/stop` |
| Rebuild it from its last saved data | Recover (also in the Computer panel when it needs attention) | `POST /api/computer/recover` |
| Fresh browser profile (sign-ins are dropped; files stay) | Reset | `POST /api/computer/reset` |
| Restrict where it can browse | Network policy | `PUT /api/computer/network-policy` |
| Switch backend (backends this hub cannot run are greyed out; `GET /api/computer/backends` lists what each needs) | Default backend | `PUT /api/computer/backend` |

POST calls need `Content-Type: application/json` (send `{}` when there is no body).

The WSL2 desktop has its own scripts: `scripts\wsl-status.ps1`, `wsl-start.ps1 [-Vnc]`, `wsl-stop.ps1`, `wsl-remove.ps1 -Yes`, `wsl-test.ps1`. To free its memory completely: `wsl --terminate botdesk-computer`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `computer_unavailable: The <backend> backend is not configured: set A, B` | The message names the missing settings. See the backend's table in `src/hub/README.md`, set them and restart the hub (it reads them at start). Settings greys such a backend out and refuses to save it, and a default saved earlier falls back to `COMPUTER_BACKEND`, so you only meet this message when `COMPUTER_BACKEND` itself is not configured |
| `The aca-sandbox backend is not wired in this build` | The registry has no factory for it. All six backends are registered in a normal build; this appears only in custom builds |
| Local browser does not start: "Executable doesn't exist" | `npm exec -w @botdesk/computer-core -- playwright install chromium` |
| `local-linux-desktop` says the distro or bundle is missing | Run `scripts\wsl-setup.ps1`, then `npm run build:computer`. Check `scripts\wsl-status.ps1` |
| Port 18080 or 2525 already in use | `WSL_PORT` moves the computer-server. A busy mail port only logs "smtp sink error" and disables inbound mail; set `MAIL_SMTP_PORT` (0 picks a free one) |
| A run seems stuck | An approval card or a take-over request is waiting for you (the conversation, or the Inbox). Background cards expire after 30 minutes. Use **Stop now** on the Bot to abort a run |
| A Bot asks you in chat instead of showing an approval card | Auto Review only raises cards when an action is attempted. The planner prompt tells the model to attempt requested actions; if you see this with a custom model, check `src/agent/src/runtime/prompt.ts` |
| Fill refused: `domain_mismatch` | The page's domain is not in the vault item's allowed domains. Edit the item's **Allowed domains** |
| Fill refused: `not_password_field` | The target is not a password input (a sign-in step that splits username and password across pages needs a click first) |
| `web_fetch` returns plain text without structure | The page extractor (`jsdom`, `@mozilla/readability`, `turndown`) is not installed next to the bundle. `npm ci` installs it in the repository; the hub image installs it too |
| `401` on `/api/me` in Azure | You are not signed in through Container Apps authentication, or you called an excluded path (`/api/health`, `/hooks/*`) |
| A dev hub is reachable from the network | Someone set `HOST=0.0.0.0` with `AUTH_MODE=dev`. The hub logs a warning at start. Stop it |
| After killing `npm run dev` on Windows a port stays busy | tsx starts the server as a child process. Kill the tree: `taskkill /PID <pid> /T /F` |
| `live-e2e` says to set `FOUNDRY_ENDPOINT` | The scenarios need the real model and an identity from `az login` with access to the resource |

### Dictation in an embedded browser or Windows VDI

Chat dictation uses the browser's Web Speech API. It does not use the hub's model or phone-call service, and an offline scripted hub does not make browser speech recognition work offline. An available `SpeechRecognition` constructor does not prove that its speech service is usable. The dictation error includes the browser's error code:

| Code | What to check |
|---|---|
| `not-allowed` / `NotAllowedError` / `SecurityError` | The browser or host disallowed speech input. Check the site's permission and Windows microphone privacy controls; this code alone does not identify which layer denied access |
| `audio-capture` | Audio capture failed. Check the input device in the **VDI guest's** Windows **Settings > System > Sound** and its input test; if unavailable there, ask the VDI administrator to verify microphone redirection |
| `network` | The recognition service's network communication failed. Check connectivity and administrator-managed proxy/network restrictions; changing microphone permissions is not a fix for this code |
| `service-not-allowed` / `NotSupportedError` | The requested speech service is unavailable or disallowed. Compare with standalone Edge; this is not proof of microphone denial or a blanket WebView2 limitation |
| `language-not-supported` | The recognition service does not support the browser's selected language. Check the browser language or try another browser with speech-recognition support |
| Other codes | Keep the exact code when reporting the failure. Do not infer microphone denial from a generic speech error |

1. Open the same `http://localhost:8787` URL in **standalone Microsoft Edge on the same VDI**, allow the site's microphone only if prompted and desired, and try Dictate. Success there narrows the failure to the embedded-host path, but does not distinguish host permissions from its speech service. Edge site permissions do not grant permissions to the separate embedded browser.
2. For a permission-related code, inspect **Settings > Privacy & security > Microphone** on the VDI guest, including **Microphone access** and **Let desktop apps access your microphone**. The local endpoint's remote-desktop client also needs microphone access for redirection. If organization-managed, ask the administrator; do not bypass policy.
3. WebView2 hosts can handle permission requests and replace the normal permission UI. If standalone Edge works but the embedded browser fails, report the exact error to the host application's support team rather than assuming an Edge settings change will fix the host.
4. If the guest's input test fails, ask the administrator to check the remote-desktop client's microphone redirection and session-host policy. For Azure Virtual Desktop, microphone redirection uses `audiocapturemode:i:1`; a restrictive host policy still takes precedence. Teams with media optimization can work independently of this redirection, so working Teams is not proof that ordinary guest applications have an input device.

A successful OS microphone test is relevant only to the machine where it ran. A local microphone-use indicator does not establish the embedded browser's permission state or speech-service availability. Record the error code, test location, and standalone Edge comparison before attributing the failure to Windows, VDI, or WebView2.

References: [speech error codes](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognitionErrorEvent/error), [WebView2 host permissions](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/overview-features-apis#browser-features), [Windows microphone controls](https://support.microsoft.com/en-us/windows/privacy/turn-on-app-permissions-for-your-microphone-in-windows), and [VDI audio redirection and Teams optimization](https://learn.microsoft.com/en-us/azure/virtual-desktop/redirection-configure-audio-video).

### Fast chat and spoken replies

These are separate from browser dictation and phone calls. Fast chat sends text to Foundry; the hub sends the resulting reply text to Azure Speech. Neither step needs microphone permission.

1. Deploy a conversational model on the existing `FOUNDRY_ENDPOINT`, set `FAST_CHAT_ENABLED=true` and `FAST_CHAT_DEPLOYMENT` (default `gpt-5.4-mini`). Computer agent retains `FOUNDRY_DEPLOYMENT`. Groups, routines, and callers omitting `chatMode` retain the agent path. Fast chat rejects attachments and has no tools.
2. Use a Speech resource in a supported voice region. Set both `SPEECH_REGION` and the resource's actual ARM ID as `SPEECH_RESOURCE_ID`; grant the hub's Azure identity **Cognitive Services Speech User** at that resource. Local development uses `az login` through `DefaultAzureCredential`; no Speech key is needed. The default `SPEECH_VOICE` is `en-US-Tiana:DragonHDFlashLatestNeural`. Confirm regional availability in the live voice catalog before changing it; the app never silently substitutes a voice.
3. Rebuild the PWA with `npm run build:web`, then restart the hub (including after `.env` edits). If the installed PWA offers **Reload**, apply that update. `GET /api/chat/capabilities` reports configuration availability, not a live authentication or service probe.
4. Choose **Fast chat** and send text. **Speak fast replies** is a local browser preference. Only new fast turns initiated in that tab can autoplay; reloading or loading history does not read old replies. Stop, mute, a new turn, mode change, or leaving the conversation cancels playback. **Read aloud** can also read existing bot text.

Speech synthesis is authenticated through `POST /api/messages/:messageId/speech` with `{}`. It accepts only the caller's stored bot replies, not arbitrary supplied text. Limits: 8,000 text characters, 4 MiB MP3 output, 45-second synthesis timeout, two concurrent syntheses per hub, and 20 requests per minute per user. Fast chat uses at most 12 prior text turns (4,000 characters each) and 1,200 output tokens, with a 45-second model timeout. Audio is buffered, not streamed.

Model and Speech usage are separately billable. Replay reuses up to eight synthesized replies in memory within the current conversation view; eviction, navigation, or reload may cause another paid synthesis. Limits are not a dollar cap. Uncheck **Speak fast replies** to avoid automatic synthesis; remove the Speech settings to disable the endpoint. Existing compute/resource charges are unaffected.

| Symptom | Action |
|---|---|
| Speech 401 or 403 | Check the hub identity's Azure sign-in, its resource-scoped role, and that the ARM ID matches the Speech resource; allow time for role propagation |
| Speech 429, busy, timeout, or regional voice error | Retry later; check Speech quota, resource networking, and the live voice catalog in the configured region |
| Text appears but no sound | Check **Speak fast replies**, the browser/VDI output device and volume. If autoplay is blocked, select **Play reply**. The error appears above the composer; text is not discarded |
| Fast chat fails | Check the mini deployment and Foundry access. There is no hidden switch to demo mode or another model; Computer agent remains a separate explicit choice |

Voice availability and authentication: [Dragon HD voices](https://learn.microsoft.com/azure/ai-services/speech-service/high-definition-voices), [Speech REST API](https://learn.microsoft.com/azure/ai-services/speech-service/rest-text-to-speech), and [Microsoft Entra authentication](https://learn.microsoft.com/azure/ai-services/speech-service/how-to-configure-azure-ad-auth).

## Routines and mail

- The scheduler runs inside the hub and takes a lease, so run **one replica** (the Bicep template sets min and max to 1). Rate limits are per replica.
- Webhook keys are shown only when you create or rotate a routine's trigger. Rotate from the routine's page if one leaks.
- Local mail: the hub runs a small SMTP sink on `127.0.0.1:2525` (`MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`) and writes outgoing mail as `.eml` files. Mail without the development header `X-BotDesk-Authenticated: pass` counts as unauthenticated and its content is withheld from the Bot. In Azure use `MAIL_PROVIDER=graph` (`docs/INFRA.md` section 10).

## Phone calls (optional)

Off by default (`VOICE_CALLS_ENABLED`, and each user's own setting). Everything is in `docs/VOICE-CALLS.md`; the short version for operating it:

- Live calls are held in memory by the single replica, so **do not deploy or restart during a call**: shutdown hangs up every live call.
- To stop calls: turn the user's **Settings > Phone calls** off (hangs up their calls), or `azd env set ENABLE_VOICE_CALLS false` and `azd provision` (section 6.10 of that document has the rest of the undo, including rotating the Twilio auth token).
- `node scripts/live-voice-check.mjs <hub url>` checks the carrier endpoints of a deployed hub without placing a call. A webhook that answers 403 for Twilio usually means `PUBLIC_BASE_URL` is not the exact `https://` origin Twilio calls.
- Calls cost money (the carrier and the voice model bill by the minute, a hold included). The estimates on the approval card are not a bill: compare Twilio's usage page and Azure's.
- Rotate the Twilio auth token in Twilio, store the new value in Key Vault as `twilio-auth-token` (run `scripts/store-twilio-token.ps1`; details in `docs/VOICE-CALLS.md` section 6.5), and expect the hub to restart.

## Before and after an upgrade

1. `npm run lint && npm run typecheck && npm test` on the new version.
2. For Azure: `azd provision --preview`, then `azd provision`, then `azd deploy`. The hub restarts; running computers are unaffected, and an ephemeral session's state is restored from its last checkpoint (at most five minutes old).
3. The shared contracts in `src/shared` are meant to change additively; read their diff when you upgrade.

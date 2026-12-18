# Runbook

How to run, inspect and fix BotDesk. Azure operations are in `docs/INFRA.md` section 8; this page covers the day-to-day and local parts.

## Run it

| Goal | Command |
|---|---|
| Develop (scripted model, local Chromium, reload on change) | `npm run build:web` once, then `npm run dev`. Open `http://localhost:8787` |
| Use the real model | Set `FOUNDRY_ENDPOINT` (and `FOUNDRY_DEPLOYMENT`), run `az login`, then `npm run dev` |
| Run the production bundle | `npm run build`, then `node src/hub/dist/main.mjs` with the environment you want |
| Dedicated Linux desktop (Windows) | `scripts\wsl-setup.ps1`, `npm run build:computer`, then `COMPUTER_BACKEND=local-linux-desktop` |
| Everything that checks it works | `npm run lint && npm run typecheck && npm test && npm run build && npm run e2e` |
| Real model, real browser | `FOUNDRY_ENDPOINT=... node scripts/live-e2e.mjs --start` (add `--suite wsl` for the Linux desktop) |

`AUTH_MODE=dev` (the default) is for one person on one machine: it listens on loopback only, and everybody is the same user. Use `AUTH_MODE=entra` behind Container Apps authentication for anything shared.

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

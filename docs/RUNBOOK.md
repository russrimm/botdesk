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

## Hands-free chat dictation

Enable **Hands-free auto-send** in the composer and choose **Silence** from 500 to 1000 milliseconds
(default 750). The preference is saved in this browser, but enabling it never opens the microphone.
Send or clear an existing typed draft first; turn hands-free off to append speech with manual dictation.

Select **Dictate** for one utterance. Recognition results and the browser's speech-start/end events
reset the inactivity timer; a missing speech-end event never disables the result-inactivity fallback.
This measures recognition inactivity, not microphone audio levels, so a pause in transcription can
also end an utterance. After inactivity, BotDesk requests final recognition results
and waits for recognition to end before sending. A finalization delay can make the actual send later
than the selected silence duration. An unresolved interim tail is never automatically submitted.
This sends finalized text through the normal selected chat mode, not streamed microphone audio.

**Stop dictation** keeps the recognized draft without sending. **Send** remains a manual escape;
review any provisional words first. Editing the draft, changing the silence setting, disabling
hands-free, hiding or leaving the conversation, muting voice, and starting reply playback cancel
pending recognition callbacks. Starting dictation stops Dragon playback and invalidates pending
autoplay; starting playback stops capture before audio can play. There is no automatic microphone
rearming after a reply: select **Dictate** again for the next utterance.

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

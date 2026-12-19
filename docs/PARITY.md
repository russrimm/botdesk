# Grok Bot parity map

How each Grok Bot capability is implemented in BotDesk, and which Microsoft service covers it natively.
Grok Bot behavior is taken from its public documentation (`docs.grok.com/grok-bot`, launch post of Aug 11, 2026).
Microsoft facts were verified on Microsoft Learn in December 2026; preview items are labeled.

**Status legend**

| Mark | Meaning |
|---|---|
| ✅ | Built and tested in this repository |
| 🟡 | Built against the documented API; **not validated live** here (needs a tenant feature or Azure resources) |
| 🧩 | Covered by a Microsoft service you configure (no custom code needed) |
| 🗺 | Roadmap / out of scope for this build |

> Statuses reflect the last verification run (see **Verification evidence** at the end). Treat anything not marked ✅ as unproven.

## 1. The computer

| Feature | Grok Bot | BotDesk | Microsoft-native option | Status |
|---|---|---|---|---|
| Persistent per-user computer (browser + CLI + files) | One cloud computer per user; sign-ins and files persist; works while the laptop is closed | `Computer` interface; ACA Sandbox (suspend/resume, snapshots, Blob volume) as the primary Azure backend | ACA Sandboxes (GA) · Windows 365 for Agents (pooled Cloud PCs) · Copilot Studio hosted browser / Cloud PC pool (preview) | ✅ local Chromium and a dedicated WSL2 Linux desktop · 🟡 Azure |
| Shared by all Bots; one screen per Bot | Each Bot has its own screen; parallel Bots; one computer-use task per screen | `openScreen({botId})`; `ComputerPort` leases enforce one CU task per screen; browser screens are parallel tabs, a `desktop` screen is exclusive | Cloud PC pools are per-session, not per-Bot | ✅ |
| Watch live | Computer preview in the conversation | `/ws/screens/:id` JPEG frames; thumbnails in the transcript | Playwright Workspaces Live View · W365 ScreenShare viewer | ✅ |
| Take over / "I'm done" | Take control for SSO, passkey, CAPTCHA, QR, bank verification | Take-over cards; human input forwarded while the agent is paused; embeds for vendor viewers | W365 Computer-TakeControl (`ScreenShareViewer`) · Playwright Workspaces live view | ✅ forward-input · 🟡 embeds |
| Update / Recover / Reset | Settings → Computer | `/api/computer/{recover,reset}` | Sandbox snapshots; W365 reset on release | 🟡 |
| Durable synced copy | Computer data synced off-box | Blob state snapshots + Sandbox volume | Sandbox volumes / snapshots | 🟡 |
| Hardware isolation between users | Dedicated, hardware-isolated computers | One Sandbox microVM (or session) per user | ACA Sandboxes / dynamic sessions are Hyper-V isolated | 🟡 |
| Local-computer execution, gated | Ask every time / Always / Never | `localExecution` setting; shell on local backends off unless allowed | n/a | ✅ |
| Route traffic via your desktop, hardware keys | Optional | — | Entra Private Access (W365) | 🗺 |

## 2. Signing in without exposing credentials

| Feature | Grok Bot | BotDesk | Microsoft-native option | Status |
|---|---|---|---|---|
| Vault (logins, contact info, secrets) | Write-only; Bot never sees passwords | Envelope-encrypted vault; write-only API; `vault_fill` injects into the page | Playwright Workspaces **secret store** (preview): Key Vault secrets referenced by name, domain-bound, server-side injection · Copilot Studio computer use credentials (Key Vault) | ✅ |
| Domain-bound fill | — (not documented) | Fill refused unless the frame's eTLD+1 is allowed; password fields verified | Secret store domain allow-listing | ✅ |
| Secure Forms and secure secret cards | Values filled into the page, never shown to the Bot | `secure_form` card + `secure_fill`; values held in memory with TTL, optional save to Vault | — | ✅ |
| TOTP and email OTP | One-time codes from connected mail or the Bot's own inbox | RFC 6238 TOTP in the vault; `email_search`/`email_read` | — | ✅ |
| Handoff for SSO / passkey / CAPTCHA | Hand the computer to the human | `request_takeover` | Web Bot Auth for CAPTCHA (preview, Playwright Workspaces) | ✅ |
| Password manager (1Password) | Connected integration | — | — | 🗺 |
| Cards and payments | Order cards, wallets, batch payments | Out of scope | — | 🗺 |

## 3. Computer-use agent

| Feature | Grok Bot | BotDesk | Microsoft-native option | Status |
|---|---|---|---|---|
| Computer-use loop | Operates any app/site UI | Responses API **GA `computer` tool** (`gpt-6-luna`); batched actions; `pending_safety_checks` → approval cards | Foundry computer use tool (GA) · Copilot Studio computer use | ✅ |
| Semantic browsing | — | Accessibility-snapshot tools (cheaper, more reliable) alongside pixel mode | Foundry Browser automation tool (GA) · Playwright Workspaces remote MCP | ✅ local · 🟡 hosted |
| Research | Reads sites, X, apps; drafts answers | `web_search`, `web_fetch` (SSRF-protected), `browser_*`, report files in `/workspace`, untrusted-content hygiene | Foundry web tools · Copilot Researcher computer use | ✅ |
| Desktop applications | Runs apps on its Linux computer | `desktop` screen via xdotool on the Linux desktop image (openbox + xterm verified live; LibreOffice optional) | W365 Cloud PCs (Windows apps) · Copilot Studio Cloud PC pool (preview) | ✅ WSL2 desktop · 🟡 Azure and Windows |

## 4. Bots, memory, collaboration

| Feature | Grok Bot | BotDesk | Status |
|---|---|---|---|
| Many Bots with one job; primary Bot | Roster, pin, sections, hide, duplicate | Same | ✅ |
| Memory | Per-Bot preferences, rules, dated work log; shared user facts; remember/forget | `MemoryPort` + `remember`/`forget`; credential-looking text rejected | ✅ |
| Group chats, `@mentions`, Bot-to-Bot messaging | Bots coordinate and assign ownership | Groups + `message_bot`/`group_post` with hop and rate limits | ✅ |
| Initiative | Suggests routines (Add / Dismiss), flags broken apps | Suggestion cards from the primary Bot | ✅ |
| Team Bots, templates, marketplace | Shared Bots, public templates | — | 🗺 |

## 5. Apps, connectors, mail

| Feature | Grok Bot | BotDesk | Microsoft-native option | Status |
|---|---|---|---|---|
| Connect apps / MCP | OAuth app catalog; remote + command MCP; tokens held off the computer | Connector manager: catalog + custom remote MCP (headers/OAuth); tokens held by the hub | Copilot Studio connectors / MCP · Agent 365 | ✅ remote · 🟡 command |
| Bot email address | `name@mail.grokbot.com`, plus-aliases, search/read/send, drafts-first from routines | Local SMTP sink (dev) and Microsoft Graph mailbox provider; same rules and limits | Exchange Online shared mailbox + Graph | ✅ local · 🟡 Graph |
| Search/read X | Public X access | Generic `web_search`/`web_fetch` | — | 🗺 |
| Hand off coding to cloud agents | Cursor Cloud Agents | Via a connector (GitHub Copilot coding agent) | GitHub Copilot coding agent | 🗺 |

## 6. Skills, routines, teaching

| Feature | Grok Bot | BotDesk | Status |
|---|---|---|---|
| Skills | Reusable instructions shared by all Bots | Skills (markdown with the standard sections), per-Bot enablement | ✅ |
| Skill catalogs | — | Skills > Import skills: awesome-copilot and other GitHub repositories that follow the Agent Skills layout; menu, search, raw-source preview, drafts that keep their origin (`docs/SECURITY.md`) | ✅ against public GitHub (the optional token: fakes only) |
| Routines | Schedule (≥5 min), events (Slack, GitHub, Teams, Linear, Sentry, PagerDuty, Bot email, Gmail, webhook, watch a page/app), Test, run history, pause/resume, limits | Schedule, webhook, Bot email, watch (page/app), generic event; same limits (`LIMITS.routines`) | ✅ (provider-specific event adapters 🗺) |
| Teach by demonstration | Record up to 10 minutes of computer use → draft skill | Take-over recording with target descriptions → model drafts a skill | ✅ |

## 7. Safety and approvals

| Feature | Grok Bot | BotDesk | Status |
|---|---|---|---|
| Auto Review | Model-based review of every action | Deterministic pre-pass + model reviewer; built-in hard denies | ✅ |
| Custom rules | ≤20 Ask first + ≤20 Allow; Ask first wins | Same limits and precedence | ✅ |
| Approval cards | Allow once / Always allow / Deny; background cards expire in 30 min | Same | ✅ |
| Prompt-injection defense | Only the user's messages are instructions | Untrusted wrapping, instruction hierarchy, `prompt_injection_suspected` warnings, model safety checks | ✅ |
| Drafts first | Outgoing mail from routines waits as a draft | Same | ✅ |
| Network policy, inference hooks, audit export, SSO/SCIM | Enterprise | Network policy per computer (enforced in-browser and by Sandbox egress rules); audit log; no export/SCIM | partial · 🗺 |

## 8. Clients

| Feature | Grok Bot | BotDesk | Status |
|---|---|---|---|
| Desktop + mobile apps | macOS/Windows/Linux, iOS/Android | Responsive **PWA** (installable), take-over works on touch | ✅ |
| Notifications | Push when a Bot finishes or needs you | Web Push (VAPID) + in-app notifications | ✅ |
| Dictation / voice chat / voice memos | Yes | Dictation (Web Speech API). Voice chat and voice memos 🗺: not built. The shared Foundry account has no Realtime model and its region (`eastus`) offers none; a separate voice account created for phone calls has one (`docs/VOICE-CALLS.md` section 6.2) | ✅ dictation · 🗺 voice |

## 9. Phone calls

Grok Bot's calling was announced on 2026-11-04. Its behavior below comes from a magazine article that reviewed Grok's terms and demos (The GenAI Magazine, 2026-11-04), not from Grok's own documentation, and nobody here placed a Grok Bot call. The full comparison is in `docs/VOICE-CALLS.md` section 1.

| Feature | Grok Bot | BotDesk | Microsoft-native option | Status |
|---|---|---|---|---|
| Phone calls: dial a business, wait on hold, press menu keys, get transferred, live transcript, ask the owner mid-call, stop before commitments | Reported from demos | The `phone_call` tool: Twilio Programmable Voice behind a carrier-neutral `TelephonyProvider` port, a Foundry speech-to-speech model over the Realtime WebSocket protocol, an approval card for every call, a spend cap and per-user limits, a dev-mode demo. Off by default (`VOICE_CALLS_ENABLED` and a per-user setting) | Teams Phone extensibility (Teams Phone licensing; possible later through the provider port) · Voice Live API (a managed alternative to the direct Realtime WebSocket) · Azure Communication Services telephony is retiring on 2028-09-30 and closed to new tenants for phone numbers | 🟡 implemented behind a flag; verified against fakes only |
| Disclosure, prohibited uses, recipient consent | The terms: calls identify as made by a virtual assistant and keep that disclosure, may be recorded; no marketing or mass calls, impersonation, harassment, fraud or emergency-service use; the caller needs the recipient's permissions | The same rules adopted. The AI disclosure is the first thing said on every answered call and is fixed in code; emergency numbers, premium-rate numbers and non-US/Canada +1 numbers are refused; no recording; the owner is responsible for consent and lawful use | n/a | ✅ the code · owner for the rest |

## Where Microsoft already ships pieces of this

| Service | What it gives you | Status (Learn, Dec 2026) |
|---|---|---|
| Foundry **computer use tool** | The CUA loop contract (`{"type":"computer"}`, batched actions, safety checks) | GA |
| Foundry **Browser automation tool** + Playwright Workspaces | Managed isolated browser, Live View, Key Vault secret store, Web Bot Auth | Tool GA; secret store + Web Bot Auth preview |
| Copilot Studio **computer use** | Hosted browser, Cloud PC pool, bring-your-own machine; credentials in Key Vault | Hosted browser + Cloud PC pool preview |
| **Windows 365 for Agents** | Pooled Entra-joined Cloud PCs, check-out/check-in, MCP "Computer-Do", human take-over viewer, Intune/Defender/Purview governance, Agent 365 | Available; capabilities labeled per feature on Learn |
| **ACA Sandboxes** | Stateful microVMs: suspend/resume, snapshots, volumes, ingress ports, egress policy | GA |
| **ACA dynamic sessions** | Ephemeral Hyper-V isolated custom containers | GA |
| Foundry **GPT Realtime API** and **Voice Live API** | Speech-to-speech over WebSocket (the Realtime API), or the managed Voice Live API with noise suppression and end-of-turn detection | GPT realtime models are generally available in the regions that list them (`eastus2`, `swedencentral`, `westus3`, `francecentral`; not `eastus`); `microsoft-realtime-flash-1` in Voice Live is preview; MAI Realtime 1 is a limited-access preview |

## Design differences worth knowing

1. **Per-user computer, per-Bot screens.** Like Grok Bot, isolation between Bots is *not* a security boundary: they share cookies, files, and Vault. Isolation is between users.
2. **Secrets are injected, not shown.** After injection the page can read them (as with any password manager); domain binding limits where that can happen.
3. **Semantic first.** Reading and research prefer accessibility snapshots; pixel mode is for UIs that need it.
4. **Provider-pluggable.** Every backend implements one interface; adding Copilot Studio-hosted agents or another cloud means writing an adapter.

## Verification evidence

What was actually run, and what was not. Commands are in the root `README.md`.

| What | Result | Where |
|---|---|---|
| Unit and integration tests (agent, computer-core, computer-server, hub, web, demo site) | 2010 passing in 115 files | `npm test` |
| Lint, typecheck (all workspaces), build (PWA + hub bundle) | Clean | `npm run lint`, `npm run typecheck`, `npm run build` |
| Browser E2E of the real PWA against a real hub (scripted model, `mock` computer): chat, approval Allow once / Deny, drafts first, take-over accept / decline, write-only vault | 7 passing | `npm run e2e` |
| **Live model + real Chromium**, demo site: sign in with vault password + TOTP, approval before "Send report", human take-over over the screen socket, prompt-injection page, research, secret-leak scan of events, messages, vault API and audit log | 17 of 17 checks (repeated runs) | `node scripts/live-e2e.mjs --start` |
| **Live model + dedicated WSL2 Linux desktop** through the hub: shell (approval for local execution; real hostname and kernel), a desktop app (xterm, via the openbox menu) writing a file the test reads back from Windows, browser research on the real web | 7 of 7 checks | `node scripts/live-e2e.mjs --start --suite wsl` |
| Bicep build and lint, `az deployment sub validate`, what-if, `azd provision --preview` | Clean | `docs/INFRA.md` section 12 |
| **Real Azure deployment** (`botdesk-dev`, private networking): provisioning twice, the hooks (Entra app via Graph, Key Vault secrets via ARM, Easy Auth), both images built in ACR Tasks, the hub deployed and healthy, sign-in redirect and 401 behavior at the edge, live role verification | Passing | `docs/INFRA.md` section 12 |
| **From inside the deployed environment as the hub identity** (one-off job): private DNS for Cosmos DB, Key Vault and Blob; Cosmos create, read and delete; blob put, get and delete; Key Vault wrap and unwrap; a real Foundry `gpt-6-luna` call; outbound internet | 8 of 8 checks | `docs/INFRA.md` section 12 |
| Hub bundle started in the image's runtime layout (only the pinned externals installed): health, scripted chat, `web_fetch`, extractor modules resolve | Passing | reproduced by hand, see `docs/INFRA.md` |
| Phone calls: the bridge, dial policy, approvals and their fingerprint, webhook and stream security checks, hold and silence handling, answering-machine hang-up, the follow-up run and the UI, against `FakeCarrier` (Twilio's REST API, signed webhooks and Media Streams protocol) and `FakeRealtimeServer` (the Realtime protocol) | Automated tests only (counted in the `npm test` totals above); nothing run against a live service | `npx vitest run src/hub/src/telephony`, `docs/VOICE-CALLS.md` |

Not validated against live services (built against the documented APIs and tested with in-process fakes): the ACA session provisioner (the pool is off), Playwright Workspaces (`foundry-browser`), the session API route of Windows 365 for Agents (`w365-agents`; it needs a partner registration), the hub's own Cosmos DB, Key Vault and Blob providers (their endpoints and roles are proven with direct calls, but nobody has signed in to run the hub's code paths), the Microsoft Graph mail provider, and the Windows 365 and Playwright viewer embeds. Phone calls are not validated live end to end: real Twilio, MAI Realtime 1, a real phone, the hub calling a Realtime deployment with its own managed identity, and a WebSocket held open past 240 seconds through Container Apps ingress have not been tried. On 2026-12-13 a laptop probe with the hub's own realtime client passed five checks against a real deployment (a separate voice account in `eastus2`, `docs/VOICE-CALLS.md` section 6.2). The Windows 365 gateway route (the Agent 365 Tooling Gateway) was validated live on 2026-12-06 and 2026-12-08, with real Cloud PC sessions (the desktop, shell and Edge tools); it has no human take-over, and the managed identity as the blueprint's credential, several sessions of one agent user and the file tools (no Python on the plain image) are untested.

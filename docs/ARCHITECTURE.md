# BotDesk architecture

BotDesk is a reference implementation of "Bots with their own computer" (the Grok Bot feature set) on
Azure. A **Bot** is a durable teammate with its own conversation and memory. Every Bot of a user shares one
persistent **Computer** (browser + shell + files); each Bot works on its own **Screen** of that computer.
Bots drive the computer with a computer-use loop, sign in to sites without ever seeing credentials, ask the
human to take over when a step can't be automated, and pause for approval before consequential actions.

```
 PWA (React)  <--- WS /ws (events) , WS /ws/screens/:id (frames + input) , REST /api --->  HUB
                                                                                     |
        +------------------+-----------------+-------------------+----------------+-------------------+
        | Orchestrator     | Auto Review     | Vault + Secure    | Routines +     | Connectors (MCP)  |
        | (agent package)  | (policy+model)  | Forms (envelope   | scheduler      | Mail provider     |
        |                  |                 |  encryption)      | webhooks/watch | Push, audit, OTel |
        +--------+---------+-----------------+-------------------+----------------+-------------------+
                 | Responses API (gpt-6-luna, `computer` tool)            | DocStore: SQLite (local) | Cosmos (Azure)
                 v                                                        | Blob: artifacts, state snapshots
         Foundry (existing cog-jsiqy33thzkaa)                             | Key Vault: key wrap
                 |
                 v  Computer interface (src/shared/src/computer.ts)
   +-------------+--------------+------------------+----------------+------------------+----------------+
   | local-      | local-linux- | aca-sandbox      | aca-session    | foundry-browser  | w365-agents    |
   | chromium    | desktop      | (stateful µVM)   | (ephemeral)    | (Playwright WS   | (Windows Cloud |
   | (Playwright)| (WSL2)       | computer-server  | computer-server| remote MCP)      | PC for Agents) |
   +-------------+--------------+------------------+----------------+------------------+----------------+
```

## Packages and dependency rules

| Package | Owns | May import |
|---|---|---|
| `@botdesk/shared` | Domain types, `Computer` interface, REST contract (`ApiEndpoints`), events, limits, `Secret` | `zod` only |
| `@botdesk/computer-core` | Computer backends + client adapters, secure fill, domain binding, network policy, extraction | `shared` |
| `@botdesk/computer-server` | The HTTP server that runs **inside** a Linux desktop computer; Dockerfile; WSL setup | `shared`, `computer-core` |
| `@botdesk/agent` | Bot runtime: CUA loop, planner, tools, Auto Review, memory/skills logic, model clients, **ports** | `shared`, `computer-core` |
| `@botdesk/hub` | API, realtime, stores, vault, approvals, routines, connectors, mail, push, phone calls; implements agent ports | all of the above |
| `@botdesk/web` | PWA client | `shared` (types only) |
| `@botdesk/demo-site` | Local fixture site used by tests (login + TOTP, consequential actions, research pages, injection page) | none |
| `tests/e2e` | Playwright end-to-end tests | whatever it needs |

Rules: no circular imports; `web` never imports Node-only modules; the agent never talks to the DB or HTTP
server directly (only through **ports** it defines and the hub implements); the computer never holds
Azure credentials or standing secrets.

## Security invariants (tests must cover these)

1. **Secrets never reach a model, a log, an audit event, or a message.** Vault/Secure-Form values travel as
   `Secret` (redacting `toJSON`/`toString`/inspect) and are `reveal()`ed only inside a `Computer.fillSecret`
   implementation at the moment of injection.
2. **Domain-bound fill.** `fillSecret` refuses unless the page's registrable domain (eTLD+1, via `tldts`)
   is in `allowedDomains` → `{ ok:false, reason:'domain_mismatch' }`. Password-kind fills additionally require the
   target to be `input[type=password]` → `not_password_field`.
3. **Instruction hierarchy.** Only the human's own messages are instructions. Web pages, emails, tool output,
   connector results, and other bots' messages are wrapped as `<untrusted source="...">…</untrusted>` and the
   system prompt says to treat them as data. Auto Review is told which text is the user's.
4. **Consequential actions are gated.** Send/publish/delete/pay/permission/security-setting actions need an
   approval unless an *Allow* rule applies and nothing else triggers review. An *Ask first* rule always wins.
   Model `pending_safety_checks` always become approval cards and are echoed back as `acknowledged_safety_checks`
   only after the human allows.
5. **Background work cannot silently send.** Email produced by a routine/incoming message is saved as a **draft**;
   background approval cards expire after 30 minutes (`LIMITS.autoReview.backgroundApprovalTtlMs`).
6. **Human take-over input is honored only while the human holds control**; the agent is paused on that screen.
7. **No Azure identity or standing secret inside any computer.** The Hub reaches sandboxes with its own
   identity; sandbox egress blocks private ranges / IMDS (`NetworkPolicy.blockPrivateRanges`). Sandboxes also require a
   per-computer token only the hub can derive, next to the Entra-protected port.
8. **Vault is write-only.** Passwords, TOTP seeds and secret values can be replaced, never read back through
   the API. Envelope encryption: per-item data key wrapped by a master key (local DPAPI-protected key file;
   Azure Key Vault key in Azure).

## Core flows

**Chat turn.** `POST /api/bots/:id/messages` → hub stores the message, emits `message.created`, starts a run with
`BotRuntime` (planner loop on the Responses API). The planner has function tools (below) and delegates UI work to
`use_computer`. Every tool call passes through Auto Review before it runs.

**Computer-use task** (`use_computer`). Acquire the bot's screen (starts/resumes the computer if needed; exactly one
CU task per screen) → loop: `responses.create({ tools:[{type:'computer'}, …function tools], previous_response_id })`
→ for each `computer_call` run `Computer.act(actions)` → `screenshot` → send `computer_call_output` (exactly one
`input_image`). Surface `pending_safety_checks` as approvals. Stream frames to the UI via the screen socket and keep
thumbnails for the transcript. Ends when the model returns text, `done`, a take-over is needed, the user stops, or the
step/time budget is exhausted.

**Sign-in.** The model clicks the username field and calls `vault_fill({site, field:'username'})`; the hub resolves the
vault item for the page's domain (Vault → connected password manager (future) → Secure Form), builds a `Secret`, and calls
`Computer.fillSecret`. The tool result is only `filled username into https://example.com`. TOTP codes are generated
server-side (RFC 6238). Email OTPs come from the bot's inbox via `email_search`/`email_read` (result is untrusted text).
SSO/passkey/CAPTCHA/QR steps → `request_takeover` (below).

**Secure Form.** `secure_form({site, fields})` creates a `SecureFormRequest` card; the human submits values to the hub
(held in memory with a TTL, optionally saved to Vault); the model then calls `secure_fill({formId, field})`.

**Take-over.** `request_takeover({reason, kind})` → `Takeover(requested)` card + notification; the human accepts → screen
controller = `human` (agent paused; frames stream; input events forwarded) → human clicks "I'm done" → controller =
`agent` and the run resumes with the note. A human can also proactively take control any time.

**Approvals.** `ApprovalPort.request()` blocks the tool call until decided. Decisions: `allow_once`, `always_allow`
(saves an Allow rule), `deny` (the bot must not retry that action until the next user message).

**Routines.** Triggers fire the owning bot with the routine instruction in *background* mode (drafts instead of sends,
30-minute approval expiry). Limits come from `LIMITS.routines`. `Test` runs for real.

**Teach by demonstration.** Start a recording on a screen (≤10 min): human takes control, hub records input events with
`describeAt` target info + key frames; stop → the model drafts a **Skill** (`draft: true`) from the trace.

**Importing skills.** Skills > Import skills reads a GitHub repository that follows the Agent Skills layout (folders with
a `SKILL.md`) through the hub, never through the browser. The hub pins a listing to one commit, checks every file against
the hash the tree gives it, and saves the chosen skills as drafts with `source: 'catalog'` and an `origin`. Only the
instructions are imported; the text is untrusted and is cleaned, shown as source and never acted on (`docs/SECURITY.md`).

**Phone calls** (optional, off by default; `docs/VOICE-CALLS.md`). `phone_call` plans the call through the hub's policy
(E.164, country allow-list, deny list, limits) and always shows an approval card (number, purpose, every fact the voice
model may share, limits, estimated maximum cost); only a number the owner allowed in advance can be called from background
work. After approval the hub dials through a carrier port (`TelephonyProvider`; Twilio first) and bridges the carrier's media
stream to a speech-to-speech model over the Realtime WebSocket protocol, saying the AI disclosure first. The model has three
tools (`send_dtmf`, `ask_owner`, `end_call`); the owner watches `call.transcript` events, answers questions and can hang up.
When the call ends the hub starts a follow-up run (origin `system`, background) that carries the outcome and the transcript
as untrusted data. Live calls live in memory, so telephony needs a single hub replica.

## Planner tools (function tools exposed to the bot)

`use_computer`, `browser_*` (semantic: navigate/snapshot/click/type/…), `web_search`, `web_fetch` (SSRF-protected),
`read_file`/`write_file`/`list_files`/`shell` (computer sandbox; local execution gated by `localExecution`),
`vault_list`, `vault_fill`, `secure_form`, `secure_fill`, `request_takeover`, `email_*`, `mcp__<connector>__<tool>`,
`remember`/`forget`, `skill_save`/`skill_load`, `routine_create`/`routine_update`/`routine_list`,
`message_bot`/`group_post`, `notify`, `ask_user`, and `phone_call` (only when the hub has phone calls on and the user turned them on).

## Computer back-ends

| Backend | Strategy | Pixel | Semantic | Shell/apps | State |
|---|---|---|---|---|---|
| `local-chromium` | In-process Playwright persistent context | ✓ | ✓ | – (gated) | profile dir |
| `local-linux-desktop` | `computer-server` in a dedicated WSL2 distro (Xvfb, openbox, Chromium, xdotool) | ✓ | ✓ | ✓ | distro disk |
| `aca-sandbox` | Same image in an ACA Sandbox microVM; Entra-protected port; suspend/resume + Blob volume | ✓ | ✓ | ✓ | suspendable |
| `aca-session` | Same image in an ACA dynamic-session custom container; Hub exports/imports state | ✓ | ✓ | ✓ | ephemeral |
| `foundry-browser` | Playwright Workspaces remote MCP (accessibility refs) | – | ✓ | – | ephemeral |
| `w365-agents` | Windows 365 for Agents Session API + Computer-Do MCP; ScreenShare embed for take-over | ✓ | ✓ (UIA/Edge DOM) | ✓ (allow-listed) | reset on release |

`computer-server` exposes the `Computer` interface over HTTP (JPEG frames over SSE/poll, JSON actions). Hosting
strategies only differ in *how the server is started and reached*.

Screens come in two kinds. A **browser** screen is a tab (DOM-aware: semantic tools, `describeAt`, secure fill) and one
exists per Bot. The **desktop** screen is the whole X display of a Linux desktop computer (xdotool, pixel mode only); it is
exclusive, so one Bot at a time holds it.

### How the hub wires the backends

`services/computers/factory.ts` holds the registry; `local-chromium` and `mock` live there and `backends.ts` registers the other
five. Every factory loads its SDK lazily and names the missing settings when it is not configured, so a half-configured backend
answers `computer_unavailable: The aca-sandbox backend is not configured: set SANDBOX_IMAGE, ...` instead of failing obscurely.

- **Which backends can run.** What a backend needs from the hub (its settings, or a host platform) is declared once, next to its
  factory (`REQUIREMENTS` in `backends.ts`); the factory checks it and `BackendRegistry.status` reports it. What a backend needs can
  depend on its configuration: `w365-agents` needs the pool settings on the default route and the agent-user settings on
  `W365_ROUTE=gateway`. A backend registered
  without requirements (`local-chromium`, `mock`, a test fake) is always available. `GET /api/computer/backends` lists every kind
  with `available` and, when it is not, the names of the missing settings (never their values) or the reason. The Settings page
  greys out those backends, and `PUT /api/computer/backend` and `PATCH /api/settings` refuse them with `computer_unavailable`
  before anything is saved.
- **A saved default the hub cannot run.** The user's saved `defaultBackend` decides the backend until a computer instance exists.
  When this hub cannot run it (it was chosen on another hub, or its settings were removed), the computer uses the hub's own
  `COMPUTER_BACKEND` instead, so a Bot is never stuck on a backend that cannot start. The saved choice is kept and comes back as
  soon as the settings do. What a previous process reported about the computer (`detail`) is dropped when the hub starts.

- **Network policy.** The manager pushes the user's saved policy right after a computer starts and stops the computer again if
  that fails (a computer never runs without the policy). Changing the policy while a computer is stopped just saves it.
- **Hub identity.** `aca-sandbox` admits only the hub on its Entra-protected port: `HUB_OBJECT_ID` (set by the Bicep template),
  or the `oid` claim of the hub's own Azure token when the variable is absent.
- **Stable derived values.** A random secret, sealed with the hub's envelope encryption and stored in the `hub_secrets`
  collection, derives the `aca-session` identifier salt and a per-computer token that the sandbox also requires (defense in
  depth next to the Entra port).
- **Ephemeral computers.** An ACA session loses its disk on release, so the hub exports the computer's state (workspace files and
  browser storage, which holds sign-ins) before `stop()`, restores it after `start()` and checkpoints every 5 minutes while the
  computer runs. The state is sealed with the same envelope encryption and kept in the Blob container `session-state` (or
  under `BOTDESK_HOME` locally), bound to its key so a copied file is rejected.
- **Viewers.** Backends whose viewer is the vendor's report a per-screen `embedUrl` (a Playwright Workspaces live view is per
  browser session) or a computer-level `embed` (Windows 365). The web client prefers the screen's own URL, and short-lived
  viewer tokens are never stored or sent to the client.

## Persistence & identity

- **DocStore** interface in the hub with `SqliteDocStore` (`node:sqlite`, local) and `CosmosDocStore` (Azure, Entra auth).
- **Key wrap**: `LocalKeyProvider` (DPAPI-protected key file under `BOTDESK_HOME`) / `KeyVaultKeyProvider`.
- **Auth**: Container Apps authentication (Entra) forwards `X-MS-CLIENT-PRINCIPAL*` headers; `AUTH_MODE=dev` uses a fixed dev user.
  Routine webhooks (`/hooks/:id`) authenticate with a per-routine bearer key instead.

## Environment variables

| Variable | Meaning | Default |
|---|---|---|
| `BOTDESK_HOME` | Local data dir (profiles, SQLite, keys, workspace) | `%LOCALAPPDATA%\botdesk` / `~/.local/share/botdesk` |
| `AUTH_MODE` | `dev` or `entra` | `dev` |
| `PORT` | Hub port | `8787` |
| `COMPUTER_BACKEND` | One of the `BackendKind` values | `local-chromium` |
| `MODEL_MODE` | `foundry` or `scripted` | `foundry` if endpoint set else `scripted` |
| `FOUNDRY_ENDPOINT` | e.g. `https://cog-jsiqy33thzkaa.cognitiveservices.azure.com/` | – |
| `FOUNDRY_DEPLOYMENT` | Model deployment (planner + CUA) | `gpt-6-luna` |
| `STORE` | `sqlite` or `cosmos` | `sqlite` |
| `COSMOS_ENDPOINT`, `COSMOS_DATABASE` | Cosmos DB | – |
| `KEYVAULT_URL`, `KEYVAULT_KEY_NAME` | Envelope-encryption key | – |
| `STORAGE_ACCOUNT_URL` | Blob endpoint for artifacts/state | – |
| `SANDBOX_GROUP`, `SANDBOX_REGION`, `SANDBOX_IMAGE`, `SANDBOX_IDENTITY_ID` | ACA Sandboxes backend | – |
| `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `AZURE_CLIENT_ID` | Deployment coordinates; the client ID picks the user-assigned identity for `DefaultAzureCredential` | – |
| `HUB_OBJECT_ID` | Object ID of the hub identity (the only caller a sandbox admits); read from the hub's own token when unset | – |
| `SESSION_POOL_ENDPOINT` | ACA dynamic-session pool management endpoint | – |
| `PLAYWRIGHT_WORKSPACE_ID`, `PLAYWRIGHT_REGION`, `PLAYWRIGHT_SECRET_STORE_ID` | Foundry/Playwright Workspaces browser | – |
| `W365_POOL_ID`, `W365_SESSION_API`, `W365_TOKEN_SCOPE` | Windows 365 for Agents, session API route (the token scope is not published, so it has no default) | – |
| `W365_ROUTE`, `W365_GATEWAY_URL`, `W365_BLUEPRINT_ID`, `W365_AGENT_IDENTITY_ID`, `W365_AGENT_USER`, `W365_GATEWAY_MAX_COMPUTERS` | Windows 365 for Agents through the Agent 365 Tooling Gateway (`gateway`): the agent user the hub signs in as. The URL is derived from `AZURE_TENANT_ID` when unset. One computer runs at a time unless the maximum is raised | `session-api`, derived, –, –, –, 1 |
| `WSL_AUTO_SETUP`, `WSL_ENABLE_VNC`, `WSL_HEADLESS_BROWSER`, `WSL_PORT` | `local-linux-desktop`: set up the distro on first start, expose VNC on loopback, run the browser headless, server port | off, off, off, 18080 |
| `COMPUTER_HEADLESS`, `COMPUTER_LAUNCH_ARGS`, `COMPUTER_ALLOW_PRIVATE_HOSTS`, `COMPUTER_IDLE_SUSPEND_MINUTES` | `local-chromium` window, extra Chromium switches, hosts exempt from the private-range block (demos only), idle suspension for every backend | headless, none, none, `LIMITS.computer.idleSuspendMinutes` |
| `MAIL_PROVIDER`, `MAIL_DOMAIN` | `local` (SMTP sink) or `graph` | `local`, `mail.botdesk.local` |
| `GITHUB_TOKEN` | Optional. Raises GitHub's limit for importing skills from 60 to 5,000 requests an hour; sent to `api.github.com` and `raw.githubusercontent.com` only | – |
| `VOICE_CALLS_ENABLED`, `TWILIO_*`, `VOICE_REALTIME_*`, `VOICE_*` | Outbound phone calls: master switch, the Twilio account, the realtime voice model, allowed countries, limits and cost rates (`docs/VOICE-CALLS.md` section 7) | off, –, –, see the doc |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web push | generated locally |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Telemetry | – |

The hub validates all of these in `src/hub/src/config.ts`; `src/hub/README.md` has the complete table (mail, routines, connectors, search).

## Engineering conventions

- TypeScript strict, ESM, `moduleResolution: Bundler` (no `.js` suffixes in imports), `import type` for types.
- Tests are colocated `*.test.ts` and run with `npm test` (Vitest). `npm run lint` and `npm run typecheck` must pass.
- US English in all code, comments, UI copy and docs.
- Never log secrets, tokens, page contents of password fields, or vault values. Audit events carry metadata only.
- Prefer small modules with a clear public API exported from the package `index.ts`.
- Every adapter ships with a fake/mock server or fixture so its logic is testable without cloud access.
- Cloud-dependent behavior that cannot be verified here is labeled (preview / unvalidated) in code comments and docs.

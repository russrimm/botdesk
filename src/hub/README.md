# @botdesk/hub

The control plane of BotDesk: REST API, realtime events, the bot runtime host, the per-user computer, the vault, approvals,
secure forms, take-overs and the live view. It hosts `@botdesk/agent` (planner + computer-use) and turns hub services
into the agent's `AgentPorts`. One Node process; Fastify 5.

```
web client ──REST/WS──▶ routes ──▶ services ──▶ stores (sqlite | cosmos), keys (local | Key Vault), artifacts (files | Blob)
                                      │
                                      ├─ runs ──▶ BotRuntime (agent) ──ports──▶ conversations, computers, vault, approvals, ...
                                      └─ computers ──▶ Computer backend (local-chromium | local-linux-desktop | aca-sandbox | aca-session | foundry-browser | w365-agents | mock)
```

## Run it locally

Prerequisites: Node 22+ (developed on 26), `npm install` done at the repository root, Playwright Chromium installed.

```powershell
# 1. build the web client once (optional; the hub serves src/web/dist at / when it exists)
npm run build:web

# 2. start the hub with the scripted model (no cloud needed) and a real local browser
npm run dev -w @botdesk/hub                       # tsx watch; http://localhost:8787

# or against the real model (Entra token from `az login` is picked up by DefaultAzureCredential)
$env:FOUNDRY_ENDPOINT = "https://<resource>.cognitiveservices.azure.com/"
$env:FOUNDRY_DEPLOYMENT = "gpt-6-luna"
npm run dev -w @botdesk/hub
```

To avoid retyping settings, put them in a `.env` file at the repository root (git-ignored; `.env.example` lists every setting). `npm run dev` and `npm start` load it when it exists, a variable already set in your shell wins over it, and the hub reads it only at start, so restart after editing. The e2e and live scripts start the hub directly and ignore it.

`AUTH_MODE=dev` (the default) signs everybody in as one dev user; the `x-botdesk-dev-user: <alias>` header selects another
user, which is how isolation is tested. `AUTH_MODE=entra` trusts the `X-MS-CLIENT-PRINCIPAL*` headers set by Container Apps
authentication, and only on routes the platform authenticates (never `/api/health` or `/hooks/*`).

### Demo walkthrough (the demo site: sign-in + one-time code + a consequential click + a human step)

```powershell
# terminal 1: the demo site (prints its port, credentials, TOTP secret and the Chromium host-mapping switch)
npm run start -w @botdesk/demo-site

# terminal 2: the hub with a browser that maps acme.test / evil.test to the demo site
$env:COMPUTER_HEADLESS = "false"                                   # watch the browser (default: headless)
$env:COMPUTER_ALLOW_PRIVATE_HOSTS = "127.0.0.1,*.test"             # demos only; weakens the SSRF guard
$env:COMPUTER_LAUNCH_ARGS = '["--host-resolver-rules=MAP acme.test 127.0.0.1,MAP evil.test 127.0.0.1"]'
npm run dev -w @botdesk/hub
```

1. Open `http://localhost:8787`, create a bot, then on the **Vault** page add a login: site `http://acme.test:4010`, username
   `demo.user@example.com`, password `correct-horse-battery`, one-time-code secret `JBSWY3DPEHPK3PXP`.
2. On the **Rules** page add a rule "Sending a report or message to other people" with **Ask first**.
3. Ask the bot: "Sign in to http://acme.test:4010/login with the saved login and send the report to finance." The bot types
   the credentials through the vault (you never see them, neither does the model), the click on **Send report to finance**
   raises an approval card, and `/verify` needs a human: accept the take-over, read the code from
   `http://127.0.0.1:4010/__test/verification-code`, type it into the live view, then press **I'm done**.
4. Try the same login on `http://evil.test:4010/login`: the fill is refused (domain mismatch).

`src/hub/src/integration.test.ts` runs exactly this scenario headless against the real stack.

## Configuration

All settings come from the environment (`src/config.ts` validates them; empty values count as unset). `npm run dev` and `npm start` fill the environment from a `.env` file at the repository root when there is one.

| Variable | Default | Meaning |
|---|---|---|
| `AUTH_MODE` | `dev` | `dev` or `entra`. |
| `PORT`, `HOST` | `8787`; `127.0.0.1` under `AUTH_MODE=dev`, `0.0.0.0` under `entra` | Listen address. Dev auth signs everybody in as one user, so the hub only listens on this machine unless `HOST` says otherwise (and warns when it does). |
| `BOTDESK_HOME` | `%LOCALAPPDATA%\botdesk` (`$XDG_DATA_HOME/botdesk`) | Data directory (see below). |
| `WEB_DIST` | `src/web/dist` | Built PWA, served at `/` (entry points `no-cache`, `assets/` immutable for a year). |
| `PUBLIC_BASE_URL` | – | Public origin; in `entra` mode WebSocket handshakes must come from it (or the request host). Phone calls need it: it is the https origin the carrier calls, and the carrier's signatures are checked against it (never against the `Host` header). |
| `LOG_LEVEL` | `info` | pino level. Secrets are never logged; test mode is silent. |
| `MODEL_MODE` | `foundry` if `FOUNDRY_ENDPOINT` is set, else `scripted` | `foundry` or `scripted`. |
| `FOUNDRY_ENDPOINT`, `FOUNDRY_DEPLOYMENT` | – , `gpt-6-luna` | Responses API endpoint and deployment (Entra auth via `DefaultAzureCredential`). |
| `COMPUTER_BACKEND` | `local-chromium` | `local-chromium`, `local-linux-desktop`, `aca-sandbox`, `aca-session`, `foundry-browser`, `w365-agents` or `mock`. A backend that is not configured answers `computer_unavailable` and names the missing settings. This is also the default new users start with, and what a saved default that this hub cannot run falls back to. |
| `COMPUTER_HEADLESS` | `true` | `false` opens a visible browser (local-chromium). |
| `COMPUTER_LAUNCH_ARGS` | – | Extra Chromium switches: JSON array of strings, or `;`-separated. |
| `COMPUTER_ALLOW_PRIVATE_HOSTS` | – | Hosts exempt from the private-range block, e.g. `127.0.0.1,*.test,localhost`. Also applied to the hub's own `web_fetch`. Demos only (a warning is logged in `entra` mode). |
| `COMPUTER_IDLE_SUSPEND_MINUTES` | `LIMITS.computer.idleSuspendMinutes` | Suspend an unused computer after this long (0 disables). |
| `WEB_SEARCH` | `duckduckgo` | `none` removes the `web_search` tool. Always off in test mode. |
| `RUN_WORKLOG` | off | `true` adds a short work-log memory entry after runs that used tools. |
| `STORE`, `COSMOS_ENDPOINT`, `COSMOS_DATABASE` | `sqlite`, –, `botdesk` | Document store. |
| `KEYVAULT_URL`, `KEYVAULT_KEY_NAME` | – , `vault-kek` | Key-encryption key for the vault (otherwise a local key file under `BOTDESK_HOME/keys`). |
| `STORAGE_ACCOUNT_URL` | – | Artifacts go to the `botdesk-artifacts` Blob container (Entra auth) instead of local files. |
| `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `SANDBOX_IDENTITY_ID` | – | Set by the Azure deployment. `DefaultAzureCredential` reads `AZURE_CLIENT_ID` itself; the hub never passes a credential of its own. |
| `HUB_OBJECT_ID` | – | Object ID of the hub identity (set by the Azure deployment). The sandbox port admits only this caller; when unset the hub reads it from the `oid` claim of its own Azure token. |
| `SANDBOX_GROUP`, `SANDBOX_REGION`, `SANDBOX_IMAGE` | – | `aca-sandbox` (with the Azure and identity settings above). |
| `SESSION_POOL_ENDPOINT` | – | `aca-session`. Its state is saved sealed to the `session-state` Blob container (or under `BOTDESK_HOME`). |
| `PLAYWRIGHT_WORKSPACE_ID`, `PLAYWRIGHT_REGION`, `PLAYWRIGHT_SECRET_STORE_ID` | – | `foundry-browser` (Entra auth; the store ID is optional). |
| `W365_POOL_ID`, `W365_SESSION_API`, `W365_TOKEN_SCOPE` | – | `w365-agents`, session API route (`W365_ROUTE=session-api`, the default). The session API's token scope is not published, so it must be set. |
| `W365_ROUTE`, `W365_GATEWAY_URL`, `W365_BLUEPRINT_ID`, `W365_AGENT_IDENTITY_ID`, `W365_AGENT_USER`, `W365_GATEWAY_MAX_COMPUTERS`, `W365_BROWSER_MODE` | `session-api`, derived from `AZURE_TENANT_ID`, –, –, –, `1`, `chromium` | `w365-agents` through the Agent 365 Tooling Gateway (`W365_ROUTE=gateway`, validated live with real Cloud PC sessions). It needs `AZURE_TENANT_ID` and the three agent settings (`scripts/w365-agent-setup.ps1` creates them); `W365_TOKEN_SCOPE` is then optional and defaults to the Windows 365 for Agents MCP scope. All computers sign in as one agent user, so one runs at a time unless `W365_GATEWAY_MAX_COMPUTERS` is raised. `W365_BROWSER_MODE` (`chromium`, `legacy` or `default`) picks how the Cloud PC drives Edge. There is no human take-over on this route. See `docs/BACKENDS-MICROSOFT.md`. |
| `WSL_AUTO_SETUP`, `WSL_ENABLE_VNC`, `WSL_HEADLESS_BROWSER`, `WSL_PORT` | off, off, off, `18080` | `local-linux-desktop`: create the dedicated distro on first start (slow), noVNC on loopback, headless browser, server port. Run `scripts\wsl-setup.ps1` and `npm run build:computer` first. |
| `MAIL_PROVIDER`, `MAIL_DOMAIN`, `VAPID_*` | `local`, `mail.botdesk.local`, – | Mail and push (hub-features). |
| `GITHUB_TOKEN` | – | Optional. The skill importer reads public GitHub data, which GitHub limits to 60 requests an hour without a token (a list costs three, then the hub keeps the answer for ten minutes; file downloads from `raw.githubusercontent.com` do not count). A token raises that to 5,000; one with no permissions is enough, and only public repositories are supported. It is sent in the `Authorization` header to `api.github.com` and `raw.githubusercontent.com` only, and is never logged, audited or returned. |
| `VOICE_CALLS_ENABLED` | off | Master switch for outbound phone calls (`docs/VOICE-CALLS.md`). A user's own Phone calls setting (default off) must be on as well. With a setting missing the hub keeps running, calls stay off, and `GET /api/phone/config` names what is missing. |
| `VOICE_CARRIER` | `twilio` | The carrier adapter (`twilio` is the only one). |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` | – | The Twilio account SID (`AC` and 32 hex digits), its auth token (**secret**: the REST credentials and the webhook signature key, never logged; a Key Vault reference in Azure, `.env` locally) and the number calls come from (E.164). |
| `TWILIO_API_BASE` | `https://api.twilio.com` | Only the tests and the dev demo change it, and only to a loopback address (https is required otherwise). |
| `VOICE_REALTIME_ENDPOINT`, `VOICE_REALTIME_DEPLOYMENT` | `FOUNDRY_ENDPOINT`, – | The resource and the deployment of the realtime voice model (a GPT realtime model today, MAI Realtime 1 once its limited-access preview is registered). |
| `VOICE_REALTIME_TOKEN_SCOPE`, `VOICE_REALTIME_VOICE`, `VOICE_REALTIME_AUDIO` | `https://cognitiveservices.azure.com/.default`, `alloy`, `g711_ulaw` | The Entra scope for the realtime endpoint (try `https://ai.azure.com/.default` on a 401), the voice, and the audio format asked of the model (`g711_ulaw` passes the carrier audio through; `pcm16` is 24 kHz PCM, resampled in the hub). |
| `VOICE_TRANSCRIPTION_DEPLOYMENT` | – | Name of a transcription deployment. Azure needs one to transcribe the other party; without it only the assistant's side is transcribed. |
| `VOICE_ALLOWED_COUNTRIES` | `1` | Calling codes the hub allows, comma-separated (`1` is the United States and Canada; the others the Settings page offers are 44, 353, 61, 64, 49, 33, 34, 39, 31, 52, 81). |
| `VOICE_MAX_CALL_MINUTES`, `VOICE_MAX_CONCURRENT_CALLS`, `VOICE_MAX_CALLS_PER_DAY`, `VOICE_DAILY_SPEND_CAP_USD`, `VOICE_MAX_HOLD_SECONDS` | `30`, `2`, `10`, `5`, `300` | Hub ceilings (allowed 1 to 30, 1 to 10, 1 to 100, 0.5 to 1000, 30 to 1800). A user's Phone calls settings can lower them, never raise them. The per-day limits are per user and rolling 24 hours. |
| `VOICE_RATE_CARRIER_PER_MINUTE`, `VOICE_RATE_MODEL_PER_MINUTE`, `VOICE_RATE_AMD_PER_CALL` | `0.02`, `0.1`, `0.0075` | USD inputs of the cost estimate behind the approval card and the spend cap (an estimate, not a bill; `docs/VOICE-CALLS.md` section 8). |

Data directory layout: `botdesk.db` (sqlite store), `keys/` (local key), `computers/<userId>/` (browser profile + workspace),
`artifacts/<userId>/<id>` (attachment bytes).

## What is where

| Area | Files |
|---|---|
| REST | `src/routes/*.ts`: `core` (me, settings, health), `bots`, `conversations` (messages, groups), `approvals`, `interactions` (secure forms, take-overs), `computer` (lifecycle, network policy, backend, and `GET /api/computer/backends`: which backends this hub can run), `vault`, `misc` (skills, notifications, audit). Zod bodies, errors `{error:{code,message}}`, ids of other users answer `404`. |
| Plugins | `files.ts` (`GET /files/:id`), `screen-socket.ts` (`/ws/screens/:screenId`), `dev.ts` (`/api/dev/model-script`). `server.ts` adds `/ws` (events) and the static app. |
| Services | `src/services/*`, registered under `SERVICE_KEYS` by `wiring.ts#registerCoreServices` (typed access: `core(hub)` from `services/registry.ts`). |
| Agent ports | `src/ports/index.ts#buildAgentPorts(hub, userId)`: every port is bound to the user and refuses a `RunContext` of another user. |
| Computers | `services/computers/`: `manager.ts` (lifecycle, leases, controller, viewers, idle suspend), `leased.ts` (pausable, restricted `Computer` a run sees), `factory.ts` (backend registry, `local-chromium`, `mock`), `backends.ts` (the other five backends), `state-store.ts` (sealed state for ephemeral computers), `frames.ts` (one frame subscription per screen). |
| Runs | `services/runs/`: `service.ts` (scheduling, Stop now, redirect), `model.ts` (Foundry or scripted), `script.ts` (dev script format), `history.ts`. |
| Phone calls | `telephony/`: `provider.ts` (the carrier port), `providers/twilio.ts`, `realtime-client.ts` (the Realtime WebSocket client), `audio.ts` (mu-law and PCM16), `instructions.ts` (what the voice model is told, the AI disclosure), `policy.ts` (dial policy), `session.ts` (one call), `signals.ts` (hold and silence heuristics), `service.ts`, `routes.ts` (REST under `/api/phone/*` and `/api/calls/*`, and the carrier's `/hooks/telephony/*`), `demo.ts`, `testing.ts` (the fake carrier and the fake Realtime server). The agent's port is `ports/features/phone-port.ts`. |
| Skill import | `skill-import/`: `sources.ts` (the menu, and strict checks of `owner/repo`, branch and folder), `github.ts` (the only code that talks to GitHub: two hosts, the optional token, rate-limit messages), `skill-index.ts` (skill folders cut from a repository's file tree, and a size-bounded cache), `frontmatter.ts` (a purpose-built front matter reader, not a YAML parser), `text.ts` (removal of invisible characters), `assess.ts` (the import rules, the notes), `service.ts` (list, describe, preview, import), `routes.ts` (REST under `/api/skills/import/*`), `testing.ts` (a fake GitHub on the loopback address with real Git hashes). |

### Importing skills from GitHub

`POST /api/skills/import/list` resolves a branch to a commit once (repository, commit and tree: three GitHub API calls, remembered for ten minutes, the tree of a commit for as long as it stays in a small cache) and lists the skill folders from the file tree; nothing is downloaded. Every later call carries the repository and that commit: `describe` reads up to 50 `SKILL.md` files for names and descriptions (from `raw.githubusercontent.com`, checked against the hash the tree lists for each file), `preview` returns one skill's text as source, and `import` saves the chosen skills (at most 25 at a time) as `source: 'catalog'` drafts with an `origin`, or as published skills when `publish` is set. The rules are the ones a skill typed by hand passes (`SKILL_LIMITS`: 80-character name, 10 to 300 character description, 20,000 character instructions, and the credential check), plus the Agent Skills specification's rule for names. A description longer than 300 characters is shortened and the result says so. A skill that is imported again from the same repository and folder is skipped unless `again` is set, and a name that is taken is skipped or gets a number (`pdf-2`), as `onNameTaken` says. The audit event `skill.imported` holds the repository, commit and counts. The menu and the trust model are in `skill-import/sources.ts` and `docs/SECURITY.md`.

### Hooks for other modules

- Feature services (H2) register in `registerFeatureServices(ctx)` and may use any core service via `core(hub)`.
  The agent's optional ports come from objects registered under `PORT_KEYS` (`'port:mail'`, `'port:routines'`,
  `'port:connectors'`, `'port:phone'`); `buildAgentPorts` includes each only when present. The `push` service, if registered, is called by
  `notifications.notify`.
- `SERVICE_KEYS.inputTap`: an object with `onHumanInput({ userId, screenId, event, computer })`, called for every accepted
  human input event (teach by demonstration).
- `registerBackendFactory(kind, factory)` (from `services/computers/factory.ts`) plugs a computer backend into every hub in
  the process. `services/computers/backends.ts` registers the Azure and Windows backends that way. Import heavy SDKs lazily
  inside the factory.
- `modelFactory` (service key): a function returning the shared Foundry `ModelClient` for cheap one-shot calls; absent in
  scripted mode.
- `RunService.start({ origin, background, ... })` is the only way to run a bot. Background runs (routines, webhooks, mail,
  other bots) queue behind a running run, never silently send mail, and their approvals expire after 30 minutes.

## Chat, runs and the screen

- **One active run per bot.** A user message while the bot works *redirects*: the run is aborted, the new run starts with the
  earlier messages as history. **Stop now** (`POST /api/bots/:id/stop`) aborts it; "Stopped." is posted.
- **Screens**: `${botId}:browser` per bot, one shared `desktop`. A screen has one exclusive lease (one task at a time;
  `conflict` or a `waitMs` wait for others) and one controller: `agent`, `human` or `idle`. While the human controls the
  screen the agent's `act`/`semantic`/`fillSecret` calls **wait** (abortable) instead of failing.
- **Live view**: `/ws/screens/:screenId?mode=watch|control&fps=&quality=`. JSON `meta` first, then binary JPEG frames
  (default 5 fps, max 15, one upstream subscription per screen), `control` when the controller changes, `ended`. Input is
  applied only for a `control` viewer **and** while the hub's controller is `human`; everything else is dropped.
- **Approvals**: pending cards with expiry timers (background cards 30 min); `always_allow` saves an Allow rule
  (`source: 'always_allow'`, the oldest Allow rule is replaced at the 20-rule cap) and is only offered when the card allows it.
- **Groups**: `@handle` (bot name without spaces, case-insensitive) and `@everyone` choose which members answer; with no
  mention the first member does. Bot-to-bot messages are background runs with loop protection (chain depth 4, 10 messages
  per minute per sender and per target).

## Dev model script (scripted model only, `AUTH_MODE=dev`)

`POST /api/dev/model-script` loads responses into the scripted model so tests and E2E runs are deterministic;
`GET /api/dev/model-script` returns `{ remaining: { planner, cua, review, summarize, skill, default }, requests }`.

```json
{
  "reset": true,
  "queues": {
    "planner": [
      { "call": { "name": "use_computer", "args": { "task": "Sign in and send the report", "url": "http://acme.test:4010/login" } } },
      { "text": "All done." }
    ],
    "cua": [
      { "computer": { "actions": [ { "type": "click", "x": 640, "y": 248 } ] } },
      { "call": { "name": "vault_fill", "args": { "field": "username" } } },
      { "text": "DONE: signed in." }
    ],
    "review": [
      { "json": { "decision": "ask", "warnings": ["send_message"], "matchedRuleIds": [], "reason": "Sending needs approval." } }
    ]
  }
}
```

A queue label is the part of the runtime making the call: `planner`, `cua`, `review` (Auto Review verdicts), `summarize`,
`skill`, or `default` (serves any label whose own queue is empty). Steps are consumed in order, one per model call. A step has
exactly one of `text`, `call {name,args,callId?}`, `calls[]`, `computer {actions[], safetyChecks?, text?, callId?}`
(wire format of the Foundry `computer` tool), `json` (a JSON document as text, e.g. a review verdict), `output[]` (raw
Responses API items, optional `status`), `incomplete`, or `error`, plus an optional `delayMs` (0-60000). Without `reset`
the steps are appended; at most 1000 steps per request. The format is documented next to its parser in
`src/services/runs/script.ts`.

## Phone calls (optional, off by default)

[`docs/VOICE-CALLS.md`](../../docs/VOICE-CALLS.md) is the guide. `TelephonyService` is registered under `SERVICE_KEYS.phone` and always exists; the carrier's routes answer 404 until a carrier is installed. `wiring-features.ts` installs the real Twilio adapter and Realtime client only when `VOICE_CALLS_ENABLED` is true and every setting calls need is present. Otherwise the agent is not offered the `phone_call` tool, and `GET /api/phone/config` names what is missing.

- **Carrier callbacks** (`/hooks/telephony/status/:callId`, `/hooks/telephony/amd/:callId`, the WebSocket `/hooks/telephony/stream/:callId` and the WebSocket `/hooks/telephony/selftest`) are outside Entra sign-in. The carrier's signature authenticates them (the stream also by a per-call token), and `auth.ts` never trusts principal headers there.
- **Dev demo** (`AUTH_MODE=dev` only): Settings > Phone calls > **Play a demo call** (`POST /api/dev/phone/demo`) plays a scripted call through the real bridge against a fake carrier and a fake voice model on loopback. It is labeled Demo and never touches a real carrier.
- **Tests**: `npx vitest run src/hub/src/telephony` from the repository root. They run against `FakeCarrier` and `FakeRealtimeServer` (`telephony/testing.ts`): no network, account or phone.
- Call sessions live in memory, so telephony needs exactly one hub replica, and a restart ends live calls.

## Security notes

- **Secrets are write-only.** Vault values are envelope-encrypted (`ctx.crypto`, AAD `userId:itemId:field`) and never
  returned by any endpoint, event, stored message, audit entry or log. Fills go through `Computer.fillSecret` with a `Secret`
  and `allowedDomains` (default: the registrable domain of the login's site); a page on another domain is refused and the
  result is handed back unchanged. One-time codes are generated in the hub from the stored seed.
- **Secure forms** keep submitted values in memory only (TTL `LIMITS.secureForm.valueTtlMs`, dropped when the run ends);
  `saveToVault` hands them to the vault. Outcomes carry field names only.
- **Auto Review is enforced in code**: always-ask categories (messages, deletes, payments, security settings, uploads) need a
  human even if the reviewer says "allow"; a failing reviewer means "ask".
- **Isolation**: every document is partitioned by `userId`; another user's id answers `404`, never `403`. WebSocket handshakes
  are origin-checked in `entra` mode. `/files/:id` is cookie-authenticated, per user, `nosniff`, sandboxed by CSP, and only
  raster images and audio/video render inline.
- **Edge hygiene**: callers without a session get `401` on existing routes before any request body is read; bodies are limited to 1 MiB except
  the routes that take files (`RouteDef.bodyLimit`: messages with attachments, CSV import); every response carries
  `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff` and `Referrer-Policy: same-origin` unless a route sets its own.
- **SSRF**: `web_fetch` (and the search provider) use `safeFetch`: http(s) only, no embedded credentials, the user's network
  policy and private-range block checked on **every redirect hop** and again on the resolved address at connect time,
  2 MB / 15 s / 5 redirects limits.
- Proven by `src/security-invariants.test.ts` (leak scans over every REST response, event, stored document, log line and model
  request; domain binding; approvals; background drafts; one task per screen; human input; user isolation) and the full-stack
  `src/integration.test.ts`.

## Tests

```powershell
npm run typecheck -w @botdesk/hub
npx eslint src/hub
npx vitest run src/hub
```

`src/test-harness.ts` builds a hub on in-memory stores with the `mock` backend (a `FakeComputer`), the scripted model and an
`app.inject` helper (`createTestHub`, `makeRun`, `waitFor`, `collectEverything`, `expectNoSecrets`). `routes/coverage.test.ts`
parses `ApiEndpoints` with the TypeScript compiler API and fails when a contract endpoint is not registered. The one
real-browser test (`integration.test.ts`) uses a headless `LocalChromiumComputer` and the demo site.

## Deployment notes

- `npm run build:hub` bundles the hub to `dist/main.mjs` (`node dist/main.mjs`). `playwright` (pinned in
  `@botdesk/computer-core`) stays external and must be installed next to the bundle, as must `jsdom`,
  `@mozilla/readability` and `turndown` (loaded at runtime for readable-page extraction; without them `web_fetch` falls back
  to a plain-text extractor).
- Unvalidated against live services in this repository: the Azure Blob artifact store, Key Vault key provider, Cosmos store
  and the DuckDuckGo HTML result parser (a layout change yields fewer results, not errors).

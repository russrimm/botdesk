# Roadmap

What this reference implementation leaves out, and what to do next. The scope was set when the work started: sign-in, approvals, research, routines, multi-Bot, connectors and mobile were in; payments and enterprise controls were out.

## Next, in this order

1. **Validate the Azure backends on the deployed environment.** `botdesk-dev` was deployed on 2026-12-06 and redeployed twice on 2026-12-13, with sign-in restricted to the admin account. Its infrastructure, hooks, images, sign-in redirect and RBAC are verified (`docs/INFRA.md` section 12). Everything Azure-side that needs a signed-in user or a backend run is still built against documented APIs and tested with in-process fakes. Start with a test user and no real credentials:
   1. Open the hub URL (`azd env get-value SERVICE_HUB_URI`), sign in, and chat with the real model: this is the first run of the hub's own Cosmos DB, Key Vault and Blob code paths.
   2. `COMPUTER_BACKEND=aca-sandbox` through the hub: the backend itself passed 20 live checks (`scripts/live-aca-sandbox.mjs`, `docs/COMPUTER-SERVER.md` section 4.2), run as a signed-in user, and the hub's managed identity was verified as the port caller. What is left is the hub's own use of the data-plane role and the PWA path, which the first sign-in covers.
   3. `aca-session`: needs `ENABLE_SESSION_POOL=true`, which costs hundreds of USD a month even idle (`docs/INFRA.md` section 2): allocation, state export on stop, restore on the next session.
   4. Playwright Workspaces (`foundry-browser`): sessions, live view, the secret store.
   5. Windows 365 for Agents. The gateway route (`W365_ROUTE=gateway`) needs an Entra agent user, a blueprint, the Agent 365 permission and a Cloud PC agent pool, and no partner registration; it is validated live from a workstation (`docs/BACKENDS-MICROSOFT.md`). Next: run it from the hub with the managed identity as the blueprint's credential, with a pool of at least two Cloud PCs. The session API route needs a registered caller (`docs/INFRA.md` section 10).
   6. The Graph mailbox, and the hub under load.
2. **Run `scripts/live-e2e.mjs` against the deployed hub** (`HUB_URL=...`) with each backend. **It cannot do that yet**: with `HUB_URL` it talks to a running server but sends no credentials, and the deployed hub sits behind Entra sign-in (Easy Auth redirects or returns 401). It needs an auth path first, for example a session cookie captured once from a signed-in browser (sent on HTTP and on the take-over WebSocket), or a test-only app role plus a token. Until then, drive the deployed hub by hand in a browser.
3. **Add a manual workflow for the live suites.** The project is in a private GitHub repository (`russrimm/botdesk`), and `.github/workflows/ci.yml` (lint, typecheck, tests, build, the computer-server bundle, the Playwright E2E and Bicep) runs on every push and pull request. Next: a manual workflow for the live suites (`scripts/live-aca-sandbox.mjs`, `scripts/live-e2e.mjs`) that signs in with a federated identity.
4. **Harden the deployment** (`docs/INFRA.md` section 11): sign-in restricted to a group, a narrower Key Vault role, a private path to ACR and the Foundry account, controlled egress. Private endpoints and the virtual network for Cosmos DB, Key Vault and Storage are already built in (`docs/INFRA.md` section 1).
5. **Validate phone calls live** (`docs/VOICE-CALLS.md`). The feature is built behind `VOICE_CALLS_ENABLED` (off by default) and verified against a fake carrier and a fake Realtime server, plus one probe of the model path. Done on 2026-12-13: a realtime and a transcription deployment exist in `eastus2` (a separate voice account created by hand with the subscription owner's approval), a laptop probe with the hub's own realtime client passed five checks against them, `botdesk-dev` was redeployed with calls off, and sign-in there is restricted to the admin account (`docs/INFRA.md` section 12). What is left, in order: an upgraded Twilio account and a Voice number (a trial account blocks the `<Stream>` verb); the Key Vault secret `twilio-auth-token` (`scripts/store-twilio-token.ps1`), the voice settings and `ENABLE_VOICE_CALLS=true`, then `azd provision`; `scripts/live-voice-check.mjs` against the deployed hub (a WebSocket held open past Container Apps' 240-second request timeout); then a first call to your own phone only. After that: MAI Realtime 1 once the limited-access preview is granted, hold-detection quality, answering-machine accuracy, and the cost estimate against real bills.

## Known gaps in what is built

| Area | Gap |
|---|---|
| Scale | One hub replica (live phone calls are held in memory, so they need it too: `docs/VOICE-CALLS.md` section 3.3). The routine scheduler's lease is write-then-verify because the document store has no compare-and-set (Cosmos ETags would harden it), and rate limits are per replica |
| Sandboxes | The optional Blob volume (`computer-state`, provisioned with its role) is not mounted by the hub: a sandbox keeps its state on its own disk, preserved by suspend, resume and snapshots. With Storage public access disabled (the default private-networking layout) a platform-made Blob mount is expected not to work anyway |
| Telemetry | Request telemetry is named by HTTP method only (the hub is one bundled Fastify app, so there is no route instrumentation); group by `url` in queries, or set `http.route` from a Fastify hook |
| Connectors | Command-based MCP connectors are development-only. GitHub is not in the catalog because it needs a personal access token the install flow cannot ask for |
| Teach | Key frames of a recording are stored but nothing displays them yet |
| Windows 365 | The gateway route is validated live from a workstation, with real Cloud PC sessions: the desktop, shell and Edge tools, and the reset after a session. Unvalidated: the managed identity as the blueprint's credential (the live runs used a temporary client secret), several sessions of one agent user at once (a pool of one cannot show it, so the hub runs one computer at a time), the file tools (the plain image has no Python), and the less common Edge actions. A pool of one is unavailable for about 20 minutes after every session, so use at least two Cloud PCs. The session API route is unvalidated altogether: its token audience is not published, so `W365_TOKEN_SCOPE` has no default there, and its screen-share viewer integration is unvalidated. The gateway route has no human take-over (the hub forwards input events, but the Cloud PC adapter ignores them on every route, because it relies on the vendor's embedded viewer), so a task that needs a person ends as blocked. Forwarding take-over input through the desktop tools would close that gap |
| Playwright Workspaces | Semantic only (no pixel actions), which the planner handles by using the `browser_*` tools |
| Events | Routine event triggers are generic plus GitHub and Slack signature checks. Provider adapters for Teams, Linear, Sentry, PagerDuty and Gmail are not built |
| Voice | Dictation only. Voice chat and voice memos are not built, and there is no Realtime model deployment to build them on: the Foundry account is in `eastus`, whose model list (`az cognitiveservices model list -l eastus`, 2026-12-11) has no realtime or transcription model, so one needs a Foundry resource in a region that offers it (`docs/VOICE-CALLS.md` section 6.2). Phone calls are the one voice feature built (next row) |
| Phone calls | Implemented behind `VOICE_CALLS_ENABLED` (off by default, and a per-user setting that is also off) and verified only against a fake carrier and a fake Realtime server (`docs/VOICE-CALLS.md`). Nothing has run against real Twilio, a real Realtime deployment, MAI Realtime 1 or a real phone. Open: a realtime deployment and the approval it needs, an upgraded Twilio account, a WebSocket held past 240 seconds through Container Apps ingress, hold and answering-machine quality, and the estimate against real bills. Outbound only: no inbound calls, SMS, recording or call-back-later; one hub replica; Twilio only (Teams Phone later through the provider port) |
| Desktop | The Linux desktop has no office suite by default (`installLibreOffice` is off) and no Windows desktop other than through Windows 365 |

## Out of scope on purpose

| Capability | Why | If you want it |
|---|---|---|
| Payments, cards and wallets | Needs a payment provider, fraud controls and a legal review | Model it as a connector with its own approval category and spending limits |
| Enterprise: team Bots, templates and a marketplace, SSO and SCIM, audit export, inference hooks | The reference targets one person or a small tenant | Entra groups for sharing, an audit sink (Event Hubs or a Log Analytics table), Azure API Management in front of the hub |
| A password manager integration (1Password) | The vault covers the use case | Add a provider behind the same `VaultPort` |
| Reading and searching X | Not a Microsoft capability | A connector |
| Handing coding work to a cloud agent | A connector concern | The GitHub Copilot coding agent through MCP |
| Route traffic through your own desktop, hardware keys | Needs a client agent on the user's machine | Entra Private Access with Windows 365 |
| Native desktop and mobile apps | The PWA is installable and works on touch | Wrap it, or build against the same REST and WebSocket API |
| Copilot Studio hosted agents as a backend | Preview features; the `Computer` interface is the extension point | Write an adapter next to `src/computer-core/src/backends` |

## Ideas worth trying

- **Evaluation.** Record the live scenarios as Foundry evals (task success, approvals raised, secrets never in a model request) and run them on every model or prompt change. The prompt change that made the Bot attempt requested actions instead of asking in chat was found by exactly this kind of run.
- **Cheaper perception.** The planner already prefers accessibility snapshots over screenshots; measure the cost per task and tune where the computer-use loop is the fallback.
- **Bring your own computer.** A small signed agent that connects a user's machine as a backend through the same HTTP protocol the computer-server speaks.

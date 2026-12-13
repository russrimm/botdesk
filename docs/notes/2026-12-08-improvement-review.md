# BotDesk: how to make it better (review of `main` at 4dca2e9, 2026-12-08)

> **Point-in-time snapshot, saved to the repository on 2026-12-13.** The maintained list is [`docs/TOP-10-IMPROVEMENTS.md`](../TOP-10-IMPROVEMENTS.md) (added in #8, last refreshed against `8cde564`). Where this review and the tracker or the code disagree, trust the tracker and the code.
>
> **Status at `main` `01a6e53` (2026-12-13).** I re-read the code each finding cites: all ten active findings (T10-001, -002, -004, -005, -006, -007, -008, -009, -010 and -013) are still open, and none was fixed by the PRs merged since. For T10-006 I confirmed only that the toast rules are unchanged; I did not re-measure the overlap in a browser. Line numbers in `src/hub/src/server.ts`, `src/hub/src/config.ts`, `src/hub/src/repos/users.ts`, `src/hub/src/wiring-features.ts`, `src/shared/src/limits.ts` and `src/web/src/styles/ui.css` have shifted by a few lines, so confirm a citation before acting on it. The three briefs in section 5 are still usable on that basis; the remark that spawned sessions cannot see the tracker no longer applies.
>
> **Changed since the snapshot** (PR numbers are in `russrimm/botdesk`):
>
> - #7 fixed the Settings link in the computer panel and stopped offering unconfigured backends, so "the Settings-fix session" and "the backend-list fix" below are done. The circular start-failure toast (UX defect 2) is related and was not re-checked.
> - #4 merged the Windows 365 for Agents gateway route, which Bet 5 lists as a dependency.
> - #9, #10 and #11 changed the create buttons, the composer (Enter sends) and the live computer viewer (it can be maximized).
> - #12 added phone calls (off by default) and #13 added skill import from GitHub catalogs. The review's phrase "the deployed Realtime model" was wrong: the shared Foundry account has no realtime or transcription deployment (see "What exists today" in [`docs/VOICE-CALLS.md`](../VOICE-CALLS.md)).
>
> **Not carried over.** The screenshots, result files and scripts that the UX pass refers to (`ux\*.png`, `ux-pass*.cjs`, `race-demo.mts`) stay outside the repository, so those references do not resolve. Local folder paths were removed and the opening paragraph below was reworded; everything else is as written on 2026-12-08.

Read-only review. The only file written was the tracker `docs/TOP-10-IMPROVEMENTS.md`, left uncommitted at the time (it was committed later in #8). Nothing else was committed or pushed. Anything the Settings-fix session owned (Settings click, backend list) is left out.

## 1. Bottom line

- **The code is in unusually good shape.** `npm run lint` is clean (exit 0), TypeScript is strict, and the SSRF guard, envelope
  encryption, write-only vault, OAuth flow and webhook auth held up under review. The PWA passed my accessibility sweep with zero
  contrast failures, no unnamed controls, no console errors and no overflow at 390 px.
- **The risk is in paths that have never run live.** A static read of the first Azure sign-in found a real race (T10-009) that can
  give you two users; Blob reads and Graph mail polling fail silently (T10-004, T10-007).
- **Two problems are real on your machine today.** `web_search` returns "No results" for ordinary queries because DuckDuckGo serves a
  bot-challenge page (T10-008, reproduced end to end), and the local hub accepts cross-site POSTs and cross-origin sockets (T10-001, reproduced).
- **Do first:** T10-009, T10-008, T10-001 (each is about an hour), then the first real sign-in on `botdesk-dev`.

Counts line (skill format):
`10 of 10 active (Reliability 3, Security 2, Observability 2, Usability 1, Testing 1, Dependencies 1); 18 new IDs; 0 archived; 0 promoted, 0 demoted`

## 2. The tracker (`docs/TOP-10-IMPROVEMENTS.md`, uncommitted, validator: OK, no warnings)

Validator output: `OK: 10 active, 3 backlog, 5 needing a decision, 0 archived (0 done); next ID T10-019`. Keep-alive is `none`.

| Rank | ID | Category | Finding | Impact | Effort |
|---:|---|---|---|---:|---|
| 1 | T10-009 | Reliability | Create each user once when the first requests arrive together | 5 | S |
| 2 | T10-001 | Security | Reject cross-site browser requests to the API and sockets | 4 | S |
| 3 | T10-008 | Reliability | Make web_search fail loudly when DuckDuckGo blocks it | 4 | S |
| 4 | T10-013 | Security | Allow only https, other-origin URLs in the live-view iframe | 3 | S |
| 5 | T10-002 | Reliability | Contain React render errors with an error boundary | 3 | S |
| 6 | T10-006 | Usability | Move toasts off the message composer | 3 | S |
| 7 | T10-010 | Testing | Boot the production hub bundle in the full CI run | 3 | S |
| 8 | T10-004 | Observability | Surface blob and file read errors instead of reporting a missing file | 3 | S |
| 9 | T10-007 | Observability | Log Microsoft Graph mail poll failures | 3 | S |
| 10 | T10-005 | Dependencies | Add Dependabot with grouped weekly updates | 3 | S |

Backlog: T10-011 docs drift (ROADMAP says CI runs E2E on every PR; README still says aca-sandbox is fakes-only; INFRA says the
manifest "may need" credentials but `pwa.config.ts:35` already has it), T10-012 no compression (the hub sent the 462,853-byte bundle
uncompressed to a gzip client), T10-003 request telemetry has only the HTTP method as its name.

Needs a decision (all Impact 4; each fails only the Risk test):
- **T10-014** Sign-in is open to every member of your home tenant (single-tenant app registration, no assignment requirement).
- **T10-015** The dev hub never checks the Host header, so DNS rebinding is still possible after T10-001.
- **T10-016** A Key Vault key rotation would make sealed vault items unreadable (client pinned to the startup version, blob `kid` unused). Inferred.
- **T10-017** Nothing sums or caps spend; routines may start 300 runs an hour.
- **T10-018** In entra mode the hub trusts the principal headers from any caller; it is safe only while Easy Auth sets them.

Dependency audit (`npm audit`, run in the worktree): 6 moderate findings in 6 packages, none high. The only one on a runtime path is
GHSA-3v2p-hm54-8qcq in `@opentelemetry/instrumentation-http` 0.221.0 (patched in 0.222.0), pulled in by `@azure/monitor-opentelemetry`
1.21.0, which is already the latest release and pins `^0.221.0`. It leaks query strings of inbound URLs into spans; the hub's OAuth callback
carries a PKCE-protected code and a single-use state, so practical harm is low and an override to 0.222.0 is a pre-1.0 bump that needs a live
telemetry check. Not in the tracker (not Low risk). The other five are build-time (`vite-plugin-pwa` > `workbox-build` > `glob`/`minimatch`).

## 3. Bigger bets (the 5 that would improve BotDesk most as a product)

### Bet 1: Prove the deployed hub end to end, and give agents a way in
- **Why:** Nothing behind sign-in on `botdesk-dev` has ever run: the hub's own Cosmos, Key Vault and Blob code, the PWA over HTTPS (manifest, service
  worker, push) and the sandbox through the hub. Static review alone already found a first-sign-in bug (T10-009) and two silent-failure spots, so more
  are likely. It also unlocks the phone PWA and Web Push, which need a real HTTPS origin.
- **Evidence:** `docs/ROADMAP.md` Next steps 1 and 2 (step 2 says `scripts/live-e2e.mjs` sends no credentials to a deployed hub); `docs/INFRA.md`
  section 12 "Not verified yet" items 1 to 3 (line 534); `docs/PARITY.md` closing paragraph ("nobody has signed in").
- **Size:** M. **Risk:** Medium (first real data in Cosmos and Key Vault; small blast radius with a test user once T10-009, T10-004 and T10-007 have landed).
- **Dependencies:** land T10-009 first. For agent-driven runs an auth path is needed (a cookie captured once from your browser, or a test-only app role plus
  a token). Baseline cost is already running (about $45 to $55 a month idle) plus sandbox minutes.
- **Who:** an agent can write the checklist and harness and fix what breaks; **you** sign in (ideally with a second test user) and choose the auth path.

### Bet 2: Make research reliable (and measurable)
- **Why:** Research is a headline capability and `web_search` returns nothing on this machine today. T10-008 makes the failure visible; a supported provider
  makes it dependable, including from Azure datacenter addresses. Microsoft Learn says a Responses API request can add the web search tool directly (backed
  by Web IQ), which may incur cost and may send data outside the Azure compliance boundary. Keep DuckDuckGo as the fallback.
- **Evidence:** `src/hub/src/services/web/search.ts:69-77`; the probe (HTTP 202 plus a "select all squares containing a duck" page) and the scripted run
  (`web_search` summary "No results", status ok); `docs/PARITY.md` research row names "Foundry web tools"; Learn: `learn.microsoft.com/azure/foundry/agents/how-to/tools/web-search`.
- **Size:** S to M. **Risk:** Low to Medium (new paid dependency; data-boundary decision).
- **Dependencies:** T10-008; confirm the tool is available on your Foundry resource and deployment (not tested).
- **Who:** an agent once **you** approve the spend and the data-boundary trade-off.

### Bet 3: Evals as a regression gate for prompts and models
- **Why:** Bot behavior is the product (approvals raised, secrets never in a model request, research returns results), and prompts and models change often. Today
  one manual live script covers it (17 checks) and CI runs none of it. A gate would have caught the silent search failure. ROADMAP notes the planner-prompt fix
  was found by exactly this kind of run.
- **Evidence:** `docs/ROADMAP.md` "Ideas worth trying: Evaluation" and Next step 3; `docs/PARITY.md` verification table; `scripts/live-e2e.mjs`; `.github/workflows/ci.yml` (no live steps).
- **Size:** M for a first slice (five scenarios), L for a full suite. **Risk:** Low (test infrastructure); it spends tokens.
- **Dependencies:** a federated identity for CI (ROADMAP step 3), a Foundry project for evals, a token budget, T10-008 landed.
- **Who:** mostly an agent; **you** grant the federated credential, RBAC and budget.

### Bet 4: Spend visibility and guardrails
- **Why:** Every action spends money (tokens with screenshots sent at original detail, sandbox time, Cosmos), and nothing sums or caps it. Usage is stored per run and never shown.
  As the deployment becomes always-on and multi-device, a runaway routine or surprise bill is the most likely painful failure. Start with visibility (today and this week by Bot,
  estimated cost per run, sandbox hours), then soft and hard daily caps with an alert.
- **Evidence:** `src/hub/src/services/runs/service.ts:58,446` (usage stored); no usage anywhere in `src/web/src`; `src/shared/src/limits.ts:16-17` (300 runs an hour);
  `src/agent/src/config.ts:86-99` (per-run budgets only, `imageDetail: 'original'`); `docs/INFRA.md` section 7 (cost notes).
- **Size:** M. **Risk:** Low for visibility, Medium for enforcement (refused runs).
- **Dependencies:** your thresholds and a price table; optional read access to Azure Cost Management.
- **Who:** an agent for metrics and UI; **you** set the limits.

### Bet 5: Windows desktop and Office as a first-class computer (finish `w365-agents`)
- **Why:** A real Windows desktop (Office, Edge, Teams) is the biggest capability beyond the Linux desktop and the most Microsoft-specific thing the product can show.
  PR #4 already proved the gateway route live. What remains makes it usable: the human take-over viewer embed, state handoff (Cloud PCs are non-persistent), JavaScript dialogs,
  and a default token audience.
- **Evidence:** `docs/ROADMAP.md` known gaps (Windows 365 row); `docs/BACKENDS-MICROSOFT.md` "Unvalidated assumptions" (W365 items 1 to 8) and the "dialogs are not handled" note;
  `docs/PARITY.md` (forward input works, embeds unvalidated); `src/computer-core/src/backends/w365/session-api.ts:83` (viewer URL taken as-is).
- **Size:** L. **Risk:** Medium to High (tenant enablement, beta Graph APIs, per-hour Cloud PC cost).
- **Dependencies:** merge PR #4; a tenant admin to enable Windows 365 for Agents and register BotDesk; a pool with licensing and Intune; spend approval.
- **Who:** an agent can do the code (viewer, state handoff, dialogs); **you** and a tenant admin must enable it and approve spend, and live validation needs your tenant.

Also considered, not in the top 5: voice chat and memos with the deployed Realtime model (L; the biggest remaining parity gap, but needs UX and cost decisions first), Teams and Outlook
triggers for routines (M to L; Graph change notifications and admin consent), a GitHub connector that takes a personal access token (S to M), scale-out and HA (L; not needed for one user),
and a bring-your-own-computer agent (L).

## 4. Hands-on UX pass (own isolated hub)

**Setup.** `npm ci` (6 minutes), `npm run build:web`, then `npm run dev -w @botdesk/hub` with the scripted model, a new temp `BOTDESK_HOME`, `MAIL_SMTP_PORT=0`.
**Deviation:** port **8796**, not 8792, because 8792 was already used by another session's dev hub (left alone). Playwright MCP could not find Chrome, so I drove the repo's own
Playwright 1.65.1 and its Chromium 1255 from scripts in this folder. I never touched the running dev hub on port 8787, the main checkout or any `.env`. Afterwards I stopped my computer through the API,
stopped my process chain by exact PIDs (102408, 114804, 111052, 82568, 119016), confirmed port 8796 was free, and deleted the temp home.

**What passed (measured).**
- 32 desktop, tablet and phone page audits: **0 contrast failures** (13 to 92 text nodes checked per page), no unnamed buttons, links or inputs, no images without alt, `lang` and titles set,
  skip link is the first Tab stop, focus ring is a 2 px outline, no horizontal overflow at 390 px, no console errors or failed requests.
- Bootstrap fires 12 parallel API calls and the page is interactive in about 0.25 s on this loaded machine (the JS bundle is 463 kB, uncompressed: T10-012).
- Failure states are good: a failed send shows "Couldn't send. Internal error" with Retry and Discard; a dropped socket shows "Reconnecting..." and recovers to "Live"; the service worker
  loads the shell offline and shows "Can't reach BotDesk" with Try again; a 401 shows the sign-in gate; empty states exist on every page; dialogs trap focus (by code, `ui/overlay.tsx`) and the vault password fields are `type=password`.

**Defects and rough edges, most useful first.**
1. **Toasts cover the message composer** (T10-006). Desktop: `ux\06-bot-after-message.png` (success toast over the hint line) and `ux\61-start-failed-toast.png` (error toast over the box and Send).
   Phone: `ux\70-mobile-toast-over-composer.png`; measured toast box 726 to 772 px high inside the composer 716 to 774, x 74 to 316 over the input. Code: `ui.css:759-765`, `shell.css:505-507`.
2. **A circular error message for a computer that cannot start.** The hub says "The w365-agents backend is not configured: set W365_POOL_ID, W365_SESSION_API, W365_TOKEN_SCOPE." but the toast shows
   "Your Bot's computer isn't running. Start it from Settings, then try again." (`src/web/src/api/client.ts:172,182`; shown from `ComputerPanel.tsx:77`; `client.test.ts:111` asserts it). The panel does show the real
   text, so this is a papercut, but it tells you to do the thing that just failed. Related to the backend-list fix in the other session, so do it after that lands. Screenshot: `ux\61-start-failed-toast.png`.
3. **Computer panel in the error state:** the status chip is clipped ("Needs atte") and the same sentence appears three times with "Computer settings" twice (`ComputerPanel.tsx:95-98,160-170`; `ux\61-start-failed-toast.png`).
4. **The stopped-computer copy is not true.** "Your Bots can't use it until it's running." (`ComputerPanel.tsx:151`) but a run starts the computer on demand (`manager.ts:292-295`). First-run users will think they must press Start before chatting (`ux\01-desktop-first-run.png`).
5. **Heading structure:** no `h1` on the home or first-run screen, and `EmptyState` always renders an `h3` (`feedback.tsx:111`), so Vault, Skills, Routines, Memory, Groups, Notifications, Audit, Teach and More skip from `h1` to `h3` (`ux\results.json`). Minor for screen-reader navigation.
6. **A server error is labeled "Can't reach BotDesk"** (HTTP 500 at start-up shows that headline with "Internal error"; `ux\40-bootstrap-500.png`). Minor.
7. **First-run hints:** nothing on the first screen says the scripted model is active (only Settings, About, and the first reply do). A one-line notice when `health.model.configured` is false would help new users.
   A bad environment value prints a raw ZodError with a stack (`config.ts:172`; I tried `FOUNDRY_ENDPOINT` without `https://`), and a hub without a built PWA answers `/` with a JSON 404 and no hint (`server.ts:132-141`, by reading).
8. **`web_search` is silently empty** (T10-008), which is the most visible defect in actual use. `ux` has no screenshot for it; the evidence is the API transcript (tool part "No results" with status ok).

**Not covered:** take-over on a real page, approval cards with a live model, Web Push and the install prompt (the e2e suite covers the first two on the mock), the Settings page behavior (owned by the other session).

Screenshots (53 PNG files in a `ux` folder, plus `results.json`, `results2.json` and `results3.json`; none of them is in this repository):
`01-desktop-first-run.png`, `04-new-bot-empty-submit.png`, `06-bot-after-message.png`, `10-desktop-<page>.png` (vault, rules, skills, routines, connectors, mail, memory, groups, notifications, settings, audit, teach, more, computer, inbox, nope),
`20-mobile-home.png`, `21-mobile-bot.png`, `23-mobile-<page>.png`, `30-tablet-dark-bot.png`, `40-bootstrap-500.png`, `41-bootstrap-401.png`, `42-slow-bots-loading.png`, `43-offline-reload.png`,
`60-panel-w365-stopped.png`, `61-start-failed-toast.png`, `62-panel-after-error.png`, `63-realtime-dropped.png`, `64-realtime-recovered.png`, `65-vault-add-item.png`, `66-routine-dialog.png`, `70-mobile-toast-over-composer.png`.
Scripts to reproduce: `ux-pass.cjs`, `ux-pass2.cjs`, `ux-pass3.cjs`, `ux-pass4.cjs`, `ux-summarize.cjs`, and `race-demo.mts` (the T10-009 demonstration) in the parent folder.

## 5. Three ready-to-spawn task briefs

Each brief is self-contained (the tracker is uncommitted in my worktree, so spawned sessions will not see it). All three: branch from `main` (4dca2e9), US English, no secrets in code or logs, do not touch
the Settings page or the backend picker (another session owns them), run only targeted tests (`npx vitest run <paths>`), then `npm run lint` and `npm run typecheck`, and open a PR to `russrimm/botdesk`.

**Brief A: make the first Azure sign-in safe (T10-009, then T10-004 and T10-007).**
In `russrimm/botdesk`, fix the first-sign-in identity race, then the two Azure failures that hide in silence. (1) `src/hub/src/repos/users.ts:20-37`: `ensureUser` fills its cache only after the store answers, so two concurrent first requests
(the PWA fires `/api/me` and the `/ws` upgrade together, `src/web/src/app/App.tsx:93-96`) each create a user document on a store with latency such as Cosmos DB; after a restart the hub then picks the earliest document and the account can look empty. Keep a
map of in-flight promises per external ID, share the result, clear it when it settles (also on failure), and add `src/hub/src/repos/users.test.ts` using a store wrapper that delays every call by about 20 ms: two concurrent calls must return the same ID and leave one stored user (the test must fail on the old code).
(2) `src/hub/src/services/artifacts.ts:89-100`: return `undefined` only for a missing file or blob (ENOENT or status 404); log and rethrow everything else so `src/hub/src/routes/files.ts:24-25` answers 500 instead of a misleading 404; extend
`src/hub/src/services/artifacts.test.ts`. (3) `src/hub/src/mail/providers/graph.ts:123,127`: replace the two empty `.catch(() => undefined)` with a rate-limited `log.warn` (status and short message only, never message content; the logger is already passed at `src/hub/src/wiring-features.ts:84`) and add a case in
`src/hub/src/mail/mail.test.ts` where the fake Graph answers 403. One commit per item. Do not commit `docs/TOP-10-IMPROVEMENTS.md`. Report the test commands you ran.

**Brief B: make research work (T10-008, plus a provider prototype behind a flag).**
In `russrimm/botdesk` the Bot's `web_search` tool silently returns "No results": `src/hub/src/services/web/search.ts:69-77` (`DuckDuckGoProvider.search`) only rejects HTTP 400 and above, but `html.duckduckgo.com/html/` answers ordinary queries with HTTP 202 and a bot-challenge page
(text such as "Unfortunately, bots use DuckDuckGo too" and an "anomaly" modal, no result anchors), which parses to an empty list that the tool reports with status ok. Fix it first: treat HTTP 202 or the challenge markers as an error that tells the model to use the browser tools instead, log a warning, keep genuine
no-result pages returning an empty list, and add fixture tests to `src/hub/src/services/web/web.test.ts` (the existing parser tests must still pass; keep the detection in `search()`, not in `parseDuckDuckGoHtml`). Then, as a separate commit, prototype a `FoundryWebSearchProvider` behind `WEB_SEARCH=foundry` (default stays `duckduckgo`) that adds the Responses API web search tool;
read `learn.microsoft.com/azure/foundry/agents/how-to/tools/web-search` first and label anything you could not verify. It must use the existing Foundry client and Entra auth, be covered by a fake endpoint test, and stay off unless configured. Write a short decision note in the PR (cost, data may leave the Azure compliance boundary, availability on the
`FOUNDRY_ENDPOINT` resource); do not enable it by default. Verify the first fix on a dev hub with a scripted `web_search` call through `POST /api/dev/model-script`.

**Brief C: close the cross-site hole on the local hub (T10-001), then the two small web hardenings (T10-013, T10-002).**
In `russrimm/botdesk` the hub accepts cross-site browser requests: `src/hub/src/server.ts:32` allows any WebSocket origin in dev mode, and `:70-87` has no cross-site check, so a web page open in the same browser can POST body-less routes such as `/api/computer/reset` (it deletes the Bot's browser profile, `src/hub/src/services/computers/manager.ts:228`) and attach to `/ws`.
Add an `onRequest` guard: refuse any request whose `Sec-Fetch-Site` is `cross-site` (exclude `/hooks/`, which carry their own bearer keys or signatures), and in dev mode accept WebSocket origins only from the request host or loopback names (the Vite dev server on `localhost:5173` must keep working). Add tests to `src/hub/src/server.test.ts`: cross-site POST and foreign-origin socket get 403; same-origin,
loopback-origin and header-less (curl, Playwright request) calls pass. Run `npm run e2e` once after `npm run build:web` if the machine allows. Do not add a Host-header allow-list (that is a separate decision). Follow-ups if time allows, one commit each: allow only https (or http when the app runs on http), other-origin URLs in the live-view iframe at `src/web/src/components/computer/ComputerPanel.tsx:42-46` with cases in
`ComputerPanel.test.tsx`; and a small React `ErrorBoundary` around the routed page and right panel in `src/web/src/app/Shell.tsx`, tested in `App.test.tsx`.

## 6. Method, confidence and what was left alone

**Verified by running (evidence in this folder or in the tracker).** Cross-site `POST /api/computer/stop` returned 200 and a cross-origin `/ws` handshake delivered its first event (dev mode); a text/plain JSON body to a route with a body schema was refused (400), so the CSRF exposure is limited to body-less POSTs.
`web_search` returned "No results" through a scripted run, and a curl probe returned HTTP 202 and the challenge page. `race-demo.mts` produced two user documents for one principal. `npm audit` (6 moderate), `npm run lint` (clean), the UX audit scripts, the toast geometry, and the missing `content-encoding` on a 462,853-byte asset.
**Verified by reading only.** Everything else cited with `path:line`, including the Cosmos query builder, Key Vault provider, Graph poller, artifacts service, CI file and Bicep.
**Inferred (labeled in the tracker):** that the first Azure sign-in hits the user race and what follows after a restart; that Azure egress is challenged by DuckDuckGo at least as often; that a key rotation breaks unwrap; that the Container Apps ingress does not compress by default; that browser local-network protections may block some cross-site traffic; that the Foundry web search tool is available on your resource.

**Reviewed and found sound** (no need to re-review): `ports/features/safe-http.ts` and `computer-core/src/ip-ranges.ts` (SSRF: DNS checked inside the socket lookup, manual redirects, metadata blocked), `security/crypto.ts` (AES-GCM, per-value keys, AAD binding), the vault's write-only API, `connectors/oauth.ts` (PKCE, hashed single-use state, sealed verifier),
`routines/webhooks.ts` (constant-time keys, 256 KB cap, signatures), `computer-server/src/auth.ts` (timing-safe compare) and its Dockerfile (non-root), `store/cosmos-store.ts` (parameterized queries, field and collection allow-lists), per-bot run queueing, audit and notification retention (180 and 60 days), per-user caps (50 Bots, 200 Skills, 2,000 vault items),
Bicep RBAC scoping (crypto role at key scope, sandbox blob role at container scope), `.gitignore` and a scan of tracked files for secrets (only named fakes and demo credentials).

**Constraints kept.** No source changes; `git status` shows only `docs/TOP-10-IMPROVEMENTS.md`. Nothing committed or pushed. No heavy test runs (lint only). No secret values printed or stored. One repository memory was stored: keep `package-lock.json` `resolved` URLs on `registry.npmjs.org` (ACR builds cannot read the internal feed).

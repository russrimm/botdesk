<!-- top-10-improvements:tracker v1 -->
# Top 10 Improvements: BotDesk

The 10 highest-value, lowest-risk changes for this project, kept at 10 over time. Maintained with the `top-10-improvements` skill.

- **Last refreshed:** 2026-12-08
- **Reviewed at commit:** `8cde564`
- **Active findings:** 10 of 10
- **Completed to date:** 0
- **Keep-alive:** none

## How this list is maintained

- Active holds up to 10 findings. Each has evidence, Impact 3-5, Risk Low, and an Effort size. At most 4 per category, so a higher-impact finding in a full category can wait in the Backlog.
- When a finding lands (Done), disappears (Obsolete), or is rejected (Dismissed), it moves to the Archive. The freed slot goes to the best-ranked Backlog or newly found candidate. An Active finding is replaced only by one with a strictly higher Impact, and never while In progress.
- IDs are never reused and carry no priority; Rank does. Dismissed findings are never proposed again.
- Impact: 5 = likely-exploitable hole, data loss, outage, or broken core flow; 4 = significant win on a common path; 3 = solid win with narrower reach. Effort: S up to 1 hour, M up to 1 day, L more than 1 day.
- To refresh, ask your agent to "refresh the top 10" (skill: `top-10-improvements`). After editing by hand, run `python <skill dir>/scripts/validate_tracker.py docs/TOP-10-IMPROVEMENTS.md`, where `<skill dir>` is the skill's folder (`~/.copilot/skills/top-10-improvements`).

## Active findings

| Rank | ID | Category | Finding | Impact | Risk | Effort | Status |
|---:|---|---|---|---:|---|---|---|
| 1 | T10-009 | Reliability | Create each user once when the first requests arrive together | 5 | Low | S | Open |
| 2 | T10-001 | Security | Reject cross-site browser requests to the API and sockets | 4 | Low | S | Open |
| 3 | T10-008 | Reliability | Make web_search fail loudly when DuckDuckGo blocks it | 4 | Low | S | Open |
| 4 | T10-013 | Security | Allow only https, other-origin URLs in the live-view iframe | 3 | Low | S | Open |
| 5 | T10-002 | Reliability | Contain React render errors with an error boundary | 3 | Low | S | Open |
| 6 | T10-006 | Usability | Move toasts off the message composer | 3 | Low | S | Open |
| 7 | T10-010 | Testing | Boot the production hub bundle in the full CI run | 3 | Low | S | Open |
| 8 | T10-004 | Observability | Surface blob and file read errors instead of reporting a missing file | 3 | Low | S | Open |
| 9 | T10-007 | Observability | Log Microsoft Graph mail poll failures | 3 | Low | S | Open |
| 10 | T10-005 | Dependencies | Add Dependabot with grouped weekly updates | 3 | Low | S | Open |

## Finding details

### T10-009 — Create each user once when the first requests arrive together
- **Category:** Reliability · **Impact:** 5 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/hub/src/repos/users.ts:20-37`: `ensureUser` fills its cache only after the store answers and has no in-flight guard. `src/web/src/app/App.tsx:93-96` starts `/api/me` and the `/ws` upgrade together. With a 20 ms store, two concurrent calls created two user documents.
- **Why it matters:** On Cosmos DB the first sign-in can store two users for one person. After the next restart or deploy the hub picks the earliest, so Bots and vault items made under the other look gone, or the live socket listens under a user that never gets events.
- **Proposed change:** Keep a map of in-flight `ensureUser` promises per external ID, share the result between callers and clear the entry when it settles. Add `src/hub/src/repos/users.test.ts` with a delayed store and two concurrent calls.
- **Risk & rollback:** A single caller behaves exactly as before and SQLite is synchronous, so no legitimate flow depends on duplicate users. Nobody has signed in on Azure yet, so there is nothing to clean up. Revert one file.
- **Verify:** Run `npx vitest run src/hub/src/repos`: the new test fails before the change (two IDs, two documents) and passes after (one of each). After the first Azure sign-in, query Cosmos for your object ID and expect one user.
- **Added:** 2026-12-08

### T10-001 — Reject cross-site browser requests to the API and sockets
- **Category:** Security · **Impact:** 4 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/hub/src/server.ts:32` accepts any socket origin in dev mode and `:70-87` has no cross-site check. `src/hub/src/routes/computer.ts:15-27` has body-less POSTs, and `src/hub/src/services/computers/manager.ts:231` deletes the browser profile on reset. A test hub accepted a cross-site POST and socket.
- **Why it matters:** Any web page open in the same browser can restart or reset the Bot's computer (dropping its saved sign-ins) with a simple cross-site POST, and can attach to the realtime socket. Browser local-network protections may block some of this (inferred).
- **Proposed change:** Add an `onRequest` check that refuses requests with `Sec-Fetch-Site: cross-site` (except `/hooks/`), and in dev mode accept socket origins only from the request host or loopback names. Add tests to `src/hub/src/server.test.ts`.
- **Risk & rollback:** The PWA is same-origin, curl and Playwright's request client send no `Sec-Fetch-Site`, the Vite server on loopback stays allowed, and the hub sets no CORS headers, so no legitimate cross-site client exists. Revert one hook.
- **Verify:** Run `npx vitest run src/hub/src/server.test.ts`: a cross-site POST and a foreign-origin socket get 403; same-origin, loopback-origin and header-less calls pass. Then load the PWA from a built hub once.
- **Added:** 2026-12-08

### T10-008 — Make web_search fail loudly when DuckDuckGo blocks it
- **Category:** Reliability · **Impact:** 4 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/hub/src/services/web/search.ts:76-77` rejects only HTTP 400 and above, then parses. A live probe from this machine got HTTP 202 and a bot-challenge page, and a scripted `web_search` run reported "No results" with status ok. `src/hub/src/services/web/service.ts:65-70` passes it on unchanged.
- **Why it matters:** The Bot's main research tool silently returns nothing, so the model concludes the web has no answer instead of switching to the browser. Azure datacenter egress is likely to be challenged at least as often (inferred).
- **Proposed change:** In `DuckDuckGoProvider.search`, treat HTTP 202 or the challenge markers as an error that tells the model to use the browser tools, and log a warning. Add a fixture test to `src/hub/src/services/web/web.test.ts`.
- **Risk & rollback:** Only the challenge page changes, from an empty list to an error; real results and genuine no-result pages are untouched, and the tool error path already handles thrown errors. Revert one file.
- **Verify:** Run `npx vitest run src/hub/src/services/web`. On a dev hub, queue a scripted `web_search` call and confirm the tool part shows an error with guidance instead of "No results".
- **Added:** 2026-12-08

### T10-013 — Allow only https, other-origin URLs in the live-view iframe
- **Category:** Security · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/web/src/components/computer/ComputerPanel.tsx:42-46` renders the backend's URL in an iframe that allows scripts and same-origin. `src/hub/src/services/computers/manager.ts:187-188` forwards it unchanged, and `src/computer-core/src/backends/w365/session-api.ts:83` accepts any string.
- **Why it matters:** A `javascript:` or same-origin URL from a faulty or hostile backend response would run with the hub's own origin and session. The Playwright parser limits schemes (`src/computer-core/src/backends/foundry-browser/results.ts:95`); the Windows 365 path does not.
- **Proposed change:** Before rendering, parse the URL and show "Live view unavailable" unless it is https (or http when the app itself runs on http) and its origin differs from the app's. Add cases to `src/web/src/components/computer/ComputerPanel.test.tsx`.
- **Risk & rollback:** Real vendor viewers are https on other origins, and mock URLs only use http when the app does. No legitimate flow embeds the hub itself, which `X-Frame-Options: DENY` already blocks. Revert one component.
- **Verify:** Run `npx vitest run src/web/src/components/computer`: `javascript:`, `data:`, same-origin and cross-scheme URLs show the fallback and an https vendor URL renders. Then open a mock embedded screen in the PWA.
- **Added:** 2026-12-08

### T10-002 — Contain React render errors with an error boundary
- **Category:** Reliability · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/web/src/main.tsx:17-19` and `src/web/src/app/App.tsx:128-136` mount `Shell` with no error boundary anywhere in `src/web/src`. A render exception in any page or message part unmounts the whole app, including approval and take-over controls.
- **Why it matters:** One bad event, a version skew between the cached PWA and a newer hub, or a single page bug leaves a blank screen with no way back, which blocks approvals while a Bot waits.
- **Proposed change:** Add a small `ErrorBoundary` that shows "Something went wrong" with Reload, wrap the routed page and the right panel separately in `Shell`, and test it in `src/web/src/app/App.test.tsx`.
- **Risk & rollback:** The wrapper renders its children unchanged unless something throws; no API, data or style changes. Remove the wrapper to revert.
- **Verify:** Run `npx vitest run src/web/src/app`: a component that throws inside a page shows the fallback while the rail stays usable. In a browser, force an error once and confirm Reload recovers.
- **Added:** 2026-12-08

### T10-006 — Move toasts off the message composer
- **Category:** Usability · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/web/src/styles/ui.css:761-767` pins toasts to the bottom center and `src/web/src/styles/shell.css:505-507` keeps them 12 px above the phone tab bar. Measured on a 390 px viewport, the toast box sat inside the composer box; on desktop a long error toast covers most of it, including Send.
- **Why it matters:** After creating a Bot (toast "is ready. Say hello.") or after any error, a toast covers the message box for 5 to 8 seconds on the screen people use most.
- **Proposed change:** Anchor `.toasts` to the top of the viewport (below the header, plus the safe-area inset) on every layout and drop the tab-bar offset in `shell.css`; keep the animation and live-region markup.
- **Risk & rollback:** CSS only; no markup or behavior changes and no test asserts toast position. Nothing else sits top-center. Revert two rules.
- **Verify:** Run `npm run build:web`, open the PWA at 1440 and 390 px wide, trigger a toast (for example create a Bot) and compare bounding boxes: no overlap with the composer or tab bar.
- **Added:** 2026-12-08

### T10-010 — Boot the production hub bundle in the full CI run
- **Category:** Testing · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `.github/workflows/ci.yml:38-45` builds the bundle only on the schedule and never runs it, and `tests/e2e/playwright.config.ts:40` starts the hub from TypeScript sources. `docs/INFRA.md` section 12 records the bundle boot test as done by hand.
- **Why it matters:** Bundle-only failures (a missing external, a wrong path, ESM or CommonJS interop) first show up at `azd deploy`, where a failed revision costs minutes and unclear logs. The Azure image runs only this bundle.
- **Proposed change:** Add `scripts/smoke-hub-bundle.mjs` that starts `src/hub/dist/main.mjs` in a temp home with dev auth and the scripted model, waits for `/api/health`, fetches `/`, and exits; call it after `npm run build` in the scheduled and manual part of `ci.yml`.
- **Risk & rollback:** CI only, in the scheduled and manual runs that already build, so pull-request minutes stay the same. Delete the step and script to revert.
- **Verify:** Run `npm run build`, then `node scripts/smoke-hub-bundle.mjs`: it prints OK and exits 0. Break an import on purpose and confirm it exits non-zero.
- **Added:** 2026-12-08

### T10-004 — Surface blob and file read errors instead of reporting a missing file
- **Category:** Observability · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/hub/src/services/artifacts.ts:89-100` turns every read error into `undefined`, and `src/hub/src/routes/files.ts:24-25` then answers 404 "File not found" with nothing logged. The Blob path has never run in the hub (`docs/INFRA.md` section 12).
- **Why it matters:** A role, DNS or token fault on the first Azure run would show every attachment and thumbnail as deleted and leave no log line to explain it.
- **Proposed change:** Return `undefined` only for a missing file or blob (ENOENT or status 404); log and rethrow anything else so the route answers 500 and the error handler records it. Add cases to `src/hub/src/services/artifacts.test.ts` with a failing blob double.
- **Risk & rollback:** Missing files behave as before; only storage faults change, from a misleading 404 to a logged 500. Revert one function.
- **Verify:** Run `npx vitest run src/hub/src/services/artifacts.test.ts`: 404 for a missing record, 200 for a stored file, and a thrown error plus a warning for a faulty blob client.
- **Added:** 2026-12-08

### T10-007 — Log Microsoft Graph mail poll failures
- **Category:** Observability · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `src/hub/src/mail/providers/graph.ts:123,127` swallow every poll error with an empty catch, and `:245` throws on any non-OK Graph answer. `src/hub/src/wiring-features.ts:84` already passes a logger. Graph mail has never run live (`docs/ROADMAP.md`, next step 1).
- **Why it matters:** The likeliest first failures (missing consent or mailbox scoping, wrong mailbox, token audience) would leave inbound mail silently empty with nothing in the logs.
- **Proposed change:** In `start()`, catch poll errors and call `this.#o.log?.warn` with the status and a short message only, never message content, at most once a minute for repeats. Add a test in `src/hub/src/mail/mail.test.ts` where the fake Graph returns 403.
- **Risk & rollback:** Logging only; the poll loop, cursor and delivery are unchanged and no message text is logged. Revert two call sites.
- **Verify:** Run `npx vitest run src/hub/src/mail/mail.test.ts`: with the fake Graph answering 403 the logger receives one warning containing the status and no message text.
- **Added:** 2026-12-08

### T10-005 — Add Dependabot with grouped weekly updates
- **Category:** Dependencies · **Impact:** 3 · **Risk:** Low · **Effort:** S
- **Evidence:** `.github/workflows/ci.yml:1` is the only file under `.github/`; there is no Dependabot or Renovate configuration. `npm audit` reports 6 moderate findings, for example GHSA-3v2p-hm54-8qcq via `src/hub/package.json:39` and GHSA-3g3m-2fjr-6pw4 via `vite-plugin-pwa`, and nothing proposes fixes.
- **Why it matters:** About 900 locked packages and the pinned telemetry and Playwright versions drift silently; advisories surface only when someone runs an audit by hand.
- **Proposed change:** Add `.github/dependabot.yml` for npm (root workspace) and GitHub Actions: weekly, grouped minor and patch updates, a low open-PR limit, and ignore major bumps of `playwright` and `@azure/monitor-opentelemetry` (pinned on purpose).
- **Risk & rollback:** A config file only: it opens pull requests and changes nothing until merged, and grouping plus a PR limit keeps Actions minutes in check after the recent cost cut. Delete the file to stop.
- **Verify:** After merging, the Dependabot tab lists both ecosystems without errors and the first run opens at most the configured number of grouped pull requests. Check that any lockfile change keeps public registry URLs (`docs/INFRA.md`, lockfile note).
- **Added:** 2026-12-08

## Backlog

Qualifying candidates waiting for a slot (at most 10). Re-verify the evidence before promoting one.

| ID | Category | Candidate | Impact | Risk | Effort | Evidence |
|---|---|---|---:|---|---|---|
| T10-011 | Documentation | Correct the CI, aca-sandbox and manifest status claims in ROADMAP, README and INFRA | 3 | Low | S | `docs/ROADMAP.md:15`, `README.md:51`, `docs/INFRA.md:538`, `.github/workflows/ci.yml:38-45`, `src/web/pwa.config.ts:35` |
| T10-012 | Performance | Compress the PWA assets and JSON responses (a test hub sent the 462,853-byte bundle uncompressed to a gzip client) | 3 | Low | M | `src/hub/src/server.ts:119-126`, `src/hub/package.json:15-30` |
| T10-003 | Observability | Name Application Insights requests by route (they carry only the HTTP method today) | 3 | Low | M | `src/hub/src/telemetry/index.ts:46-47`, `docs/ROADMAP.md:24`, `docs/INFRA.md:550` |

## Needs a decision

High-impact observations that fail only the Risk test, so they are not in the Top 10 (at most 5). The owner can dismiss one, approve a low-risk first step (it becomes a new finding), or ask for a plan.

| ID | Category | Observation | Impact | Why it is not Low | Evidence |
|---|---|---|---:|---|---|
| T10-014 | Security | Sign-in is open to every member of the home tenant, so anyone who finds the hub URL gets their own Bot, sandbox and model spend on your subscription | 4 | Changes who may sign in; needs a group choice and an Entra admin step, and locks out anyone outside it | `scripts/postprovision.ps1:280`, `infra/modules/hub-app.bicep:240`, `docs/INFRA.md:499` |
| T10-015 | Security | The dev hub never checks the Host header, so a DNS-rebinding page could read the API as the dev user even after the cross-site guard in T10-001 | 4 | A loopback-only Host rule breaks dev tunnels and custom host names; it needs an opt-in allow-list setting | `src/hub/src/server.ts:70-87`, `src/hub/src/config.ts:182`, `src/hub/src/auth.ts:43-48` |
| T10-016 | Reliability | A Key Vault key rotation would make sealed vault items and saved computer state unreadable after the next start: the client is pinned to the version found at startup and the blob's key ID is never used to unwrap (inferred, not run against a rotated key) | 4 | Needs a key-provider interface change across crypto, the Key Vault provider and tests (more than 3 files) and a rotation test against a real vault | `src/hub/src/security/keyvault-provider.ts:21-31`, `src/hub/src/security/crypto.ts:9,56,61` |
| T10-017 | Cost | Nothing sums or caps spend: token totals are stored per run but never shown, routines may start 300 runs an hour, and screenshots go to the model at original detail | 4 | New limits would refuse runs and need decisions on thresholds and prices; a reporting-only first step could become a new finding | `src/hub/src/services/runs/service.ts:446`, `src/shared/src/limits.ts:16-17`, `src/agent/src/config.ts:86-99` |
| T10-018 | Security | In entra mode the hub accepts the X-MS-CLIENT-PRINCIPAL headers from any caller, so it is safe only while Container Apps authentication sets them; the skip flags call the no-auth state fail-closed, but a request that carries the header is accepted | 4 | A fix needs token validation or a private ingress plus a rollout, or a reliable way to detect missing authentication at startup | `src/hub/src/auth.ts:51-69`, `src/hub/src/server.test.ts:73`, `scripts/postprovision.ps1:24,240` |

## Archive

| ID | Category | Finding | Outcome | Date | Reference / reason |
|---|---|---|---|---|---|

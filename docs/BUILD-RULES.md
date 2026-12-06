# Build rules for every contributor (human or agent)

Project root: `C:\Scout\botdesk` (Windows, PowerShell). Read `docs/ARCHITECTURE.md` and `src/shared/src/**` first.
The shared contracts are authoritative. **Do not edit `src/shared`**; if you need a contract change, describe it in your
final report (exact proposed TypeScript) and work around it locally.

## Environment facts
- Node 26, npm 11 workspaces, TypeScript 6, Vitest 5, ESLint 10 (flat config), Prettier. ESM everywhere.
- Playwright is pinned to **1.65.1** with Chromium already installed (headless launch works).
- **No Docker on this machine.** WSL2 has Ubuntu-24.04 (running) and `PCMClawUbuntu` (stopped; do not touch). Azure CLI is
  logged in (subscription `ME-DIAx88967305-rurimmer-1`). `azd` and `az bicep` are available.
- Foundry endpoint (verified): `https://cog-jsiqy33thzkaa.cognitiveservices.azure.com/`, deployment `gpt-6-luna`.
  Token: `az account get-access-token --resource https://cognitiveservices.azure.com`. Responses API:
  `POST {endpoint}openai/v1/responses` with `tools:[{"type":"computer"}]` returns `computer_call.actions[]` (batched).
  Keep live model calls to a minimum (a handful of small requests) and never print tokens.
- Microsoft Learn MCP tools (`microsoft-learn-microsoft_docs_search` / `_fetch`) are deferred: call `tool_search_tool`
  with pattern `microsoft_docs` to load them. Use them to verify Azure facts; never invent APIs, options, or settings.

## Commands (run from `C:\Scout\botdesk`)
- Tests for your area only: `npx vitest run <path>` (e.g. `npx vitest run src/computer-core`).
- Typecheck one package: `npm run typecheck -w @botdesk/<name>` (names: shared, computer-core, computer-server, agent, hub, web, demo-site).
- Lint only your own paths: `npx eslint <paths>` (do not run repo-wide lint; other packages are in flux).
- **Do not run `npm install` / `npm add`.** All planned dependencies are already installed. If you truly need another package,
  take the mutex first so parallel installs cannot corrupt `node_modules`:
  `New-Item -ItemType File C:\Scout\botdesk\.npm.lock -ErrorAction Stop` (retry every few seconds if it exists), run
  `npm install <pkg> -w @botdesk/<name> --no-audit --no-fund`, then `Remove-Item C:\Scout\botdesk\.npm.lock`.
  Mention every added dependency in your report.
- Never use `npx playwright` (not linked at root); use `node node_modules/playwright/cli.js ...` if needed.

## Boundaries
- Only create/modify files inside the paths your task owns. Other agents are working in parallel in other packages.
- Do not git commit. Do not delete files you did not create. Clean up temp files you create.
- Do not start long-running servers and leave them running; stop anything you start.
- Never log, print, or commit secrets/tokens. Test secrets must be obviously fake.

## Quality bar
- TypeScript strict; `import type` for types; no `any` without a one-line justification; no TODO stubs that pretend to work.
  If something cannot be verified here (cloud service, tenant feature), implement against the documented API, isolate it behind
  an interface, ship a fake/mock server for tests, and label it `(unvalidated)` in a code comment and in your report.
- US English everywhere (code, comments, UI copy, docs).
- Tests must be deterministic (no sleeps longer than ~1s without a reason; no dependence on internet access; use local fixtures).
- Keep modules small and export a clear public API from the package `index.ts`.

## Final report format (your last message)
1. What you built (files/dirs, public API summary).
2. Verification: the exact commands you ran and their pass/fail counts.
3. Contract change requests (proposed TypeScript) and assumptions other packages must honor.
4. Known gaps / unvalidated pieces / follow-ups.
Keep the report under ~400 words.

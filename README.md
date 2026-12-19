# BotDesk

A reference implementation of **persistent-computer AI bots**: the Grok Bot feature set (a durable "Bot" per job, a dedicated computer that signs in to websites, runs applications and researches information) built on Azure and Microsoft Foundry, with a local development mode.

- **Bots** are durable teammates with a conversation, memory, skills and routines. All of a user's Bots share one persistent **computer** and each works on its own **screen**.
- **Skills from GitHub.** Import ready-made skills from awesome-copilot and other repositories that follow the Agent Skills layout, through a menu on the Skills page: search a repository, preview each skill as source text, and import several at once. They arrive as drafts that remember their origin (repository, folder, commit, license). Nothing is turned on for a Bot until you publish it and enable it for that Bot. See the trust model in [`docs/SECURITY.md`](docs/SECURITY.md).
- **The computer** is a browser, shell, files and (on the Linux desktop backends) real desktop apps. A computer-use model (`gpt-6-luna` through the Foundry Responses API `computer` tool) drives it.
- **Sign in without exposing credentials.** A write-only vault, domain-bound fill, one-time codes, secure forms, and a human **take-over** for SSO, passkeys and CAPTCHAs.
- **Safe by default.** Auto Review gates consequential actions, approval cards ask before anything is sent, paid or deleted, web content is never treated as instructions, and routines draft instead of sending.
- **Everywhere.** A responsive, installable PWA with push notifications; a hub you can run locally or deploy to Azure Container Apps with `azd`.
- **Phone calls (optional, off by default).** A Bot can call a business through Twilio and a speech-to-speech model: it waits on hold, presses menu keys, shows a live transcript, asks you in the middle of the call, and always says it is an AI. Built and tested against fakes only; nothing has run against a real carrier, model or phone. See [`docs/VOICE-CALLS.md`](docs/VOICE-CALLS.md).

How each Grok Bot capability maps to this repository and to Microsoft services is in [`docs/PARITY.md`](docs/PARITY.md), including what was verified and what was not.

## Quick start (local)

Prerequisites: Node 22.13+ (the hub uses the built-in `node:sqlite`; developed on Node 26, the container images use Node 24) and a Chromium for Playwright. Windows, macOS and Linux work for the local browser; the Linux desktop backend needs Windows with WSL2.

```powershell
npm ci
npm exec -w @botdesk/computer-core -- playwright install chromium   # once
npm run build:web                                                    # the hub serves the PWA when it is built
npm run dev                                                          # http://localhost:8787, scripted model, your local Chromium
```

The scripted model is an offline stand-in that only answers canned replies. For the real thing, point the hub at a Foundry resource that has a `computer` tool capable deployment (this build uses `gpt-6-luna`) and sign in with `az login`:

```powershell
$env:FOUNDRY_ENDPOINT   = "https://<your-resource>.cognitiveservices.azure.com/"
$env:FOUNDRY_DEPLOYMENT = "gpt-6-luna"
npm run dev
```

To avoid retyping them, put the settings in a `.env` file at the repo root (it is git-ignored and kept out of the container build). `npm run dev` and `npm start` load it when it exists:

```
FOUNDRY_ENDPOINT=https://<your-resource>.cognitiveservices.azure.com/
FOUNDRY_DEPLOYMENT=gpt-6-luna
```

`.env.example` lists every setting the hub reads. A variable already set in your shell wins over the file, and the hub reads the file only at start, so restart it after editing. These two values are not secrets: the hub signs in to Azure with `az login`, so no key is needed.

A guided walkthrough with the bundled demo site (sign-in + one-time code + an approval + a human take-over) is in [`src/hub/README.md`](src/hub/README.md). Prefer to watch it run? `node scripts/live-e2e.mjs --start` does the same against the real model and checks the result.

Use **Maximize computer** in the Computer panel to fill the screen while watching or taking control. The live view and take-control controls stay together; choose **Restore computer** or press **Esc** to return to the panel. This requires a browser that supports fullscreen.

### Fast chat with Dragon HD Flash speech

Optional **Fast chat** answers conversational text with a separate `gpt-5.4-mini` deployment on your Foundry endpoint, without tools or computer access. **Computer agent** keeps the existing `FOUNDRY_DEPLOYMENT` and its tools. Enable `FAST_CHAT_ENABLED=true`; `.env.example` lists the deployment and Speech settings.

For AI-generated spoken replies, configure an Azure Speech resource in a region supporting your selected voice, with `SPEECH_REGION` and `SPEECH_RESOURCE_ID`. The default is **Tiana Dragon HD Flash** (`en-US-Tiana:DragonHDFlashLatestNeural`); grant the hub identity **Cognitive Services Speech User** on that resource. Azure credentials stay on the hub. See [the runbook](docs/RUNBOOK.md#fast-chat-and-spoken-replies) for limits and troubleshooting.

Fast chat is selected initially when enabled. **Speak fast replies** automatically reads only new Fast chat replies sent from that tab; uncheck it to mute, or use **Stop speech**, **Read aloud**, and **Play reply**. Text remains available if speech fails. Audio starts after the short text reply and synthesis complete, not as a real-time speech stream. Browser autoplay rules may require **Play reply**. Both model use and Speech synthesis are billable; this feature does not impose a dollar spend cap.

## Where a Bot's computer can live

One `Computer` interface, six backends. Set `COMPUTER_BACKEND` (or switch in the UI).

| Backend | Where it runs | Desktop apps | State | Verified |
|---|---|---|---|---|
| `local-chromium` | Playwright Chromium on your PC | no | profile directory | **live** |
| `local-linux-desktop` | A dedicated WSL2 distro: Xvfb, openbox, Chromium, xdotool, shell | **yes** | distro disk | **live** |
| `aca-sandbox` | An Azure Container Apps Sandbox microVM (suspend and resume, snapshots) | yes | suspendable | in-process fakes only |
| `aca-session` | An ACA dynamic-session custom container; the hub saves its state to Blob | yes | ephemeral, saved | in-process fakes only |
| `foundry-browser` | Playwright Workspaces remote MCP (the managed browser behind Foundry browser automation) | no | ephemeral | in-process fakes only |
| `w365-agents` | Windows 365 for Agents Cloud PC (tenant enablement needed) | yes (Windows) | reset on release | in-process fakes; the gateway route was checked live: sign-in, handshake and real Cloud PC sessions |

Setup, environment variables and caveats for each are in [`docs/COMPUTER-SERVER.md`](docs/COMPUTER-SERVER.md) (Linux desktop, sandboxes, sessions) and [`docs/BACKENDS-MICROSOFT.md`](docs/BACKENDS-MICROSOFT.md) (Playwright Workspaces, Windows 365). A backend that is not configured says exactly which settings are missing: the Settings page greys it out with that list, and a saved choice that this hub cannot run falls back to `COMPUTER_BACKEND`.

The dedicated Linux desktop on Windows:

```powershell
scripts\wsl-setup.ps1            # creates the distro "botdesk-computer" (several minutes: apt packages, Node, Chromium)
npm run build:computer           # bundles the computer-server that runs inside it
$env:COMPUTER_BACKEND = "local-linux-desktop"
npm run dev
scripts\wsl-status.ps1 ; scripts\wsl-stop.ps1 ; scripts\wsl-remove.ps1 -Yes
```

## Commands

| | |
|---|---|
| `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` | The gate. 2010 tests across 115 files, plus a clean build of the PWA and the hub bundle. |
| `npm run e2e` | Playwright against the real PWA and a real hub (scripted model, deterministic): chat, approvals, drafts, take-over, write-only vault. Needs `npm run build:web` first. |
| `node scripts/live-e2e.mjs --start` | **Live** scenarios with the real model and Chromium: sign-in with a vault password and TOTP, approval before a consequential click, human take-over, a prompt-injection page, research, and a secret-leak scan. Needs `FOUNDRY_ENDPOINT` and `az login`. |
| `node scripts/live-e2e.mjs --start --suite wsl` | The same idea on the WSL2 Linux desktop: a shell command, a real desktop app (xterm), the web from a headed browser. |
| `npm run test:wsl -w @botdesk/computer-server` | The computer-server against the real distro (builds the bundle first). |
| `npx vitest run src/hub/src/telephony` | The phone-call bridge against the fake carrier and the fake Realtime server (no account, network or phone). Part of `npm test`. See [`docs/VOICE-CALLS.md`](docs/VOICE-CALLS.md). |

CI runs lint, type checks, non-browser unit tests, and Bicep validation on PRs and
pushes to `main`. The complete test suite (including real Chromium), production
build, and PWA E2E suite run daily at 07:37 UTC or through **Run workflow**.
`BOTDESK_TEST_TIER=unit` selects the fast unit tier; ordinary `npm test` still runs
every test. Browser-backed tests are listed in `vitest.config.ts`; add new real-browser
tests there so the unit tier never needs a Chromium installation. Fast and full
runs have separate cancellation groups.

## Deploy to Azure

`azd` and Bicep, subscription scope: Container Apps (the hub and the PWA) in a virtual network, a sandbox group, Cosmos DB (serverless, Entra only), Key Vault, Blob Storage (all three behind private endpoints, public access off), ACR, Log Analytics and Application Insights, two managed identities, and optional Playwright Workspaces and session pool. It reuses an existing Foundry resource and only adds role assignments.

Deployed to the `botdesk-dev` environment of the dev subscription on 2026-12-06, and redeployed twice on 2026-12-13 (the second time with the first-sign-in fix); sign-in there is restricted to one account. Provisioning, the hooks, both image builds, the hub deployment, the sign-in redirect and a connectivity and RBAC probe from inside the environment are verified live; nobody has signed in yet, and no sandbox has been started. Read [`docs/INFRA.md`](docs/INFRA.md) first: prerequisites, parameters, the cost notes (an estimated idle baseline of about $45 to $55 a month with private networking, plus usage), the RBAC matrix, the hooks, what was verified live (section 12), and the troubleshooting table, which records what went wrong on the first deployment (a tenant policy that disables public network access, a Cosmos DB region restriction, the session pool's standing cost, and two Azure CLI problems).

```powershell
azd env new botdesk-dev
azd up        # creates billable resources: read docs/INFRA.md section 5 first
```

Phone calls are an optional extra (`ENABLE_VOICE_CALLS`, off by default) that needs a Twilio account, a realtime model deployment and a Key Vault secret first; `docs/INFRA.md` section 10 and [`docs/VOICE-CALLS.md`](docs/VOICE-CALLS.md) have the steps.

## Repository layout

| Path | What it is |
|---|---|
| `src/shared` | Domain types, the `Computer` interface, the REST and event contracts, limits, `Secret`. |
| `src/agent` | The Bot runtime: planner, computer-use loop, tools, Auto Review, memory and skills. Talks to the world only through ports. |
| `src/computer-core` | `Computer` backends and client adapters, secure fill, domain binding, network policy, extraction. |
| `src/computer-server` | The HTTP server that runs inside a Linux desktop computer, its Dockerfile, and the WSL2 scripts. |
| `src/hub` | API, realtime, stores, vault, approvals, routines, connectors, mail, push, phone calls (`src/hub/src/telephony`); implements the agent's ports. |
| `src/web` | The PWA. |
| `tests/demo-site`, `tests/e2e` | A local fixture site (login, TOTP, consequential actions, research, injection) and the Playwright suite. |
| `infra`, `azure.yaml`, `scripts` | Bicep, azd configuration, hooks, build and WSL scripts, the live driver. |
| `docs` | See below. |

## Documentation

| | |
|---|---|
| [`docs/PARITY.md`](docs/PARITY.md) | Grok Bot feature by feature: what BotDesk does, the Microsoft-native option, status, and the verification evidence. |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Components, security invariants, core flows, backends, environment variables. |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Threat model, controls, and what is deliberately not protected. |
| [`docs/RUNBOOK.md`](docs/RUNBOOK.md) | Operating it: start, stop, recover, rotate, and what to check when something is wrong. |
| [`docs/INFRA.md`](docs/INFRA.md) | The Azure deployment. |
| [`docs/VOICE-CALLS.md`](docs/VOICE-CALLS.md) | Phone calls: what is built, the decisions (Twilio, the Realtime protocol), setup, safety rules, cost model, privacy, and what has and has not been verified. |
| [`docs/COMPUTER-SERVER.md`](docs/COMPUTER-SERVER.md), [`docs/BACKENDS-MICROSOFT.md`](docs/BACKENDS-MICROSOFT.md) | The computer backends. |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | What is out of scope and what to do next. |
| [`docs/BUILD-RULES.md`](docs/BUILD-RULES.md) | Engineering conventions. |
| [`docs/notes/`](docs/notes/README.md) | Dated working notes: the first research pass and a code review. Snapshots, not current documentation. |

## Responsible use

Bots sign in to real accounts and act on them. Automating a site can violate its terms, and sites will block or challenge automation: the take-over path exists for that. Start with accounts and data you can afford to lose, keep **Ask first** rules for anything that sends, buys, deletes or shares, and read `docs/SECURITY.md` before giving a Bot access to anything that matters. A phone call is a conversation with a real person: the consent, recording and automated-call rules that apply to you are yours to check (`docs/VOICE-CALLS.md` section 10).

US English throughout.

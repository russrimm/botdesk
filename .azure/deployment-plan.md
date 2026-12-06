# Azure Deployment Plan

> **Status:** Deployed

Generated: 2026-12-05 (plan approved by user 2026-12-05; check-ins at milestones M1/M2/M3). Build finished 2026-12-06: M1 and M2 verified locally (see `docs/PARITY.md`, Verification evidence). **Deployed to `botdesk-dev` on 2026-12-06** (user-approved billable deployment; see section 11, Deployment Proof). The deployment changed the networking design (private endpoints, section 5) and the cost estimate (section 6): see the deviations in section 8.

---

## 1. Project Overview

**Goal:** BotDesk (working title) — a reference implementation that emulates the Grok Bot feature set. Durable "Bots" share a persistent per-user computer (browser + shell + files), drive it with a computer-use loop to sign in to websites, run applications, and research information, with Vault / Secure-Form sign-in, human take-over, approval cards (Auto Review), memory, multi-bot groups, skills/routines, MCP connectors, a bot email address, and a mobile-friendly PWA. Azure-deployable with azd/Bicep, plus a local dev mode.

**Path:** New Project

**In scope (user-selected):** secure sign-in, approvals, research, skills + routines (+ teach-by-demonstration), multi-bot, connectors (MCP + bot email), mobile/PWA. **Out of scope (roadmap):** payments/wallets, enterprise controls (team bots, SSO/SCIM, network policy UI, audit export).

---

## 2. Requirements

| Attribute | Value |
|-----------|-------|
| Classification | POC / reference implementation |
| Scale | Small (<1K users) |
| Budget | Cost-Optimized |
| **Subscription** | ME-DIAx88967305-rurimmer-1 (ad72197d-5fd1-4d98-b110-1b7fc6a87997) — ✅ confirmed by user |
| **Location** | eastus — ✅ confirmed by user |
| Compliance | None stated; no data-residency constraint |
| Auth | Microsoft Entra sign-in via Container Apps authentication (✅ confirmed) |
| Model | Reuse existing Foundry resource `cog-jsiqy33thzkaa` (rg-bropilot-harness, eastus), deployment `gpt-6-luna` — ✅ confirmed; IaC only adds RBAC |

## Azure Context
- **Subscription**: ME-DIAx88967305-rurimmer-1 (ad72197d-5fd1-4d98-b110-1b7fc6a87997)
- **Tenant**: 9a35777a-28ce-467a-92be-0cf503f7e030
- **Location**: eastus
- **azd environment (planned)**: `botdesk-dev` → resource group `rg-botdesk-dev`

### Policy Constraints
Subscription policy assignments found at validation time: 3 Microsoft Defender for Cloud assignments (ASC DataProtection, Defender for SQL on Machines, ASC OpenSourceRelationalDatabasesProtection), all enforcement mode `Default`. None restrict resource types, SKUs, regions, tags, or naming. No required tags detected.

**Found during deployment (not visible in the subscription-scope assignment list):** the initiative `MCAPSGovDeployPolicies`, assigned at the **tenant root management group** (`9a35777a-28ce-467a-92be-0cf503f7e030`), contains `Modify` policies that force `publicNetworkAccess` to `Disabled` on Key Vault (`KeyVault_PublicNetwork_Modify`), Storage (`StorageAccount_PublicNetwork_Modify`) and Cosmos DB, plus disable local auth on Storage, Cosmos DB, Event Hubs, Service Bus and Cognitive Services. They surface as `Microsoft.Authorization/policies/modify/action` events in the Activity Log and rewrite the property on every write, so a template that asks for public access cannot get it. This is a governance control and was not overridden: the design moved to private networking (section 5).

### Feasibility already verified (read-only)
- Region check: **eastus** supports ACA Sandboxes (`sandboxGroups`), ACA dynamic sessions (custom containers), Playwright Workspaces, and the existing `gpt-6-luna` deployment. (eastus2 lacks Playwright Workspaces.)
- Live smoke test: `gpt-6-luna` on `cog-jsiqy33thzkaa` accepts the GA `computer` tool through `POST /openai/v1/responses` with an Entra token and returns batched `computer_call.actions`.

---

## 3. Components Detected

Greenfield — components are planned, not detected.

| Component | Type | Technology | Path |
|-----------|------|------------|------|
| hub | API + realtime (WebSocket/SSE) + bot orchestrator + scheduler; serves the PWA | Node.js 24 / TypeScript, Fastify | src/hub |
| web | SPA / PWA (chat, roster, computer viewer + take-over, approvals, secure forms, vault, routines, connectors) | React + Vite | src/web |
| agent | Library: computer-use loop (Foundry Responses `computer` tool), tools, Auto Review, memory, skills | TypeScript | src/agent |
| shared | Library: domain types, zod schemas, event protocol | TypeScript + zod | src/shared |
| computer-core | Library: `Computer` interface, backends/adapters, secure fill, network policy | TypeScript + Playwright | src/computer-core |
| computer-server | Sandbox image: Linux desktop + HTTP server (screenshot/actions/shell/files/state) | Ubuntu 24.04, Xvfb, openbox, Chromium, xdotool, Node | src/computer-server |
| demo-site | Test fixture: login + TOTP + consequential-action pages | Node.js | tests/demo-site |
| infra | Infrastructure as code | Bicep (azd) | infra/ |

### Dependencies

| Component | Depends On | Type |
|-----------|-----------|------|
| web | hub | HTTPS + WebSocket |
| hub | Cosmos DB (NoSQL, serverless) | State (Entra data-plane RBAC) |
| hub | Key Vault | Key wrap/unwrap (envelope encryption), app secrets |
| hub | Blob Storage | Artifacts, recordings, computer state snapshots |
| hub | Foundry `cog-jsiqy33thzkaa` (`gpt-6-luna`) | Responses API |
| hub | ACA Sandboxes / ACA session pool | Compute plane (data plane APIs) |
| hub | Playwright Workspaces | Remote MCP (hosted browser) |
| hub | Windows 365 for Agents (optional, tenant-enabled) | Session API + MCP |
| computer-server | (none — no credentials or Azure identity inside the sandbox) | — |

---

## 4. Recipe Selection

**Selected:** AZD (Bicep)

**Rationale:**
- User explicitly requested an azd/Bicep deliverable.
- Multi-component app (hub container app + sandbox group + session pool + data/identity resources).
- No local Docker on the dev machine → hub image builds with `docker.remoteBuild: true` (ACR Tasks); the computer image is built with `az acr build` from a hook.
- azd does not model sandbox groups / session pools → they are Bicep resources; the computer image tag is wired in by hooks.
- The azure-app-onboard skill forbids azd, so azure-prepare → azure-validate → azure-deploy is used.

---

## 5. Architecture

**Stack:** Containers (Azure Container Apps) + isolated compute (ACA Sandboxes / dynamic sessions)

### Service Mapping

| Component | Azure Service | SKU |
|-----------|---------------|-----|
| hub (API + UI + orchestrator + scheduler) | Azure Container Apps (Consumption), in a virtual network | 0.5 vCPU / 1 GiB, min 1 / max 1 replica (POC; in-proc scheduler). Workload-profiles environment joined to a delegated subnet, external ingress behind Entra sign-in |
| Per-user computer — **primary (stateful)** | ACA Sandboxes (`Microsoft.App/sandboxGroups`, GA) | Tier L (2 vCPU / 4 GiB / 40 GiB) per user, auto-suspend (memory) when idle |
| Per-user computer — **as selected (ephemeral)** | ACA dynamic sessions (custom-container session pool) | **Opt-in (`ENABLE_SESSION_POOL`, off by default).** The service requires `readySessionInstances` of at least 1 and bills dedicated 16-vCPU compute while any session is ready, so it costs hundreds of USD a month even idle. 2 vCPU / 4 GiB, cooldown 30 min when enabled |
| Hosted browser (semantic) | Playwright Workspaces remote MCP (+ secret store, preview) | Pay-as-you-go; optional (`enablePlaywrightWorkspace`) |
| Windows desktop / hosted browser | Windows 365 for Agents Cloud PC pool (Copilot Studio hosted browser/Cloud PC pool) | Tenant-level, admin-enabled; NOT provisioned by azd (adapter + setup guide only) |
| Container images | Azure Container Registry | Basic (public endpoint; Basic has no private link) |
| State | Azure Cosmos DB for NoSQL | Serverless, Entra-only auth (`disableLocalAuth`), **public access disabled, private endpoint** (account in `COSMOS_LOCATION`, East US 2: East US is not allowed for this subscription) |
| Keys / secrets | Azure Key Vault | Standard, RBAC, soft-delete + purge protection, **public access disabled, private endpoint** |
| Artifacts / snapshots / `/workspace` volume | Storage account (Blob) | Standard_LRS, TLS1.2, no public blob access, **public access disabled, private endpoint** |
| Network (added) | Virtual network, 3 private endpoints, 3 private DNS zones | `ENABLE_PRIVATE_NETWORKING` (default true); about 24 USD a month |
| Model | Foundry `cog-jsiqy33thzkaa` (existing) | GlobalStandard `gpt-6-luna` (no new quota) |

### Supporting Services

| Service | Purpose |
|---------|---------|
| Log Analytics | Centralized logging (hub, sandboxes, sessions) |
| Application Insights | OpenTelemetry traces/metrics, run/audit correlation |
| Key Vault | Envelope-encryption key (Vault items, connector tokens), Entra client secret |
| Managed Identity | User-assigned identities: `id-hub` (ACR pull, Cosmos, KV, Storage, Foundry, Sandbox Data Owner, Session Executor) and `id-sandboxes` (sandbox group volume/Blob access) |
| Entra app registration | Container Apps authentication (created by `postprovision` hook; secret in Key Vault) |

### Computer back-ends (one `Computer` interface, one HTTP protocol, many hosting strategies)

| Backend | Where | Perception / control | Persistence | Live view + take-over |
|---------|-------|----------------------|-------------|-----------------------|
| `local-chromium` | Dev PC (Playwright persistent Chromium) | Pixel + semantic | Profile dir | CDP screencast; input forwarded |
| `local-linux-desktop` | Dedicated WSL2 distro (Xvfb + openbox + Chromium + xdotool + noVNC) | Pixel + semantic + shell + desktop apps | Distro disk | Frames over HTTP; noVNC optional |
| `aca-sandbox` (**recommended**) | ACA Sandbox microVM (same image) | Pixel + semantic + shell + apps | Suspend/resume + snapshots + Blob volume | Frames via Entra-protected exposed port |
| `aca-session` (selected) | ACA dynamic session (same image) | Pixel + semantic + shell + apps | Ephemeral; Hub exports/imports state to Blob | Frames via pool endpoint |
| `foundry-browser` | Playwright Workspaces remote MCP | Semantic only (a11y refs) | Ephemeral | `liveViewUrl` embed |
| `w365-agents` | Windows 365 for Agents Cloud PC | Pixel + UIA/DOM + allow-listed shell + Windows apps | Reset on release | ScreenShare viewer embed |

> **Change vs. your selection:** you chose "ACA dynamic sessions". Microsoft Learn recommends **ACA Sandboxes** for new projects that need persistent state (suspend/resume, snapshots, volumes, egress policy). Plan = implement **both** over the shared computer image; Sandboxes are the default Azure backend, sessions remain available as selected.

### Security & isolation model
- No secrets, tokens, or Azure identity inside any computer. Vault/Secure-Form values are injected by the Hub-side adapter and never returned to the model.
- Domain-bound fill (eTLD+1 match) and password-field type verification before any `vault_fill`.
- Only the user's own messages are instructions; web/email/tool content is tagged untrusted. Auto Review (rules + model) gates consequential actions; model `pending_safety_checks` always surface as approval cards.
- Hub→sandbox calls use Entra-authenticated ports restricted to the `id-hub` principal; sandbox egress policy blocks private ranges/IMDS by default.
- Cosmos/Storage/Key Vault use Entra RBAC only (no keys) and, in the deployed design, are reachable only through private endpoints from the environment's virtual network (public access disabled; the template asks for the same state the tenant policy enforces). ACR, the shared Foundry account and outbound traffic stay public.

---

## 6. Provisioning Limit Checklist

**Purpose:** Validate that the selected subscription and region have sufficient quota/capacity for all resources to be deployed.

### Phase 1: Resource inventory + Phase 2: quota validation (eastus)

| Resource Type | Number to Deploy | Total After Deployment | Limit/Quota | Notes |
|---------------|------------------|------------------------|-------------|-------|
| Microsoft.App/managedEnvironments | 1 | 2 | 50 | Fetched from: azure-quotas (ManagedEnvironmentCount, usage 1) |
| Microsoft.App/containerApps | 1 | 2 | Environment consumption-core quota (new env; 0.5 vCPU planned) | Resource Graph (1 existing in eastus) + ACA quotas doc; per-env cores checked post-create via `az containerapp env list-usages` |
| Microsoft.App/sessionPools | 1 | 1 | 50 | Fetched from: azure-quotas (SessionPools, usage 0) |
| Microsoft.App/sandboxGroups | 1 | 1 | SandboxCores 300 (≈150 concurrent tier-L sandboxes) | Fetched from: azure-quotas (SandboxCores, usage 0); `sandboxGroups` available in East US (provider locations) |
| Microsoft.ContainerRegistry/registries | 1 | 2 | No per-subscription registry cap in ACR limits table (Basic: 10 GiB, 10 webhooks) | Resource Graph (1 existing) + Azure service limits doc |
| Microsoft.DocumentDB/databaseAccounts | 1 | 1 | 250 per subscription (default) | quota CLI unsupported; Resource Graph (0 existing) + Cosmos DB limits doc |
| Microsoft.KeyVault/vaults | 1 | 1 | No vault-count cap (transaction limits only) | Resource Graph (0 existing in eastus) + Azure service limits doc |
| Microsoft.Storage/storageAccounts | 1 | 2 | 250 | Fetched from: azure-quotas (StorageAccounts, usage 1) |
| Microsoft.OperationalInsights/workspaces | 1 | 2 | No per-subscription cap documented | Resource Graph (1 existing) |
| Microsoft.Insights/components | 1 | 2 | No per-subscription cap documented | Resource Graph (1 existing) |
| Microsoft.ManagedIdentity/userAssignedIdentities | 2 | 4 | Counts toward Entra directory object quota | Resource Graph (2 existing) + Managed Identity limits doc |
| Microsoft.LoadTestService/playwrightWorkspaces | 1 (optional) | 1 | Per workspace: 100 secret stores, 50 secrets/store | Provider **NotRegistered** → must register `Microsoft.LoadTestService` (will ask at deploy time); Resource Graph (0 existing) |
| Microsoft.CognitiveServices (accounts/deployments) | 0 (reuse) | unchanged | `gpt-6-luna` GlobalStandard capacity 100 (existing) | No new quota; RBAC role assignment only |
| Microsoft.Authorization/roleAssignments | ~14 | ~75 | 4,000 per subscription | Counted via CLI (61 existing) + Azure RBAC limits |

**Status:** ✅ All resources within limits (no resource above 80% of its quota). One prerequisite: register the `Microsoft.LoadTestService` provider before enabling Playwright Workspaces.

**Notes:** Cost-bearing actions (provider registration, `azd provision`, deploy) happen only after separate explicit approval.

### Estimated cost (approximate, to be confirmed with the pricing tool before deploy)
- Idle baseline ≈ **$45–55 / month** with private networking (≈ $20–30 without): Container App 0.5 vCPU/1 GiB always-on, ACR Basic, Cosmos serverless, Storage, Key Vault, Log Analytics/App Insights ingestion, plus ≈ $24 for the three private endpoints and three private DNS zones. The original $20–30 estimate did not include private networking.
- **The ACA session pool is not part of the baseline**: it requires at least one ready instance and bills dedicated 16-vCPU compute while idle (hundreds of USD a month), so it is opt-in.
- Usage-based: model tokens (`gpt-6-luna`), sandbox runtime (stopped sandboxes incur no compute), Playwright browser-minutes, Windows 365 for Agents (~$0.40/h US pay-as-you-go per Learn).

---

## 7. Execution Checklist

### Phase 1: Planning
- [x] Analyze workspace (NEW; empty `C:\Scout\botdesk`)
- [x] Gather requirements
- [x] Confirm subscription and location with user
- [x] Prepare resource inventory
- [x] Fetch quotas and validate capacity
- [x] Scan codebase (greenfield — N/A)
- [x] Select recipe (AZD + Bicep)
- [x] Plan architecture
- [x] **User approved this plan** (2026-12-05; ACA Sandboxes added as primary Azure backend; milestone check-ins)

### Phase 2: Execution
- [x] Research components (Foundry computer tool, Browser automation / Playwright Workspaces, ACA Sandboxes and sessions, Windows 365 for Agents, Copilot Studio computer use verified on Microsoft Learn; see `docs/BACKENDS-MICROSOFT.md`, `docs/COMPUTER-SERVER.md`)
- [x] W0 Scaffold monorepo (npm workspaces, TS 6, ESLint 10, Vitest 5, Playwright 1.65.1 pinned)
- [x] W1 `shared` contracts (domain types, `Computer` interface, REST `ApiEndpoints`, events) + `docs/ARCHITECTURE.md`, `docs/BUILD-RULES.md`
- [x] W2 `computer-core`: `Computer` interface, `LocalChromiumComputer`, action executor, frame streaming, semantic snapshot, secure fill, domain binding, network policy
- [x] W3 `computer-server` + Dockerfile + WSL desktop setup script (validated live in a dedicated WSL2 distro)
- [x] W4 Remote backends: `aca-sandbox`, `aca-session`, `foundry-browser` (MCP), `w365-agents` (Session API + MCP) + in-process fakes; all registered in the hub
- [x] W5 `agent`: CUA loop, planner, tool registry, Auto Review, memory, skills, provenance, scripted offline model
- [x] W6 `hub`: API, auth, DocStore (SQLite/Cosmos), Vault + Secure Forms + TOTP, take-over/live-view, routines/scheduler, teach-by-demo, MCP connectors, mail providers, multi-bot/groups, push, telemetry
- [x] W7 `web` PWA
- [x] W8 `infra`: Bicep modules, `azure.yaml`, hooks (image build, Entra app, sandbox/session wiring), Dockerfiles
- [x] W9 Docs: README, PARITY, ARCHITECTURE, SECURITY, RUNBOOK, ROADMAP, INFRA, COMPUTER-SERVER, BACKENDS-MICROSOFT
- [x] W10 Verification: lint, typecheck, 2010 unit/integration tests, 7 Playwright E2E tests, live `gpt-6-luna` scenarios on local Chromium (17/17) and on the WSL2 Linux desktop (7/7), Bicep build/lint/validate/what-if, `azd provision --preview`
- [x] Harden security (`docs/SECURITY.md`)
- [x] Functional verification (live scenarios above)
- [x] **Update plan status to "Ready for Validation"**

### Phase 3: Validation
- [x] **PREREQUISITE:** Plan status MUST be "Ready for Validation"
- [x] Invoke azure-validate skill
- [x] All validation checks pass
  - [x] 1. AZD Installation
  - [x] 2. Schema Validation
  - [x] 3. Environment Setup
  - [x] 4. Authentication Check
  - [x] 5. Subscription/Location Check
  - [x] 6. Aspire Pre-Provisioning Checks (n/a: not an Aspire project)
  - [x] 7. Provision Preview
  - [x] 8. Build Verification
  - [x] 9. Docker Build Context Validation
  - [x] 10. Package Validation
  - [x] 11. Azure Policy Validation
  - [x] 12. Aspire Post-Provisioning Checks (n/a: not an Aspire project)
- [x] Update plan status to "Validated"
- [x] Record validation proof below

### Phase 4: Deployment
- [x] Explicit user approval to create billable resources (2026-12-06: deploy with the Playwright workspace; then approvals for recreating the failed Cosmos account in East US 2, leaving the session pool off, and adding private networking including deleting and recreating the empty Container Apps environment)
- [x] Invoke azure-deploy skill
- [x] Deployment successful; report endpoint URLs (section 11)
- [x] Update plan status to "Deployed"

---

## 7. Validation Proof

> **⛔ REQUIRED**: The azure-validate skill MUST populate this section before setting status to `Validated`.

### Role Assignment Verification (static review of `infra/modules/rbac.bicep`, `cosmos.bicep`, `foundry-rbac.bicep`)

- **Status:** Verified
- **Identities checked:** `id-hub` (hub container app), `id-sandboxes` (sandbox group and session pool), the Playwright workspace identity (optional), the deployer.
- **Roles confirmed against what the code does:**
  - `id-hub`: AcrPull (registry); Key Vault Crypto User on the single key `vault-kek` (wrap and unwrap only); Key Vault Secrets User (Container Apps secret references); Storage Blob Data Contributor at account scope (`botdesk-artifacts`, `session-state`, and container creation); Container Apps SandboxGroup Data Owner (sandboxes); Azure ContainerApps Session Executor (session pool); Cognitive Services OpenAI User on the existing Foundry account; Playwright Workspace Contributor (when deployed); Cosmos DB Built-in Data Contributor on the database `botdesk`.
  - `id-sandboxes`: AcrPull (image pulls for sandboxes and the pool); Storage Blob Data Contributor on the container `computer-state` only (the optional sandbox volume).
  - Playwright workspace identity: Key Vault Secrets User (secret store).
  - Deployer: Key Vault Secrets Officer (the postprovision hook stores secrets).
- **Issues found and fixed:** (1) the hub's attachment container is `botdesk-artifacts` but the template provisioned `artifacts`: the template now provisions `botdesk-artifacts`; (2) the hub's new sealed session state shared the container `computer-state`, which the sandbox mounts as its `/workspace` volume: it now has its own container `session-state`. The hub never holds a control-plane role on the resource group.
- **Not verified live** (azure-deploy step 8 does that after a deployment): that every assignment propagated, and the sandbox port's Entra admission of `HUB_OBJECT_ID`.

### Validation checks

| Check | Command Run | Result | Timestamp |
|-------|-------------|--------|-----------|
| 1. AZD installation | `azd version` | azd 1.30.0 (required: >= 1.30.0) | 2026-12-06 06:02 UTC |
| 2. Schema validation | Azure MCP `azd validate_azure_yaml` on `azure.yaml` | "azure.yaml is valid against the stable schema." | 2026-12-06 06:03 UTC |
| 3. Environment setup | `azd env list`, `azd env get-values` | `botdesk-dev` is the default environment with `AZURE_ENV_NAME`, `AZURE_SUBSCRIPTION_ID` (ad72197d-…), `AZURE_LOCATION=eastus`: the values the user approved in this plan | 2026-12-06 06:03 UTC |
| 4. Authentication | `azd auth login --check-status`, `az account show` | Logged in as admin@diax88967305.onmicrosoft.com; subscription ME-DIAx88967305-rurimmer-1 | 2026-12-06 06:02 UTC |
| 5. Subscription / location | `az group exists -n rg-botdesk-dev` | `false`: no resource group conflict | 2026-12-06 06:04 UTC |
| 6. Aspire pre-provisioning | n/a | Not an Aspire project: skipped | – |
| 7. Provision preview | `azd provision --preview --no-prompt` (twice: before and after the last infra edits) | SUCCESS in 27 s; nothing was created | 2026-12-06 06:21 UTC |
| 7b. Bicep | `az bicep lint --file infra/main.bicep`, `az bicep build --file infra/main.bicep` | Both clean (only a "new Bicep release available" notice) | 2026-12-06 06:21 UTC |
| 8. Build verification | `npm run lint`, `npm run typecheck`, `npm run build`, `npx vitest run`, `npm run e2e` | All exit 0: 115 test files / 2010 tests passed; 7 Playwright E2E passed | 2026-12-06 06:27 UTC |
| 9. Docker build context | Read both Dockerfiles, `.dockerignore`, `package-lock.json` | Both images build from the repository root, where `package-lock.json` exists and `npm ci` runs; `.dockerignore` keeps every workspace manifest. The lockfile points at `registry.npmjs.org` (it pointed at an authenticated internal feed) and `npm ci` succeeded from a clean copy | 2026-12-06 06:10 UTC |
| 10. Package validation | `azd package --no-prompt` | SUCCESS (the image is built remotely in ACR Tasks at deploy time: `docker.remoteBuild: true`) | 2026-12-06 06:12 UTC |
| 11. Azure Policy | `az policy assignment list --subscription ad72197d-…` (the Azure MCP policy tool failed with a tenant mismatch in its own credential) | 3 Microsoft Defender for Cloud initiatives (ASC DataProtection, Defender for SQL Servers on Machines provisioning, ASC OpenSourceRelationalDatabasesProtection), enforcement Default; none restricts resource types, SKUs, regions, tags or networking | 2026-12-06 06:13 UTC |
| 12. Aspire post-provisioning | n/a | Not an Aspire project: skipped | – |
| Role verification | Static review of `rbac.bicep`, `cosmos.bicep`, `foundry-rbac.bicep` against the hub's data-plane calls | Verified; two container-name issues found and fixed (see above) | 2026-12-06 06:20 UTC |

**Validated by:** GitHub Copilot, following the azure-validate workflow (`.azure/validate-status.json`)
**Validation timestamp:** 2026-12-06 06:28 UTC

> At validation time nothing was provisioned or deployed. Of what validation could not prove, the real `docker build`s, the postprovision hook against live Entra and Key Vault, role propagation and the live Responses call are now proven (section 11); the sandbox and session APIs and everything behind sign-in are still listed in `docs/INFRA.md` section 12. Validation also did not catch two runtime-only failures that the first provision hit (the session pool's ready-instance minimum and the Cosmos DB region restriction) or the tenant policy that disables public network access (section 8, deviations 13 to 15).

---

## 8. Files to Generate

| File | Purpose | Status |
|------|---------|--------|
| `.azure/deployment-plan.md` | This plan | ✅ |
| `azure.yaml` | AZD configuration (hub service, remote build, hooks) | ✅ |
| `infra/main.bicep` + `infra/modules/*.bicep` + `infra/main.parameters.json` | Infrastructure | ✅ |
| `scripts/{pre,post}provision.{ps1,sh}` | Hooks: read-only checks; Entra app (Microsoft Graph REST), Key Vault secrets (ARM), computer image build, sandbox/session wiring | ✅ (PowerShell run live; bash parsed, dry-run and its REST helpers tested against a mock server) |
| `infra/modules/network.bicep`, `private-endpoint.bicep` | Virtual network, private DNS zones, private endpoints (added during deployment) | ✅ (deployed) |
| `src/hub/Dockerfile` | Hub image (hub + built web) | ✅ (built in ACR Tasks and deployed) |
| `src/computer-server/Dockerfile` | Linux desktop image for sandboxes / sessions / WSL | ✅ (built in ACR Tasks: `computer:5e7591af9c1a`; not yet started as a sandbox) |
| `package.json`, `tsconfig*.json`, `eslint.config.js`, `vitest.config.ts` | Monorepo tooling | ✅ |
| `src/*`, `tests/*` | Application code and tests (W1–W7) | ✅ |
| `docs/*.md`, `README.md` | PARITY, ARCHITECTURE, SECURITY, RUNBOOK, ROADMAP, INFRA, COMPUTER-SERVER, BACKENDS-MICROSOFT | ✅ |

### Deviations from the approved plan

1. Managed identity names carry the unique token suffix (`id-hub-<token>`, `id-sandboxes-<token>`).
2. Extra role assignments: hub Key Vault Secrets User, hub Playwright Workspace Contributor, deployer Key Vault Secrets Officer, and `id-sandboxes` AcrPull plus Blob Data Contributor on `computer-state`.
3. A **preprovision** hook was added (read-only prerequisite checks).
4. The Cosmos `events` container is provisioned but unused by the hub (it only uses `docs`).
5. `Microsoft.App/sandboxGroups@2026-07-01` needs `properties: {}`; Bicep CLI 0.47 has no types for it, so two lint directives are in `modules/sandbox-group.bicep`. The Playwright workspace uses a preview API version; the container app, environment and session pool use API 2026-01-01.
6. Key Vault purge protection is on: a deleted vault name is reserved for 7 days.
7. `HUB_OBJECT_ID` (the hub identity's principal ID) was added to the hub's environment: the sandbox port admits only that caller.
8. The hub image installs the page extractor (`jsdom`, `@mozilla/readability`, `turndown`) next to the bundle, in addition to the Playwright packages.
9. `package-lock.json` was rewritten from an authenticated internal feed to `registry.npmjs.org` so the remote build can install (docs/INFRA.md section 12, item 10).
10. The hub listens on loopback by default under `AUTH_MODE=dev` (and warns otherwise); the image sets `HOST=0.0.0.0` and `AUTH_MODE=entra` explicitly.
11. A per-computer token (derived from a hub secret) is required by sandboxes next to the Entra-protected port.
12. Storage containers are `botdesk-artifacts` (the hub's attachments), `computer-state` (the sandbox volume, not yet mounted by the hub) and `session-state` (sealed state of ephemeral computers).
13. **Private networking** (`ENABLE_PRIVATE_NETWORKING`, default true) was added after the first provision because the tenant-root initiative `MCAPSGovDeployPolicies` forces public network access off on Key Vault, Storage and Cosmos DB (see Policy Constraints). New: `modules/network.bicep` (virtual network, delegated environment subnet `/26`, private-endpoint subnet `/27`, three private DNS zones), `modules/private-endpoint.bicep`, a VNet-integrated Container Apps environment (recreated: the network cannot be added to an existing environment), and `publicNetworkAccess` parameters on the three data modules. Cost: about +$24 a month.
14. **The session pool is opt-in** (`ENABLE_SESSION_POOL`, default false): the service rejects `readySessionInstances` 0 (`SessionPoolInvalidReadySessionInstances`) and a custom-container pool bills dedicated compute while idle. This replaces the plan's "`readySessionInstances` 0, cooldown 30 min".
15. **`COSMOS_LOCATION`** (new parameter): Cosmos DB failed with `ServiceUnavailable` in East US (`isSubscriptionRegionAccessAllowedForRegular=False`), so the account is in East US 2 (the failed empty account was deleted with approval) and reached through a cross-region private endpoint.
16. **The hooks call Microsoft Graph and ARM over REST** instead of `az ad` and the Key Vault data plane: the Azure CLI's Graph token was challenged by Continuous Access Evaluation (`TokenCreatedWithOutdatedPolicies`) and the data plane is unreachable from outside the network. The bash twin now needs `curl` and Node.js 22+ for the Entra step. Both hooks also force UTF-8 for the Azure CLI (a `UnicodeEncodeError` crashed `az acr build` log streaming on Windows).
17. **`.dockerignore` lists `node_modules` explicitly**: `az acr build` does not treat `**/node_modules` as matching the root, uploaded about 90 MB of dependencies instead of 8 MB, and stalled.
18. The Key Vault Secrets Officer assignment for the deployer is no longer needed by the hooks (they use ARM) but was kept.

---

## 9. Risks, preview flags, and open items

| # | Item | Mitigation |
|---|------|------------|
| 1 | ACA Sandboxes exposed ports: WebSocket support unconfirmed | Live view uses HTTP polling/SSE through the Hub; WebSocket only Hub↔browser |
| 2 | Sandbox Blob volume vs. storage account `allowSharedKeyAccess: false` | Verify volume auth model during research; fall back to Hub-orchestrated state sync. **Update:** Storage public access is now disabled (tenant policy), so a platform-made Blob mount is expected not to work at all; the hub does not mount the volume and state stays on the sandbox disk |
| 3 | Preview/limited features: Playwright secret store (preview), Web Bot Auth (preview), Copilot Studio hosted browser / Cloud PC pool (preview), `aca` CLI (1.0.0-preview.1) | Labeled preview in docs; not on the critical path |
| 4 | W365 for Agents requires tenant enablement and a registered trusted partner caller | Adapter + mock server + setup guide; **not validated live** in this tenant |
| 5 | Playwright Workspaces remote MCP is semantic-only (no pixel/coordinate actions) | Backend exposes `semantic` capability only; planner uses `browser_*` tools there |
| 6 | Bot email inbound: ACS Email is send-oriented; inbound needs a mailbox | Local SMTP sink for dev; Microsoft Graph mailbox provider for Azure (needs tenant admin policy); documented |
| 7 | Entra app registration from a hook needs directory permissions | Hook is idempotent and skippable (`AUTH_MODE=dev` for local). **Verified live** (deployer is a Global Administrator): app, service principal, owner and secret created through Graph REST |
| 8 | Automating third-party logins can violate site terms; CAPTCHAs/anti-bot | Human take-over path; docs call out acceptable-use and threat model |
| 9 | Azure OpenAI `computer-use-preview` is legacy | Use GA `computer` tool (`gpt-6-luna`); adapter keeps provider pluggable |
| 10 | Tenant governance can rewrite resource properties after the template is written (MCAPS `Modify` policies on public network access) | Look for `Microsoft.Authorization/policies/modify/action` in the Activity Log; design for private networking instead of overriding the policy; `ENABLE_PRIVATE_NETWORKING` |
| 11 | A Container Apps environment's virtual network cannot be added or removed in place, and deleting an environment is slow (about 22 minutes here) | Decide `ENABLE_PRIVATE_NETWORKING` before the first provision; delete the app first, then the environment, and wait before re-creating |
| 12 | Cosmos DB regional availability differs per subscription | `COSMOS_LOCATION`; check `az cosmosdb locations list` before provisioning |
| 13 | `readySessionInstances` minimum 1 makes the session pool a standing cost | Opt-in (`ENABLE_SESSION_POOL`); the sandbox backend is primary |

---

## 10. Next Steps

> Current: Phase 4 complete; status **Deployed** (`botdesk-dev`). Remaining validation needs a human sign-in or a billable backend run.

1. **Sign in once** at the hub URL (section 11) with a tenant account: that exercises the hub's own Cosmos DB, Key Vault and Blob code paths, the PWA and its manifest (see `docs/INFRA.md` section 12, "Not verified yet").
2. Ask the user before the next billable step: starting a sandbox (`COMPUTER_BACKEND=aca-sandbox`: identity lifecycle `None`, the Entra-protected port, the per-computer token, suspend and resume, snapshot), the Playwright workspace, and anything with the session pool.
3. Work through `docs/ROADMAP.md` ("Next, in this order") to validate the Azure backends live, then `node scripts/live-e2e.mjs` against the deployed hub (`HUB_URL=...`).
4. Optional hardening (`docs/INFRA.md` section 11): restrict sign-in to a group, a narrower Key Vault role, a private path to ACR and the Foundry account, controlled egress.
5. ~~Add the optional telemetry packages to the hub image~~ Done: the image installs `@azure/monitor-opentelemetry` and `@opentelemetry/api` and starts Node with the Azure Monitor ESM loader. Requests, dependencies and metrics from the deployed hub (role `botdesk-hub`) were verified in Application Insights (`docs/INFRA.md` section 12).

---

## 11. Deployment Proof

**Deployed:** 2026-12-06, azd environment `botdesk-dev`, subscription `ad72197d-5fd1-4d98-b110-1b7fc6a87997`, resource group `rg-botdesk-dev`, region `eastus` (Cosmos DB in `eastus2`).

**Endpoints**

| What | URL |
|---|---|
| Hub (Entra sign-in required) | https://ca-hub-j2ixipbsk2gmg.gentledesert-8a4b5541.eastus.azurecontainerapps.io |
| Health (no sign-in) | https://ca-hub-j2ixipbsk2gmg.gentledesert-8a4b5541.eastus.azurecontainerapps.io/api/health |
| Container registry | crbotdeskdevj2ixipbsk2gmg.azurecr.io (`botdesk/hub-botdesk-dev`, `computer:5e7591af9c1a`) |
| Entra app registration | `BotDesk (botdesk-dev)`, client ID `94aefeb1-004d-465e-b2d3-3aac124798e6` |

**Resources:** virtual network `vnet-j2ixipbsk2gmg`, private endpoints `pe-kv-…`, `pe-stj2ixipbsk2gmg`, `pe-cosmos-…` and three private DNS zones; Container Apps environment `cae-j2ixipbsk2gmg` (VNet-integrated), hub app `ca-hub-j2ixipbsk2gmg`; Cosmos DB `cosmos-j2ixipbsk2gmg`; Key Vault `kv-j2ixipbsk2gmg`; Storage `stj2ixipbsk2gmg`; ACR `crbotdeskdevj2ixipbsk2gmg`; sandbox group `sbg-j2ixipbsk2gmg`; Playwright workspace `pw-j2ixipbsk2gmg`; identities `id-hub-…` and `id-sandboxes-…`; Log Analytics `log-…` and Application Insights `appi-…`. No session pool.

**Timeline and what went wrong on the way** (all recorded in section 8 and `docs/INFRA.md` section 8, "Troubleshooting")

| # | Event | Outcome |
|---|---|---|
| 1 | First `azd provision` | Failed at runtime on two things validation could not see: the session pool (`SessionPoolInvalidReadySessionInstances`) and Cosmos DB in East US (`ServiceUnavailable`, subscription region restriction). Decisions with the user: Cosmos in East US 2 (delete the failed empty account), session pool off |
| 2 | Second `azd provision` | Bicep succeeded; the hook failed at Entra app creation (Azure CLI Graph token challenged by Continuous Access Evaluation). Found that Key Vault, Storage and Cosmos DB had public access disabled by tenant policy |
| 3 | Decision with the user | Private networking; delete and recreate the empty Container Apps environment and hub placeholder (deletion took about 22 minutes) |
| 4 | Hook rewritten | Microsoft Graph and ARM over REST with azd's token; Key Vault secrets through ARM; bash twin ported and tested |
| 5 | Third `azd provision` | Bicep succeeded in about 11 minutes (Cosmos private endpoint 8 min 25 s). The hook then stalled in `az acr build` uploading a 90 MB context: the CLI ignored `**/node_modules` at the root (fixed in `.dockerignore`) |
| 6 | Hook re-run | Computer image built in ACR Tasks in 3 min 45 s; the Azure CLI crashed streaming the log on Windows (`UnicodeEncodeError`; the build succeeded; both hooks now force UTF-8). Hook re-run completed |
| 7 | `azd deploy` | 1 min 57 s; revision healthy |
| 8 | Final `azd provision` (idempotence check) | 2 min 10 s; no network changes; probes applied; new revision healthy |

**Verification** (details and caveats in `docs/INFRA.md` section 12)

- `/api/health` returns 200 with `backend: aca-sandbox` and the model configured; unauthenticated browsers are sent to Microsoft sign-in (a redirect page, then `/.auth/login/aad` answers 302); API-style requests get 401 from the platform; `/hooks/*` reaches the hub.
- From inside the environment as the hub identity (one-off job, deleted afterwards): the three data stores resolve to private addresses; Cosmos DB create/read/delete, blob put/get/delete, Key Vault wrap/unwrap and a real Foundry `gpt-6-luna` call all succeeded; outbound internet works.

### Live Role Verification
- Command: `az role assignment list --all --assignee <principalId>` for each identity, plus `az cosmosdb sql role assignment list` for the data-plane role (the Azure MCP `role` tool was not used: its credential is in a different tenant)
- Results:
  - `id-hub` → AcrPull on the registry ✅; Cognitive Services OpenAI User on `cog-jsiqy33thzkaa` (other resource group) ✅; Container Apps SandboxGroup Data Owner on the sandbox group ✅; Key Vault Crypto User on the key `vault-kek` only ✅; Key Vault Secrets User on the vault ✅; Playwright Workspace Contributor on the workspace ✅; Storage Blob Data Contributor on the storage account ✅; Cosmos DB Built-in Data Contributor on the database `botdesk` ✅ (SQL role `00000000-0000-0000-0000-000000000002`)
  - `id-sandboxes` → AcrPull on the registry ✅; Storage Blob Data Contributor on the container `computer-state` only ✅
  - Playwright workspace identity → Key Vault Secrets User on the vault ✅
  - Deployer → Key Vault Secrets Officer on the vault ✅ (no longer needed by the hooks)
  - Session Executor on the pool: not applicable (no pool)
  - No Contributor or Owner for any application identity; no stale principals found
- Status: **Pass**

**Cost to date:** the deployment is small; the idle estimate is about $45–55 a month (section 6). Resources created and deleted along the way: the failed Cosmos account, the first Container Apps environment and its placeholder app, and a one-off probe job.

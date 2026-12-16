# BotDesk on Azure: infrastructure guide

Everything under `infra/`, `azure.yaml`, `scripts/` and `src/hub/Dockerfile` deploys BotDesk to one Azure subscription with
the Azure Developer CLI (azd) and plain Bicep. It is a proof-of-concept, cost-optimized layout with **private networking by
default**: the hub's environment joins a virtual network, Cosmos DB, Blob Storage and Key Vault are reachable only through
private endpoints (public network access disabled), data planes accept Microsoft Entra identities only, there are no keys or
passwords in templates, and everything that needs a tenant admin is documented instead of automated. Only the hub's HTTPS
ingress (behind Entra sign-in), the registry and the reused Foundry account stay on public endpoints. Set
`ENABLE_PRIVATE_NETWORKING=false` for a public-endpoint layout where the subscription allows it (section 6).

| | |
|---|---|
| Subscription | `ME-DIAx88967305-rurimmer-1` (`ad72197d-5fd1-4d98-b110-1b7fc6a87997`) |
| Region | `eastus` (validated for ACA Sandboxes, session pools, Playwright Workspaces and the `gpt-6-luna` deployment) |
| azd environment | `botdesk-dev` (resource group `rg-botdesk-dev`) |
| Template | `infra/main.bicep` at **subscription scope**, modules in `infra/modules/` |
| Model | **Reused** Foundry account `cog-jsiqy33thzkaa` (`rg-bropilot-harness`, deployment `gpt-6-luna`); the template only adds RBAC to it |
| Images | Built remotely with ACR Tasks; no local Docker needed |

## 1. Architecture

```mermaid
flowchart LR
    user(["User<br/>PWA in a browser"])
    operator(["Operator<br/>azd up and hooks"])

    subgraph rg["rg-botdesk-dev (eastus)"]
        subgraph vnet["Virtual network (private networking mode)"]
            subgraph cae["Container Apps environment (Consumption)"]
                hub["Hub container app<br/>0.5 vCPU, 1 GiB, 1 replica<br/>Container Apps authentication (Entra)"]
                pool["Session pool (optional)<br/>custom container, Hyper-V sessions"]
            end
            pe["Private endpoints + private DNS<br/>Cosmos DB, Key Vault, Blob"]
        end
        sbg["Sandbox group<br/>ACA Sandboxes"]
        acr[("ACR Basic")]
        cosmos[("Cosmos DB serverless<br/>docs and events<br/>public access disabled")]
        kv[("Key Vault<br/>vault-kek and app secrets<br/>public access disabled")]
        st[("Storage<br/>botdesk-artifacts, computer-state,<br/>session-state<br/>public access disabled")]
        pw["Playwright workspace<br/>optional"]
        mon["Log Analytics and<br/>Application Insights"]
    end

    foundry["Existing Foundry account<br/>cog-jsiqy33thzkaa, gpt-6-luna<br/>rg-bropilot-harness"]
    w365["Windows 365 for Agents<br/>tenant level, manual"]
    mailbox["Microsoft Graph mailbox<br/>tenant level, manual"]
    voice["Foundry account for voice<br/>realtime and transcription deployments<br/>optional, in a region that offers them"]
    twilio["Twilio<br/>outbound phone calls, optional"]

    user -->|"HTTPS, Entra sign-in"| hub
    operator -->|"azd up (ARM only)"| rg
    hub -->|"Responses API as id-hub"| foundry
    hub -->|"Entra data plane"| pe
    pe --> cosmos
    pe -->|"wrap and unwrap vault-kek"| kv
    pe -->|"blob data"| st
    hub -->|"SandboxGroup Data Owner"| sbg
    hub -->|"Session Executor"| pool
    hub -.->|"optional"| pw
    hub -->|"OpenTelemetry"| mon
    hub -.->|"optional"| w365
    hub -.->|"optional"| mailbox
    hub -.->|"Realtime WebSocket, optional"| voice
    hub -.->|"REST: place calls, optional"| twilio
    twilio -.->|"signed callbacks and media stream"| hub
    acr -.->|"image pull"| hub
    acr -.->|"image pull as id-sandboxes"| pool
    sbg -.->|"state volume as id-sandboxes (public mode only)"| st
```

Two user-assigned managed identities keep blast radii apart. `id-hub` is what the hub process uses for every Azure call.
`id-sandboxes` is attached to the sandbox group and the session pool so the platform can pull images and mount volumes; it
must never be reachable from inside a computer (see section 9).

**Why private networking is the default.** Tenant governance can force public network access off for Key Vault, Storage and
Cosmos DB regardless of what a template asks for: in the MCAPS subscription this was deployed to, the initiative
`MCAPSGovDeployPolicies` (assigned at the tenant root management group) has `Modify` policies for all three, and Azure Policy
rewrites `publicNetworkAccess` to `Disabled` on every write. A hub in an environment with no virtual network then reaches none of
its data stores. The template therefore asks for `Disabled` itself (so the template and the deployed state agree) and provides
the private path: virtual network, private endpoints, private DNS. The same layout is what enterprise customers normally require.
Consequences you should know about:

- **The machine running azd cannot reach any data plane.** The postprovision hook therefore writes Key Vault secrets through ARM
  (`Microsoft.KeyVault/vaults/secrets`), never through the vault's data plane, and never needs to read a secret value back.
- **The sandbox `computer-state` volume (a Blob BYO mount made by the platform) is expected not to work** while Storage public
  access is off, because the platform is not on the private network (not verified live). Sandboxes still run; they just would not
  persist `/workspace` through that volume.
- **The environment's virtual network cannot be added to or removed from an existing environment.** Changing
  `ENABLE_PRIVATE_NETWORKING` on a deployed environment means recreating the Container Apps environment and the hub app.

## 2. Resources

Names use `<token>` = `uniqueString(subscription, environment name, location)`. For `botdesk-dev` the token is
`j2ixipbsk2gmg` (for example `ca-hub-j2ixipbsk2gmg`, `kv-j2ixipbsk2gmg`, `crbotdeskdevj2ixipbsk2gmg`).
Every resource carries the tag `azd-env-name`; the hub also carries `azd-service-name: hub`, which is how azd finds it.

| Resource | Name | SKU and key settings | Why |
|---|---|---|---|
| Resource group | `rg-<env>` | one group for everything | `azd down` removes the whole environment |
| Log Analytics workspace | `log-<token>` | PerGB2018, 30-day retention | Logs for Container Apps, ACR logins, Key Vault audit, Cosmos control plane |
| Application Insights | `appi-<token>` | workspace-based | Hub telemetry through `APPLICATIONINSIGHTS_CONNECTION_STRING` |
| Container Registry | `cr<env><token>` | **Basic**; admin user and anonymous pull off | Hub and computer images (ACR Tasks); cheapest SKU that supports Tasks |
| Virtual network | `vnet-<token>` | `10.40.0.0/16`: `snet-environment` `/26` (delegated to `Microsoft.App/environments`) and `snet-private-endpoints` `/27`. Private networking mode only | Where the environment and the private endpoints live |
| Private endpoints | `pe-<key vault>`, `pe-<storage>`, `pe-<cosmos>` | Sub-resources `vault`, `blob`, `Sql`; each registers in its private DNS zone. About 7 USD a month each | The only way to reach the three data stores when public access is off. The Cosmos account may be in another region than the endpoint (`COSMOS_LOCATION`) |
| Private DNS zones | `privatelink.vaultcore.azure.net`, `privatelink.blob.core.windows.net`, `privatelink.documents.azure.com` | Linked to the virtual network, no auto-registration | Make the normal service hostnames resolve to the private addresses inside the network (public cloud zone names) |
| Container Apps environment | `cae-<token>` | Workload-profiles environment, **Consumption** profile only; in private networking mode joined to `snet-environment` with external ingress | Custom-container session pools need workload profiles; no dedicated plan to pay for. The network cannot be added later |
| Hub container app | `ca-hub-<token>` | 0.5 vCPU / 1 GiB, **min 1 / max 1**, external ingress on 8787, single-revision mode, Entra authentication | The scheduler runs in the process, and so does every live phone call, so exactly one replica (section 10) |
| Cosmos DB account | `cosmos-<token>` | NoSQL, **serverless**, Session consistency, **local (key) auth disabled**, TLS 1.2, one region (`COSMOS_LOCATION`, default the primary region), **public network access disabled** in private networking mode | Pay per request; Entra-only |
| Cosmos database and containers | `botdesk`: `docs`, `events` | `docs`: partition `/userId`, container TTL on with no default expiry (per-item `ttl` works). `events`: partition `/userId`, default TTL 30 days | `docs` is the hub's generic document store; `events` is reserved for event and audit streams |
| Key Vault | `kv-<token>` | Standard, **RBAC authorization**, soft delete 7 days, **purge protection**, **public network access disabled** in private networking mode | Envelope-encryption key and app secrets. Keys and secrets are created through ARM, which the network setting does not affect |
| Key Vault key | `vault-kek` | RSA 3072, operations `wrapKey` and `unwrapKey` only | Key-encryption key for the BotDesk Vault |
| Storage account | `st<token>` | StorageV2, Standard_LRS, Hot, **shared-key access off**, no public blob access, TLS 1.2, blob soft delete 7 days, **public network access disabled** in private networking mode | Containers `botdesk-artifacts` (the hub's attachments and thumbnails), `computer-state` (the sandbox volume: nothing of the hub's goes in it) and `session-state` (sealed state of ephemeral computers) |
| User-assigned identities | `id-hub-<token>`, `id-sandboxes-<token>` | | See section 1 |
| Sandbox group | `sbg-<token>` | `Microsoft.App/sandboxGroups` API 2026-07-01 (GA), identity `id-sandboxes` | `aca-sandbox` backend |
| Session pool | `pool<token>` | **Optional, off by default** (`ENABLE_SESSION_POOL=true`). Dynamic, custom container, Hyper-V isolation, **at least 1 ready instance** (the service rejects 0), 2 vCPU / 4 GiB per session, cooldown 1800 s, max 10 concurrent, egress enabled | `aca-session` backend. A custom-container pool runs on dedicated 16-vCPU compute billed while any session is ready or active, so it costs money even when idle (hundreds of USD a month, not the 20 to 30 USD the rest of the stack costs). It uses a public placeholder image until the hook builds the computer image |
| Playwright workspace | `pw-<token>` | Optional (`ENABLE_PLAYWRIGHT_WORKSPACE`), API 2026-02-01-preview, system-assigned identity, service-token (local) auth disabled | `foundry-browser` backend. The preview API is the first version that exposes `identity` |
| Entra app registration | `BotDesk (<env>)` | Single tenant, redirect `https://<hub fqdn>/.auth/login/aad/callback` | Sign-in through Container Apps authentication; created by the postprovision hook, not Bicep |
| Diagnostic settings | `send-to-log-analytics` | ACR login events, Key Vault audit, Cosmos control-plane requests | |

Not provisioned: a Foundry account (reused), Windows 365 for Agents and the Graph mailbox (tenant-level, section 10), and a
private path to ACR or the Foundry account (both stay public: ACR Basic has no private link, and the Foundry account is shared).

### Hub environment variables (set by Bicep)

The hub validates its environment with zod, which rejects empty URLs, so optional values are emitted only when non-empty.

| Group | Variables |
|---|---|
| Runtime | `NODE_ENV=production`, `AUTH_MODE=entra`, `PORT=8787`, `PUBLIC_BASE_URL`, `LOG_LEVEL=info` |
| Azure identity | `AZURE_CLIENT_ID` (the `id-hub` client ID, so `DefaultAzureCredential` picks the user-assigned identity), `HUB_OBJECT_ID` (the `id-hub` principal ID: the only caller a sandbox admits), `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP` |
| Model | `MODEL_MODE=foundry`, `FOUNDRY_ENDPOINT`, `FOUNDRY_DEPLOYMENT` |
| Data | `STORE=cosmos`, `COSMOS_ENDPOINT`, `COSMOS_DATABASE`, `KEYVAULT_URL`, `KEYVAULT_KEY_NAME`, `STORAGE_ACCOUNT_URL` |
| Computers | `COMPUTER_BACKEND`, `SANDBOX_GROUP`, `SANDBOX_REGION`, `SANDBOX_IDENTITY_ID`, `SESSION_POOL_ENDPOINT`, `SANDBOX_IMAGE` (after the hook builds it) |
| Optional | `PLAYWRIGHT_WORKSPACE_ID`, `PLAYWRIGHT_REGION`, `PLAYWRIGHT_SECRET_STORE_ID`, `W365_POOL_ID`, `W365_SESSION_API`, `W365_TOKEN_SCOPE`, `W365_ROUTE`, `W365_BLUEPRINT_ID`, `W365_AGENT_IDENTITY_ID`, `W365_AGENT_USER`, `W365_GATEWAY_URL`, `W365_GATEWAY_MAX_COMPUTERS`, `MAIL_PROVIDER`, `MAIL_DOMAIN`, `GRAPH_MAILBOX` |
| Web push | `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`, and `VAPID_PRIVATE_KEY` as a Key Vault secret reference |
| Phone calls | Only when `ENABLE_VOICE_CALLS=true`: `VOICE_CALLS_ENABLED=true`, `TWILIO_AUTH_TOKEN` as a Key Vault secret reference (`twilio-auth-token`), `VOICE_REALTIME_AUDIO`, `VOICE_ALLOWED_COUNTRIES`, and, when set, `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, `VOICE_REALTIME_ENDPOINT`, `VOICE_REALTIME_DEPLOYMENT`, `VOICE_TRANSCRIPTION_DEPLOYMENT`, `VOICE_REALTIME_VOICE`, `VOICE_REALTIME_TOKEN_SCOPE`, `VOICE_MAX_CALL_MINUTES`, `VOICE_MAX_CALLS_PER_DAY`, `VOICE_DAILY_SPEND_CAP_USD`, `VOICE_MAX_HOLD_SECONDS` (section 10) |
| Telemetry | `APPLICATIONINSIGHTS_CONNECTION_STRING` |

Beyond `docs/ARCHITECTURE.md`, the template adds `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`,
`AZURE_RESOURCE_GROUP`, `HUB_OBJECT_ID`, `SANDBOX_IDENTITY_ID`, `PUBLIC_BASE_URL` and `LOG_LEVEL`.

## 3. Identity and access (RBAC matrix)

All role assignments live in `infra/modules/rbac.bicep` (plus the Cosmos data-plane role in `cosmos.bicep` and the Foundry
role in `foundry-rbac.bicep`). Scopes are as narrow as each resource allows. Role assignment names are derived from design-time
values so `what-if` can list every one of them.

| # | Principal | Scope | Role | Purpose |
|---|---|---|---|---|
| 1 | `id-hub` | Container Registry | AcrPull | Pull the hub image |
| 2 | `id-sandboxes` | Container Registry | AcrPull | Pull the computer image for the session pool and sandbox disk images |
| 3 | `id-hub` | Key Vault **key** `vault-kek` | Key Vault Crypto User | Wrap and unwrap data keys (see hardening for a tighter role) |
| 4 | `id-hub` | Key Vault | Key Vault Secrets User | Container Apps resolves the Entra client secret and VAPID private key references (and, with phone calls on, the Twilio auth token reference) |
| 5 | Deployer (`AZURE_PRINCIPAL_ID`) | Key Vault | Key Vault Secrets Officer | Data-plane secret management from a network that can reach the vault. The hooks do not need it: they write secrets through ARM, which only needs the deployer's Owner or Contributor role (skipped when the principal is empty) |
| 6 | `id-hub` | Storage account | Storage Blob Data Contributor | `botdesk-artifacts` and `session-state` (account scope: the hub also creates a container when it is missing) |
| 7 | `id-sandboxes` | Storage container `computer-state` | Storage Blob Data Contributor | Sandbox blob volume for computer state |
| 8 | `id-hub` | Sandbox group | Container Apps SandboxGroup Data Owner | Create and operate sandboxes (data plane) |
| 9 | `id-hub` | Session pool | Azure ContainerApps Session Executor | Allocate and call sessions |
| 10 | `id-hub` | Foundry account `cog-jsiqy33thzkaa` (other resource group) | Cognitive Services OpenAI User | Responses API calls. Its data actions include `OpenAI/responses/*`, and also `OpenAI/deployments/realtime/action` (read from the role definition), so the same role covers the Realtime WebSocket of phone calls |
| 11 | Playwright workspace identity | Key Vault | Key Vault Secrets User | Secret store credentials (only when the workspace is deployed) |
| 12 | `id-hub` | Playwright workspace | Playwright Workspace Contributor | Connect to hosted browsers (only when deployed; see section 12) |
| 13 | `id-hub` | Cosmos database `botdesk` | Cosmos DB Built-in Data Contributor (SQL role `00000000-0000-0000-0000-000000000002`) | Read and write documents. This is a Cosmos data-plane role, scoped to the database |
| 14 | `id-hub` | A second Foundry account (only when `VOICE_FOUNDRY_ACCOUNT_NAME` is set and differs from the existing account; same subscription) | Cognitive Services OpenAI User | The Realtime WebSocket of phone calls, when the realtime deployment lives there (section 10). Added by the template; it creates no deployment |

Totals: 10 Azure role assignments without Playwright, 12 with it, plus the Cosmos SQL role assignment, and one more on a second Foundry account when phone calls use one.
The hub has no control-plane rights on the BotDesk resource group (no Contributor, no Owner): it cannot change infrastructure.

Role IDs: AcrPull `7f951dda-4ed3-4680-a7ca-43fe172d538d`, Key Vault Crypto User `12338af0-0e69-4776-bea7-57ae8d297424`,
Secrets User `4633458b-17de-408a-b874-0445c86b69e6`, Secrets Officer `b86a8fe4-44ce-4948-aee5-eccb2c155cd7`,
Storage Blob Data Contributor `ba92f5b4-2d11-453d-a403-e96b0029c9fe`, SandboxGroup Data Owner
`c24cf47c-5077-412d-a19c-45202126392c`, Session Executor `0fb8eba5-a2bb-4abe-b1c1-49dfad359bb0`, Cognitive Services OpenAI User
`5e0bd9bd-7b93-4f28-af87-19fc36ad61bd`, Playwright Workspace Contributor `78cf819f-0969-4ebe-8759-015c6efcd5bf`.

### Sign-in (Container Apps authentication)

The hub sits behind Container Apps authentication (Easy Auth) with Microsoft Entra: single tenant, unauthenticated requests
are redirected to sign-in. These paths bypass sign-in: `/api/health` (probes and the container `HEALTHCHECK`) and `/hooks/*`
(routine webhooks, which carry their own per-routine bearer key, and the carrier's phone-call callbacks under `/hooks/telephony/`,
which are authenticated by the carrier's signature: section 10). The hub itself still runs with `AUTH_MODE=entra`, so a request
that carries no Easy Auth principal gets a 401 on every authenticated API route even if the platform layer were bypassed.

By default every member of the tenant can sign in. See section 11 to restrict that to named users or groups. `botdesk-dev` has been restricted to one account since 2026-12-13 (section 12).

## 4. Prerequisites

| Need | Details |
|---|---|
| Tools | azd 1.30 or newer (`azure.yaml` enforces it), Azure CLI with the `containerapp` extension (`az extension add --name containerapp`), PowerShell 7 on Windows or `sh` and `bash` elsewhere, Node 22 or newer (the PowerShell hook uses it once to generate web-push keys; the bash hook also uses it for JSON, and needs `curl`). **No local Docker** |
| Sign-in | `az login` and `azd auth login` against the same tenant. The hooks call Microsoft Graph and ARM over REST with azd's token (falling back to the Azure CLI's) and use the Azure CLI for everything else. They avoid `az ad` and the Key Vault data plane on purpose (section 8, "Troubleshooting") |
| Azure permissions | Owner (or Contributor plus User Access Administrator) on the subscription: the deployment creates the resource group and role assignments |
| **Foundry role-assignment right** | The deployer needs `Microsoft.Authorization/roleAssignments/write` on the existing Foundry account or its resource group `rg-bropilot-harness`: Owner, User Access Administrator or Role Based Access Control Administrator. Without it the `foundry-access` module fails with `AuthorizationFailed` |
| **Resource providers** | Registered: `Microsoft.App`, `Microsoft.ContainerRegistry`, `Microsoft.DocumentDB`, `Microsoft.KeyVault`, `Microsoft.Storage`, `Microsoft.OperationalInsights`, `Microsoft.Insights`, `Microsoft.ManagedIdentity`, `Microsoft.CognitiveServices`, and `Microsoft.Network` (private networking mode; normally pre-registered). **`Microsoft.LoadTestService` was not registered in this subscription** (it is now): run `az provider register -n Microsoft.LoadTestService --wait`, or skip the optional workspace with `azd env set ENABLE_PLAYWRIGHT_WORKSPACE false`. The preprovision hook checks this and stops with that instruction (`BOTDESK_REGISTER_PROVIDERS=true` lets it register the missing ones) |
| **Entra permissions for the hook** | Create an app registration and its service principal, add a client secret, and become its owner. That is the default for tenant members unless "Users can register applications" is turned off; otherwise ask for the Application Developer role, or pre-create the app and run `azd env set ENTRA_CLIENT_ID <appId>`. Sign-in uses only basic OpenID scopes; if the tenant blocks user consent, an admin approves the enterprise app once |
| Foundry | The account `cog-jsiqy33thzkaa` must exist with deployment `gpt-6-luna` (the preprovision hook warns if the deployment is missing) |
| Quotas | Checked in `.azure/deployment-plan.md`: all within limits |

## 5. Deploy

```powershell
az login
azd auth login
az extension add --name containerapp --upgrade
az provider register -n Microsoft.LoadTestService --wait     # or: azd env set ENABLE_PLAYWRIGHT_WORKSPACE false

azd env select botdesk-dev
#   on another machine: azd env new botdesk-dev --subscription ad72197d-5fd1-4d98-b110-1b7fc6a87997 --location eastus

azd provision --preview    # read-only plan: resource group, hub, environment, registry, Cosmos DB, Key Vault, storage, monitoring
azd up                     # preprovision hook, provision, postprovision hook, build and deploy the hub
```

After `azd up`, `azd env get-value SERVICE_HUB_URI` is the hub URL. `<url>/api/health` answers without sign-in; everything else
asks you to sign in with Entra.

### What `azd up` does

| Step | What happens |
|---|---|
| 1. `preprovision` hook | Read-only: Azure CLI session, subscription visible, resource providers registered, Foundry account and `gpt-6-luna` deployment exist |
| 2. Provision | Subscription-scope deployment of `infra/main.bicep`. On the first run the hub starts from a public placeholder image with no health probes (the placeholder does not serve `/api/health`) |
| 3. `postprovision` hook | See the next table. Idempotent, so it is safe on every run |
| 4. Deploy | `docker.remoteBuild: true`: azd uploads the repo (filtered by `.dockerignore`), ACR Tasks builds `src/hub/Dockerfile`, and the hub app moves to the new image |

On the second and later runs `SERVICE_HUB_RESOURCE_EXISTS=true` (written by the hook), so provisioning keeps the deployed image
instead of resetting it to the placeholder, and the health probes, the authentication config and the Key Vault secret references
are declared in Bicep. The first `azd up` therefore leaves the hub on the platform's default TCP probes; run `azd provision`
once more to apply the `/api/health` probes.

### The postprovision hook

| Step | Action | Result |
|---|---|---|
| 1 | Find or create the Entra app registration `BotDesk (<env>)` (single tenant, ID-token issuance on), its service principal, and the redirect URI `https://<hub fqdn>/.auth/login/aad/callback`; add the deployer as owner. Microsoft Graph is called **over REST with azd's token** (fallback: the Azure CLI's), not through `az ad` | `ENTRA_CLIENT_ID` in the azd environment |
| 2 | Create a client secret (once; `BOTDESK_ROTATE_ENTRA_SECRET=true` rotates) and store it in Key Vault as `entra-client-secret` **through ARM** (the data plane is unreachable when public access is off) | Secret value never printed, never on a command line, never written to the azd environment |
| 3 | Add a Key Vault secret reference to the hub app (`az containerapp secret set ... keyvaultref:...,identityref:<id-hub>`), then `az containerapp auth microsoft update` and `az containerapp auth update` (unauthenticated action, excluded paths, HTTPS required). Verifies authentication is enabled for the right client ID and fails the hook if not | Hub is behind Entra sign-in |
| 4 | Generate a web-push VAPID key pair with Node; store `vapid-private-key` and `vapid-public-key` in Key Vault (ARM); wire them into the hub. ARM cannot read a secret back, so the public key is taken from `VAPID_PUBLIC_KEY` in the azd environment on later runs | `VAPID_PUBLIC_KEY` in the azd environment |
| 5 | Build the Linux desktop image: `az acr build -r <acr> -t computer:<tag> -f src/computer-server/Dockerfile <context>`. The tag is a 12-character content hash, so unchanged sources are not rebuilt. **Skipped with a clear message while `src/computer-server/Dockerfile` does not exist** | `SANDBOX_IMAGE`, `COMPUTER_SERVER_PORT` |
| 6 | If the session pool is deployed (`ENABLE_SESSION_POOL=true`): `az containerapp sessionpool update --image --target-port --registry-server --registry-identity <id-sandboxes>`. Always: set `SANDBOX_IMAGE` and `VAPID_*` on the hub | Session pool (when deployed) runs the real computer image |
| 7 | Write `SERVICE_HUB_RESOURCE_EXISTS=true` so the next provision matches the live state | |

Build context for step 5: `COMPUTER_BUILD_CONTEXT` if set; otherwise a `# botdesk:context=<path>` comment in the Dockerfile;
otherwise the repo root when the Dockerfile copies workspace paths (`src/...`, `tsconfig.base.json`), else the Dockerfile's own folder.
The session target port comes from `EXPOSE` unless `COMPUTER_SERVER_PORT` is set (default 8080).

### Hook switches (environment variables)

| Variable | Effect |
|---|---|
| `BOTDESK_SKIP_HOOKS=true` | Skip both hooks (CI, dry runs) |
| `BOTDESK_HOOK_DRY_RUN=true` | postprovision prints mutating commands instead of running them (reads still run) |
| `BOTDESK_REGISTER_PROVIDERS=true` | preprovision registers missing resource providers |
| `BOTDESK_SKIP_ENTRA=true` | Skip steps 1 to 3. The hub stays fail-closed (`AUTH_MODE=entra` rejects requests without a principal) until authentication is configured another way |
| `BOTDESK_SKIP_VAPID=true` | Skip step 4; web push stays disabled |
| `BOTDESK_SKIP_IMAGE_BUILD=true` | Skip steps 5 and 6 |
| `BOTDESK_FORCE_IMAGE_BUILD=true` | Rebuild the computer image even if its content tag exists |
| `BOTDESK_ROTATE_ENTRA_SECRET=true` | Add a new client secret and store it as the new Key Vault version (set it for one run, not in the azd environment) |
| `BOTDESK_ENTRA_SECRET_YEARS=1` | Lifetime of a new client secret |
| `COMPUTER_DOCKERFILE`, `COMPUTER_BUILD_CONTEXT`, `COMPUTER_SERVER_PORT` | Computer image inputs |

Every hook exists as `.ps1` (PowerShell 7, used on Windows) and `.sh` (used elsewhere) with identical behavior. Keep them in
sync; the `.sh` files must keep LF line endings (`scripts/.gitattributes` enforces it).

## 6. Parameters

Set any of these with `azd env set NAME value`, then run `azd provision` (or `azd up`). Defaults live in
`infra/main.parameters.json`; the Bicep defaults match.

| Bicep parameter | azd variable | Default | Notes |
|---|---|---|---|
| `environmentName` | `AZURE_ENV_NAME` | set by azd | Drives `rg-<env>` and the name token |
| `location` | `AZURE_LOCATION` | set by azd | `eastus` |
| `cosmosLocation` | `COSMOS_LOCATION` | empty (the primary region) | Region for Cosmos DB. A subscription can lack Cosmos DB access in a region: this one has `isSubscriptionRegionAccessAllowedForRegular=False` for East US (`ServiceUnavailable` on create), so it uses `eastus2`. Check with `az cosmosdb locations list`. The data-plane endpoint is global, so a different region only adds latency. **Cannot be changed in place** (the account must be recreated) |
| `enablePrivateNetworking` | `ENABLE_PRIVATE_NETWORKING` | `true` | Virtual network, private endpoints and private DNS for Cosmos DB, Blob Storage and Key Vault, public access disabled, environment joined to the network. About 25 USD a month. **Cannot be switched on an existing environment**: the Container Apps environment and hub app must be recreated |
| `enableSessionPool` | `ENABLE_SESSION_POOL` | `false` | The `aca-session` backend's pool. Off because it bills for dedicated compute while idle (section 2); the default `aca-sandbox` backend does not need it |
| `principalId` | `AZURE_PRINCIPAL_ID` | filled in by azd | Deployer; gets Key Vault Secrets Officer (not needed by the hooks). Empty skips the assignment |
| `principalType` | `AZURE_PRINCIPAL_TYPE` | `User` | `ServicePrincipal` when azd runs in CI |
| `existingFoundryResourceGroup` | `FOUNDRY_RESOURCE_GROUP` | `rg-bropilot-harness` | Must be in this subscription |
| `existingFoundryAccountName` | `FOUNDRY_ACCOUNT_NAME` | `cog-jsiqy33thzkaa` | |
| `foundryDeploymentName` | `FOUNDRY_DEPLOYMENT` | `gpt-6-luna` | |
| `hubExists` | `SERVICE_HUB_RESOURCE_EXISTS` | `false` | Set by azd and by the hook; keeps the deployed image |
| `computerBackend` | `COMPUTER_BACKEND` | `aca-sandbox` | `aca-sandbox`, `aca-session`, `foundry-browser` or `w365-agents` |
| `sandboxImage` | `SANDBOX_IMAGE` | empty | Written by the hook |
| `computerServerPort` | `COMPUTER_SERVER_PORT` | `8080` | Session pool target port |
| `sessionPoolMaxConcurrentSessions` | `SESSION_POOL_MAX_CONCURRENT_SESSIONS` | `10` | |
| `sessionPoolCooldownSeconds` | `SESSION_POOL_COOLDOWN_SECONDS` | `1800` | Service range 300 to 3600 |
| `enablePlaywrightWorkspace` | `ENABLE_PLAYWRIGHT_WORKSPACE` | `true` | Needs `Microsoft.LoadTestService` registered |
| `playwrightStoreId` | `PLAYWRIGHT_SECRET_STORE_ID` | empty | An identifier, not a credential. Secret stores are created in the portal |
| `w365PoolId` | `W365_POOL_ID` | empty | Section 10 |
| `w365SessionApi` | `W365_SESSION_API` | empty | Section 10 |
| `w365TokenScope` | `W365_TOKEN_SCOPE` | empty | Section 10. The session API route needs it with the pool ID and the session API. On the gateway route empty means the scope of the Windows 365 for Agents MCP application (`da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All`) |
| `w365Route` | `W365_ROUTE` | `session-api` | `session-api` or `gateway`. Only `gateway` is written to the container app (section 10) |
| `w365BlueprintId` | `W365_BLUEPRINT_ID` | empty | Gateway route: the agent identity blueprint's application (client) ID |
| `w365AgentIdentityId` | `W365_AGENT_IDENTITY_ID` | empty | Gateway route: the agent identity's application (client) ID |
| `w365AgentUser` | `W365_AGENT_USER` | empty | Gateway route: the agent user's object ID or user principal name |
| `w365GatewayUrl` | `W365_GATEWAY_URL` | empty | Gateway route: empty derives the URL from the tenant ID |
| `w365GatewayMaxComputers` | `W365_GATEWAY_MAX_COMPUTERS` | `1` | Gateway route: computers the hub runs at once. They all sign in as one agent user, and it is unvalidated whether two sessions of one agent user stay separate. Only written to the container app when above 1 |
| `w365BrowserMode` | `W365_BROWSER_MODE` | empty | Gateway route: how the Cloud PC drives Edge (`chromium`, `legacy` or `default`). Empty means `chromium`, with which the Edge tools answered about 30 seconds after a live session started; `default` sends no property. Only written to the container app when set |
| `mailProvider` | `MAIL_PROVIDER` | `local` | `local` or `graph` |
| `mailDomain` | `MAIL_DOMAIN` | `mail.botdesk.local` | |
| `graphMailbox` | `GRAPH_MAILBOX` | empty | The mailbox the Graph provider reads and sends as (section 10) |
| `enableVoiceCalls` | `ENABLE_VOICE_CALLS` | `false` | Turns on outbound phone calls (section 10, `docs/VOICE-CALLS.md`). The Key Vault secret `twilio-auth-token` must already exist. With the flag off nothing voice-related is declared |
| `twilioAccountSid` | `TWILIO_ACCOUNT_SID` | empty | An identifier, not a credential: `AC` and 32 hex digits (any other value stops the new revision from starting, and the previous revision keeps serving). The auth token is never a parameter |
| `twilioFromNumber` | `TWILIO_FROM_NUMBER` | empty | The Twilio number calls come from, E.164 (any other format stops the new revision from starting, as above) |
| `voiceRealtimeEndpoint` | `VOICE_REALTIME_ENDPOINT` | empty | Empty: the hub uses the existing Foundry endpoint. Set it when the deployment is on another account |
| `voiceRealtimeDeployment` | `VOICE_REALTIME_DEPLOYMENT` | empty | The realtime deployment's name. The template never creates a deployment |
| `voiceTranscriptionDeployment` | `VOICE_TRANSCRIPTION_DEPLOYMENT` | empty | Without it only the assistant's side of a call is transcribed |
| `voiceRealtimeAudio` | `VOICE_REALTIME_AUDIO` | `g711_ulaw` | Or `pcm16` for a model without G.711 mu-law |
| `voiceRealtimeVoice` | `VOICE_REALTIME_VOICE` | empty | Empty: the hub default (`alloy`) |
| `voiceRealtimeTokenScope` | `VOICE_REALTIME_TOKEN_SCOPE` | empty | Empty: `https://cognitiveservices.azure.com/.default`. Try `https://ai.azure.com/.default` on a 401 |
| `voiceAllowedCountries` | `VOICE_ALLOWED_COUNTRIES` | `1` | Calling codes, comma-separated. `1` is the United States and Canada. Only 1, 44, 353, 61, 64, 49, 33, 34, 39, 31, 52 and 81 are accepted; any other code stops the new revision from starting |
| `voiceMaxCallMinutes` | `VOICE_MAX_CALL_MINUTES` | `0` | 1 to 30, or 0 for the hub default (30). A user can only lower it |
| `voiceMaxCallsPerDay` | `VOICE_MAX_CALLS_PER_DAY` | `0` | 1 to 100, or 0 for the hub default (10), per user and rolling 24 hours |
| `voiceDailySpendCapUsd` | `VOICE_DAILY_SPEND_CAP_USD` | `0` | Whole USD, 1 to 1000, or 0 for the hub default (5), per user and rolling 24 hours |
| `voiceMaxHoldSeconds` | `VOICE_MAX_HOLD_SECONDS` | `0` | 30 to 1800, or 0 for the hub default (300). A value outside the range stops the new revision from starting, and the previous revision keeps serving |
| `voiceFoundryResourceGroup` | `VOICE_FOUNDRY_RESOURCE_GROUP` | empty | Resource group of a second Foundry account that hosts the voice deployments. Empty: the existing account's group |
| `voiceFoundryAccountName` | `VOICE_FOUNDRY_ACCOUNT_NAME` | empty | When set and different from the existing account, the hub identity gets Cognitive Services OpenAI User on it (section 3, row 14) |
| `entraClientId` | `ENTRA_CLIENT_ID` | empty | Written by the hook; set it yourself to adopt an existing registration |
| `authExcludedPaths` | `AUTH_EXCLUDED_PATHS` | `/api/health,/hooks/*` | Comma-separated |
| `authUnauthenticatedAction` | `AUTH_UNAUTHENTICATED_ACTION` | `RedirectToLoginPage` | Or `Return401`, `Return403`, `AllowAnonymous` |
| `vapidPublicKey` | `VAPID_PUBLIC_KEY` | empty | Written by the hook |
| `vapidSubject` | `VAPID_SUBJECT` | hub URL | `mailto:` or `https:` |
| `allowStorageSharedKeyAccess` | `STORAGE_ALLOW_SHARED_KEY_ACCESS` | `false` | See section 12 |
| `keyVaultSoftDeleteRetentionDays` | `KEYVAULT_SOFT_DELETE_DAYS` | `7` | 7 to 90. **Immutable once the vault exists** |
| `logRetentionDays` | `LOG_RETENTION_DAYS` | `30` | 30 to 730 |
| `eventsTtlSeconds` | `EVENTS_TTL_SECONDS` | `2592000` | Default TTL of the `events` container |

### Outputs (written to the azd environment)

`AZURE_LOCATION`, `PRIVATE_NETWORKING_ENABLED`, `AZURE_TENANT_ID`, `AZURE_RESOURCE_GROUP`, `AZURE_CONTAINER_REGISTRY_ENDPOINT`,
`AZURE_CONTAINER_REGISTRY_NAME`, `AZURE_CONTAINER_ENVIRONMENT_NAME`, `AZURE_LOG_ANALYTICS_WORKSPACE_ID`,
`AZURE_APPLICATION_INSIGHTS_NAME`, `AZURE_KEY_VAULT_NAME`, `AZURE_KEY_VAULT_ENDPOINT`, `KEYVAULT_KEY_NAME`,
`AZURE_COSMOS_ACCOUNT_NAME`, `COSMOS_ENDPOINT`, `COSMOS_DATABASE`, `AZURE_STORAGE_ACCOUNT_NAME`, `STORAGE_ACCOUNT_URL`,
`FOUNDRY_ENDPOINT`, `FOUNDRY_DEPLOYMENT`, `SANDBOX_GROUP`, `SANDBOX_REGION`, `SESSION_POOL_NAME`, `SESSION_POOL_ENDPOINT`,
`AZURE_USER_ASSIGNED_IDENTITY_HUB_ID`, `AZURE_USER_ASSIGNED_IDENTITY_SANDBOXES_ID`, `PLAYWRIGHT_WORKSPACE_ID`,
`PLAYWRIGHT_REGION`, `SERVICE_HUB_NAME`, `SERVICE_HUB_FQDN`, `SERVICE_HUB_URI`, `SERVICE_HUB_IDENTITY_PRINCIPAL_ID`,
`SERVICE_HUB_IDENTITY_CLIENT_ID`.

### Create another environment

`azd env new botdesk-prod --subscription <id> --location <region>` gives a separate resource group, a different name token, and
its own Entra app registration. Foundry parameters default to the shared account; override them per environment.

### Use a new Foundry resource instead of the shared one

The template never creates Foundry resources. To give BotDesk its own, create the account and deployment first, then point the
environment at them. The template adds the RBAC.

```powershell
az cognitiveservices account create -n <account> -g <rg> -l eastus --kind AIServices --sku S0 --custom-domain <account> --yes
az cognitiveservices account deployment create -g <rg> -n <account> --deployment-name gpt-6-luna `
  --model-name gpt-6-luna --model-version <version offered in the region> --model-format OpenAI `
  --sku-name GlobalStandard --sku-capacity 100
az resource update --ids $(az cognitiveservices account show -g <rg> -n <account> --query id -o tsv) --set properties.disableLocalAuth=true

azd env set FOUNDRY_RESOURCE_GROUP <rg>
azd env set FOUNDRY_ACCOUNT_NAME <account>
azd env set FOUNDRY_DEPLOYMENT gpt-6-luna
azd provision
```

The custom subdomain (`--custom-domain`) is required for Entra authentication. Find the model version with
`az cognitiveservices model list -l eastus`. Capacity 100 mirrors the existing deployment.

## 7. Cost notes

These are order-of-magnitude figures for pay-as-you-go in `eastus`; confirm with the Azure pricing calculator before relying on them.

| Item | Idle estimate | Notes |
|---|---|---|
| Hub container app (always on, 0.5 vCPU, 1 GiB) | about 5 to 15 USD a month | Consumption billing, mostly at the idle rate when nobody is using it |
| Container Registry Basic | about 5 USD a month | Fixed daily fee |
| Cosmos DB serverless, Key Vault, Storage, Log Analytics and Application Insights | about 1 to 5 USD a month together | Pay per request, per operation, per GB |
| Private endpoints (3) and private DNS zones (3), private networking mode | about 24 USD a month | About 7.30 USD per endpoint per month plus 0.50 USD per zone, plus a small per-GB processing fee. The virtual network itself is free |
| **Idle baseline** | **about 45 to 55 USD a month** (20 to 30 USD with `ENABLE_PRIVATE_NETWORKING=false`) | The plan's original 20 to 30 USD figure did not include private networking |

Usage-based and zero when unused: model tokens (`gpt-6-luna`), sandbox runtime (stopped sandboxes incur no compute), Playwright
browser minutes, Windows 365 for Agents (pay-as-you-go), and phone calls (`ENABLE_VOICE_CALLS=true` adds no standing Azure cost,
because nothing runs when no call is active; a call costs the carrier and the voice model by the minute, and a Twilio number
about 1.15 USD a month: `docs/VOICE-CALLS.md` section 8).
**Not zero when idle: the session pool** (`ENABLE_SESSION_POOL=true`). The service requires at least one ready session and a
custom-container pool runs on dedicated 16-vCPU compute billed while any session is ready or active, which is hundreds of USD a
month. That is why it is off by default; the sandbox backend is the primary one.
Cost levers: `logRetentionDays` and a daily cap on the Log Analytics workspace cap logging spend;
`ENABLE_PLAYWRIGHT_WORKSPACE=false` removes the workspace; with the pool on, `sessionPoolMaxConcurrentSessions` and
`sessionPoolCooldownSeconds` cap session spend.

## 8. Operations

| Task | How |
|---|---|
| Redeploy the hub | `azd deploy` |
| Apply infrastructure changes | Edit parameters or Bicep, then `azd provision` (preview first with `azd provision --preview`) |
| Rebuild the computer image | `azd provision` (the hook rebuilds when the sources changed), or `BOTDESK_FORCE_IMAGE_BUILD=true`. New sessions use it; running sessions are unchanged |
| Rotate the Entra client secret | `$env:BOTDESK_ROTATE_ENTRA_SECRET='true'; azd provision`. Container Apps picks up the new Key Vault version within about 30 minutes |
| Hub logs | `az containerapp logs show -g rg-botdesk-dev -n <SERVICE_HUB_NAME> --follow` |
| Health | `curl https://<SERVICE_HUB_FQDN>/api/health` |

Troubleshooting:

| Symptom | Cause and fix |
|---|---|
| `MissingSubscriptionRegistration` for `Microsoft.LoadTestService` | Register the provider or set `ENABLE_PLAYWRIGHT_WORKSPACE=false` |
| `AuthorizationFailed` in the `foundry-access` module | The deployer cannot write role assignments on the Foundry resource group (section 4) |
| Hook fails with `Continuous access evaluation resulted in challenge ... TokenCreatedWithOutdatedPolicies` | The Azure CLI's cached Microsoft Graph token predates a Conditional Access policy change, so `az ad` is challenged until you sign in again. The hooks avoid this by calling Graph with azd's token. If azd's token is challenged too, run `azd auth login` and `az login --scope https://graph.microsoft.com//.default`, then re-run |
| `Forbidden ... Public network access is disabled and request is not from a trusted service nor via an approved private link` from a laptop (Key Vault, Storage or Cosmos DB) | Expected: public access is off (by the template and by tenant policy) and your machine is not on the private network. Use ARM-based operations (the hooks do) or a machine inside the virtual network. Do not re-enable public access: see "Why private networking is the default" in section 1 |
| `Microsoft.Authorization/policies/modify/action` events on the vault, storage account or Cosmos account | A policy `Modify` effect rewrote a property. Find the initiative: `az monitor activity-log list --resource-id <id> --max-events 500 --query "[?contains(operationName.value, 'modify/action')].properties.policies"`. In the MCAPS subscription it is `MCAPSGovDeployPolicies` at the tenant root |
| `SessionPoolInvalidReadySessionInstances` | The session pool requires `readySessionInstances` of at least 1, which makes it a standing cost. It is opt-in (`ENABLE_SESSION_POOL=true`) |
| `ServiceUnavailable` creating Cosmos DB in a region | The subscription lacks Cosmos DB access there (`az cosmosdb locations list`, `isSubscriptionRegionAccessAllowedForRegular`). Set `COSMOS_LOCATION` to an allowed region, delete the failed empty account, and provision again |
| `az containerapp env delete` sits in `ScheduledForDelete` | Deleting a workload-profiles environment took about 22 minutes here. Wait for it before recreating an environment with the same name |
| Key Vault name conflict after a teardown | Purge protection keeps the soft-deleted vault for 7 days (section 9) |
| `az containerapp auth microsoft update` fails | See the manual fallback in section 12 |
| `azd provision` fails while resolving the `twilio-auth-token` secret (phone calls on) | The secret is not in Key Vault yet, or `id-hub` cannot read it. Store it first (section 10) and check the Key Vault Secrets User assignment (section 3, row 4). Expected failure; the exact message has not been seen |
| The hub restarted by itself about 30 minutes after a Key Vault secret changed (phone calls on) | Container Apps picks up a new secret version within 30 minutes and restarts the active revisions that reference it, which hangs up live calls. Change the secret when no call is live |
| `az acr build` shows nothing for many minutes and no run appears in `az acr task list-runs` | It is still packaging and uploading the build context. The Azure CLI's `.dockerignore` matcher does not treat `**/node_modules` as matching a root-level `node_modules` (Docker does), so it uploaded about 90 MB of dependencies instead of 8 MB, and stalled on a slow link. `.dockerignore` now lists `node_modules` explicitly. Check the size of the `build_archive_*.tar.gz` in your temp folder (the file system reports 0 bytes until the CLI closes it) |
| `az acr build` fails on Windows with `UnicodeEncodeError: 'charmap' codec can't encode characters` | The CLI crashed while streaming the remote build log (a log line has a character outside the console code page and stdout is redirected). **The remote build keeps running and usually succeeds**: check `az acr task list-runs` and `az acr repository show-tags`. The hooks now set `PYTHONIOENCODING=utf-8`; for a manual build run `$env:PYTHONIOENCODING='utf-8'` first |
| `TasksOperationsNotAllowed` during `azd deploy` | ACR Tasks is blocked for this subscription type. azd then falls back to a local Docker build, which this machine does not have |

## 9. Security notes

1. **Sandboxes must not expose `id-sandboxes` inside a computer.** By default a sandbox exposes the group's managed-identity
   tokens to code running in it. The hub (and `computer-core`) must create every sandbox with
   `identitySettings: [{ identity: <SANDBOX_IDENTITY_ID>, lifecycle: "none" }]`, which keeps the identity available to the platform
   for image pulls and volumes only. The session pool is already configured that way (`managedIdentitySettings` lifecycle `None`).
   This is BotDesk security invariant 7; the hub receives `SANDBOX_IDENTITY_ID` for it.
2. **No secrets in templates or the azd environment.** The Entra client secret and the VAPID private key exist only in Key Vault
   and are referenced by the container app. The hooks never print them and never put them on a command line: Key Vault writes are
   ARM REST calls with the value in the request body over TLS, and the bash hook sends bodies on stdin and the bearer token in a
   private header file, so neither shows in the process list.
3. **Entra-only data plane, private by default.** Cosmos DB has key auth disabled; Key Vault uses RBAC only; Storage has shared-key
   access off; and in private networking mode all three also have public network access disabled and are reachable only
   through private endpoints from the environment's virtual network. The hub's own HTTPS ingress stays public behind Entra sign-in.
   ACR (Basic, no private link) and the shared Foundry account stay on public endpoints and are protected by Entra authentication.
4. **Do not trust principal headers on excluded paths.** `/api/health` and `/hooks/*` bypass sign-in, so a client can send
   `X-MS-CLIENT-PRINCIPAL*` headers there. Webhooks must authenticate with their own bearer key, or, for the carrier's phone-call
   callbacks under `/hooks/telephony/`, with its signature.
5. **Single tenant.** The app registration only accepts accounts from this tenant.

## 10. Tenant-level setup (documentation only, not provisioned by azd)

### Windows 365 for Agents (`w365-agents` backend)

The adapter and a mock server exist for **two routes** to the same tools: the partner session API (`W365_ROUTE=session-api`, the
default) and the Agent 365 Tooling Gateway (`W365_ROUTE=gateway`). **The gateway route is validated live with real Cloud PC
sessions** (the Entra setup, the token exchange, the handshake, the session tools, and the desktop and shell tools on a pool of one
Cloud PC; `docs/BACKENDS-MICROSOFT.md` lists what is still unvalidated, among it the managed identity as the blueprint's
credential). **The session API route is not**, because it needs a partner registration. Parts of the
stack are preview: the Graph pool API is beta, the Entra admin center wizard for agent identity blueprints is preview, and Copilot
Studio computer use with a Cloud PC pool is preview; Entra Agent ID and Agent 365 are generally available. Check Learn for the
current status first. Sources:
[Windows 365 for Agents](https://learn.microsoft.com/windows-365/agents/) and
[Agent 365 identity](https://learn.microsoft.com/microsoft-agent-365/developer/identity).

1. **Licensing and billing.** A Microsoft Intune license and an Agent 365 license in the tenant. Copilot Credits is the only billing
   option for new customers (an existing legacy billing plan keeps working). As a Global or Billing administrator, in the Microsoft
   365 admin center go to Copilot, Cost Management, Configuration, **+ Add spending policy**: scope **Identity**, **Specific
   groups**, the security group that holds the agent users; under **Select agents and services** pick **Windows 365 for Agents**;
   set limits and alerts; **Create spending policy**. A spending policy for all users with **Auto-apply new services** on already
   covers it. Keep each agent user in one such policy.
2. **Agent identity, agent user and permissions.** As a Global Administrator, sign in with `az login` and run
   [`scripts/w365-agent-setup.ps1`](../scripts/w365-agent-setup.ps1) (PowerShell 7; validated live):

   ```powershell
   pwsh ./scripts/w365-agent-setup.ps1 -HubIdentityPrincipalId <SERVICE_HUB_IDENTITY_PRINCIPAL_ID>
   ```

   It is idempotent and finds each object by name before it creates it. It creates a **multi-instance** agent identity blueprint
   (its client ID differs from the agent identity's; a single-instance blueprint is not supported by the hub) with you as sponsor and
   owner, the federated credential for `id-hub` (step 3), the blueprint's service principal with the Graph application permission
   `AgentIdUser.ReadWrite.IdentityParentedBy`, the agent identity, the **agent user** (`botdesk-agent@<default domain>`; one to one
   with the identity, no license, mailbox or Teams), and the delegated grant that lets the agent identity act as that user on
   `mcp_W365ComputerUse`. The audience and scope of that server come from the Agent 365 discovery endpoint, the source the Agent 365 CLI
   uses, and the script creates the service principal of the Windows 365 for Agents MCP application when the tenant lacks it (the
   one-time [`New-Agent365ToolsServicePrincipalProdPublic.ps1`](https://github.com/microsoft/Agent365-devTools/blob/main/scripts/cli/Auth/New-Agent365ToolsServicePrincipalProdPublic.ps1)
   does that for every Agent 365 server). Creating the identity and the user needs the blueprint's own token, so the script adds a client
   secret to the blueprint for two hours and removes it again, also on failure; it is never printed or stored. The script ends by
   printing the `W365_*` values for step 6. The Agent 365 CLI (`a365 setup all --agent-name botdesk`, then `a365 develop
   add-mcp-servers mcp_W365ComputerUse` and `a365 setup permissions mcp`) creates the same objects and is an alternative. The pool
   and the spending policy target **agent users** ([tooling](https://learn.microsoft.com/microsoft-agent-365/developer/tooling)).
3. **Let the hub act as the blueprint.** The script adds the hub identity `id-hub` as a **federated identity credential** on the
   blueprint when you pass `-HubIdentityPrincipalId` (the `SERVICE_HUB_IDENTITY_PRINCIPAL_ID` output). By hand: Entra admin center,
   the blueprint, Credentials, Federated credentials; or Graph `applications/{blueprint object ID}/federatedIdentityCredentials`:
   issuer `https://login.microsoftonline.com/<tenant ID>/v2.0`, subject the `id-hub` principal ID, audience
   `api://AzureADTokenExchange`. No secret is stored. The flow is a managed identity token for `api://AzureADTokenExchange/.default`,
   exchanged for a blueprint token and then an agent identity token
   ([Create agent identities](https://learn.microsoft.com/entra/agent-id/create-delete-agent-identities)). With Microsoft Graph
   PowerShell (signed in with `AgentIdentityBlueprint.AddRemoveCreds.All`; `-ApplicationId` is the blueprint's **object** ID, not its
   client ID):

   ```powershell
   New-MgApplicationFederatedIdentityCredential -ApplicationId <blueprint object ID> -BodyParameter @{
     Name      = 'botdesk-hub'
     Issuer    = 'https://login.microsoftonline.com/<tenant ID>/v2.0'
     Subject   = '<SERVICE_HUB_IDENTITY_PRINCIPAL_ID>'
     Audiences = @('api://AzureADTokenExchange')
   }
   ```
4. **Create a Cloud PC agent pool.** Intune admin center, Devices, Provision Cloud PCs, Provisioning policies (Agents), Create
   policy: Cloud PC type **Non-persistent**, pool size, geography, image, and the agent users who may check out a Cloud PC (the
   policy has no size or SKU field, and the billing page lists one rate per Cloud PC). With
   Copilot Credits you do not link a billing plan; provisioning starts once at least one assigned agent user is covered by a
   spending policy and takes about 20 to 30 minutes. The Graph `cloudPcAgentPool` API (beta) does the same, and the pool it returns
   has a `poolUrl`, the endpoint for check-out and check-in. What worked live: the **Windows 11 Enterprise** gallery image *without*
   Microsoft 365 apps (the Microsoft 365 images preconfigure Edge sign-in and Outlook, which gets in the agent's way), assigned to
   a security group that holds the agent user (the setup script's user), geography United States (it cannot be changed later;
   changing the image, language or device grouping reprovisions every Cloud PC). Two things to plan for:
   - **Pool size.** A Cloud PC is reset after every session, and with a pool of one the next start was refused for about 20 minutes
     ("No free W365 sessions are currently available"). Set **Cloud PC pool size** (the number of Cloud PCs kept always available) to
     **at least 2**, and to the number of tasks that run at once plus one for a Cloud PC that is being reset. You can raise it later
     (Edit, **Always available Cloud PCs count**); it applies immediately, without reprovisioning
     ([edit a provisioning policy](https://learn.microsoft.com/windows-365/agents/edit-provisioning-policy-agents)). The cost is per
     Cloud PC ([billing](https://learn.microsoft.com/windows-365/agents/billing-w365a); at the time of writing US list prices were
     about US$5 a month for each always-available Cloud PC and US$0.40 an hour of use, so check that page). **Available sessions**
     under **Session Usage** shows how many Cloud PCs are free.
   - **Python.** The plain image has no Python (`execute_python_code` answers "Python is not installed or could not be found on
     this system."), and the file tools (`readFile`, `writeFile`, `listFiles`) run Python on the Cloud PC, so they fail with a message
     that says so. Install it with an Autopilot device preparation policy or a custom image if the agent must read or write files;
     the desktop, Edge and shell tools do not need it.
5. **Choose the route.** The Windows 365 session API is a *partner application* API, and the procedure to register a trusted
   partner caller is not published on Learn: ask your Windows 365 for Agents or Microsoft account team. The documented route for
   custom agents is the **Agent 365 Tooling Gateway**,
   `https://agent365.svc.cloud.microsoft/agents/tenants/{tenantId}/servers/mcp_W365ComputerUse`, whose tools
   `mcp_W365ComputerUse_StartSession`, `_EndSession` and `_GetSessionDetails` manage the session. BotDesk implements both routes.
   The gateway route needs no partner registration, but it has **no screen-share viewer**: the user cannot take over the screen,
   so a step that needs a person (a CAPTCHA, an SSO prompt) ends the agent's task with a report instead of a hand-over.
6. **Wire it in.**
   - Session API route: `azd env set W365_POOL_ID <pool ID>`, `azd env set W365_SESSION_API <the origin of the pool's poolUrl,
     without /sessions (unvalidated)>` and `azd env set W365_TOKEN_SCOPE <the scope for the session API>`. The backend requires all
     three, and the audience is not published, so the scope has no default.
   - Gateway route: `azd env set W365_ROUTE gateway`, `azd env set W365_BLUEPRINT_ID <blueprint application (client) ID>`,
     `azd env set W365_AGENT_IDENTITY_ID <agent identity application (client) ID>` and
     `azd env set W365_AGENT_USER <agent user object ID or user principal name>` (the setup script of step 2 prints all three).
     Optionally `azd env set W365_TOKEN_SCOPE <audience>/<scope>` (default `da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All`,
     the `audience` and `scope` of `mcp_W365ComputerUse` in `ToolingManifest.json`; set it only if Microsoft changes them),
     `azd env set W365_GATEWAY_URL` (default: derived from the tenant ID) and `azd env set W365_BROWSER_MODE chromium|legacy|default`
     (default `chromium`: live, the Edge tools answered about 30 seconds after such a session started, but failed for about three
     minutes after a session started without the property; `default` sends none). There is no pool ID: the gateway draws the Cloud PC
     from the pool the agent user is assigned to (unvalidated: which pool, when the user has several). Every hub user's computer
     signs in as the same agent user, and it is unvalidated whether two sessions of one agent user stay separate, so the hub runs
     **one computer at a time** on this route and refuses a second (`W365_GATEWAY_MAX_COMPUTERS`, default 1). Raise it only after
     checking on your tenant that two sessions of the agent user get separate Cloud PCs and that ending one leaves the other alone.

   Then optionally `azd env set COMPUTER_BACKEND w365-agents`, and `azd provision`.
7. **Check the gateway route.** Start a computer on the `w365-agents` backend and read the hub log; each failure names its step. A
   Microsoft Entra ID message with an `AADSTS` code says which of the three token requests (blueprint, agent identity, agent user)
   was refused: for example `AADSTS70021` (no matching federated identity record) means the credential of step 3 does not match
   `id-hub`, and `AADSTS65001` means consent is missing (run `scripts/w365-agent-setup.ps1` again, or `a365 setup permissions mcp`).
   A gateway answer of 401 or 403 is repeated once with a fresh token and then reported: 401 usually means the wrong
   `W365_TOKEN_SCOPE`, 403 that the agent identity lacks the grant for `mcp_W365ComputerUse`, and "does not know this server (404)"
   a wrong tenant ID or a server that is not available in the tenant. "Failed to start W365 session" with a correlation ID means
   that the gateway accepted the agent user but could not give it a Cloud PC: check that the agent user is assigned to the pool
   (step 4) and covered by a spending policy (step 1); this is what a tenant without a pool answers (observed live). "No free W365
   sessions are currently available" means that the pool exists but every Cloud PC is in use or being reset (about 20 minutes
   after each session on a pool of one, observed live): raise the pool size (step 4) or try again later. "Edge on the Cloud PC
   did not start in time" means that the Edge tools kept answering "Invalid JSON response from remote MCP server" (or a 500) for 4
   minutes after the session started: right after a start they fail for a while, about 30 seconds with `W365_BROWSER_MODE=chromium`
   (the default) and about three minutes without a browser mode, and the computer retries them until that time is up.

Runtime contract of the session API route:

| Call | Details |
|---|---|
| Check out | `POST {W365_SESSION_API}/api/pools/{poolId}/sessions?api-version=2.0`. Can take up to 30 seconds; send `x-ms-sessionId` (UUID v4) as an idempotency key. Returns `sessionId`, `computerUrl`, `screenshareUrl` |
| Drive the computer | MCP over `POST {computerUrl}/mcp?api-version=1.0` with the `x-ms-computerId` header: `initialize`, `initialized`, then `tools/list` and `tools/call` |
| Human take-over | The Screenshare SDK against `screenshareUrl` |
| Check in | `DELETE /api/sessions/{sessionId}?api-version=2.0`. Idle sessions are evicted after 30 minutes |
| Agent sessions | An agentic session needs an agent identity token in `x-ms-authorization-auxiliary` plus `user-object-id` |

Runtime contract of the gateway route (validated live; what is still unvalidated is in `docs/BACKENDS-MICROSOFT.md`):

| Call | Details |
|---|---|
| Token | Three form-encoded `POST`s to `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token`: a blueprint token (client assertion: the hub identity's token for `api://AzureADTokenExchange`, `fmi_path`: the agent identity), an agent identity token, and an agent user token (`grant_type=user_fic`, scope `da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All`). Cached, refreshed five minutes before expiry, dropped and fetched again once when the gateway refuses it |
| Connect | MCP Streamable HTTP to the gateway URL with the bearer token on every request: `initialize`, `initialized` |
| Start | The tool `mcp_W365ComputerUse_StartSession` (optional `sessionKind` and `sessionProperties`, neither sent; returns a JSON text part with `sessionId`, `screenShareUrl` and more). It has no idempotency key, so it is repeated only after HTTP 429 or 503 or a "No free W365 sessions" answer (nothing was allocated), never after a timeout or a 5xx |
| Drive the computer | `tools/call` by name on the same connection, each call carrying the `sessionId`: the desktop, Edge and shell tools. The gateway's `tools/list` shows only the three session tools, so the tool names and parameter spellings are the documented ones. `get_screen_size` is the heartbeat (idle sessions are evicted after 30 minutes) |
| Stop | The tool `mcp_W365ComputerUse_EndSession` with the `sessionId`, then the MCP session is closed. When the MCP session is already gone, the session is ended from a new connection. A session the gateway no longer knows counts as ended. The Cloud PC is reset afterwards |
| Human take-over | None: there is no screen-share URL |
| Lost session | The tool error "No W365 session found", or HTTP `404` on the MCP session: the new connection first ends the lost session (`EndSession` takes the session ID), then starts a new one. An action is not replayed on the new Cloud PC |

### Microsoft Graph mailbox (`MAIL_PROVIDER=graph`)

Email OTPs and inbound mail need a mailbox the bot owns. Scope the app to that mailbox with Exchange Online RBAC for
Applications instead of tenant-wide Graph permissions. The default identity is the hub managed identity; if the Graph provider
uses a dedicated app registration instead, substitute its IDs.

1. Create the bot mailbox (shared or user) and mark it, for example `CustomAttribute1 = botdesk` (or put it in an administrative unit).
2. In Exchange Online PowerShell, as a member of the **Organization Management** role group. The Exchange service principal is only
   a pointer to the existing Entra one (the hub identity is already an Entra service principal). The provider reads the inbox and
   attachments and sends mail, and never writes to the mailbox, so read and send are the only roles it needs:

   ```powershell
   New-ServicePrincipal -AppId <id-hub client ID> -ObjectId <id-hub principal ID> -DisplayName "BotDesk hub"
   New-ManagementScope -Name "BotDesk mailboxes" -RecipientRestrictionFilter "CustomAttribute1 -eq 'botdesk'"
   New-ManagementRoleAssignment -App <id-hub principal ID> -Role "Application Mail.Read" -CustomResourceScope "BotDesk mailboxes"
   New-ManagementRoleAssignment -App <id-hub principal ID> -Role "Application Mail.Send" -CustomResourceScope "BotDesk mailboxes"
   Test-ServicePrincipalAuthorization -Identity <id-hub principal ID> -Resource botdesk@<your domain>
   ```

3. **Remove any tenant-wide Graph `Mail.*` application permissions for that identity in Entra.** Exchange RBAC and Entra
   permissions are unioned, so an unscoped grant cancels the scoping.
4. Allow 30 minutes to 2 hours for permission changes (the cache); `Test-ServicePrincipalAuthorization` bypasses the cache. A
   managed identity token can also be cached by the platform for up to about a day: restart the hub revision if the new access
   does not show up.
5. `azd env set MAIL_PROVIDER graph`, `azd env set MAIL_DOMAIN <your domain>`, `azd env set GRAPH_MAILBOX botdesk@<your domain>`,
   then `azd provision`. Mail for the domain must be delivered to that mailbox (its primary or alias address is in the domain).
   The hub polls the inbox every 60 seconds by default.

Sources: [Role Based Access Control for Applications in Exchange Online](https://learn.microsoft.com/exchange/permissions-exo/application-rbac).

### Playwright Workspaces secret store (`foundry-browser`, preview)

The portal steps (Key Vault secrets, the workspace identity with **Key Vault Secrets User**, **Settings**, **Secret stores**,
**Create**, **Copy Secret store ID**) are in `docs/BACKENDS-MICROSOFT.md` section 3, and there is no CLI or Bicep resource for a
store. Then `azd env set PLAYWRIGHT_SECRET_STORE_ID <store ID>` and `azd provision`; the hub sends it as the `x-ms-secret-store-id`
header when it creates a browser session.

**Open question for this deployment.** The Key Vault here has public network access disabled and is reachable only through a
private endpoint (section 1). Learn does not say whether Playwright Workspaces can read a vault in that state. **Review + create**
validates that the workspace identity can read each secret, so you find out when you create the store. If it is refused, either use a
vault the workspace can reach (which this tenant's policy may not allow), or skip the store: without `PLAYWRIGHT_SECRET_STORE_ID`
the hub reveals the secret from its own private vault and types it into the remote browser over TLS, so the value transits to
the managed browser (`docs/BACKENDS-MICROSOFT.md`, security notes).

### Phone calls (`ENABLE_VOICE_CALLS`)

Outbound phone calls are optional and off by default. `docs/VOICE-CALLS.md` is the guide; this section is what the infrastructure does and what it needs. Twilio, the realtime model deployments and the Key Vault secret are outside what azd provisions.

**What the template does when `ENABLE_VOICE_CALLS=true`.** The hub gets `VOICE_CALLS_ENABLED=true` and the voice settings from the parameters in section 6 (optional values only when they are set), and the container app gets the secret `twilio-auth-token` as a Key Vault reference (`keyVaultUrl: '<vault uri>secrets/twilio-auth-token'`, identity `id-hub`) used for `TWILIO_AUTH_TOKEN`, exactly like `vapid-private-key`. With the flag off nothing voice-related is declared and the environment is identical to before (checked by compiling and evaluating the template both ways). The template never creates a model deployment: a deployment uses quota that other projects in the subscription share, so a person creates it with the subscription owner's approval.

**Before turning it on.**

1. **Twilio**: an upgraded account (a trial account blocks the `<Stream>` verb), a Voice number, and geographic permissions limited to the countries you call.
2. **A realtime deployment and a transcription deployment.** The shared Foundry account's region (`eastus`) lists no realtime or transcription model (`az cognitiveservices model list -l eastus`, 2026-12-11), so they live on a Foundry resource in a region that does (`eastus2`, `swedencentral`, `westus3` and `francecentral` list `gpt-realtime-2.1`). For `botdesk-dev` they exist: the account `ai-botdesk-voice-j2ixipbsk2gmg` in `rg-botdesk-dev` (`eastus2`), created by hand on 2026-12-13 with both deployments at capacity 1 (section 12). For an account other than `cog-jsiqy33thzkaa`, set `VOICE_FOUNDRY_ACCOUNT_NAME` (and `VOICE_FOUNDRY_RESOURCE_GROUP` when it is not in the shared account's resource group: empty means that group, so `ai-botdesk-voice-j2ixipbsk2gmg` needs `VOICE_FOUNDRY_RESOURCE_GROUP=rg-botdesk-dev`) and `VOICE_REALTIME_ENDPOINT`: the template then gives `id-hub` `Cognitive Services OpenAI User` on it (same subscription only; the deployer needs the right to write role assignments there, as in section 4) and nothing else. Do not also assign the role by hand: the two would conflict. The existing account needs no change, because its role already includes the realtime data action.
3. **The token in Key Vault first.** The Twilio auth token is never a parameter and never an azd environment value (that is a plain file): do not run `azd env set TWILIO_AUTH_TOKEN`. In this layout the vault's data plane is not reachable from your machine, so write the secret through ARM, as the hooks do. `docs/VOICE-CALLS.md` section 6.5 has the exact commands (a prompt that keeps the token out of shell history, and a read-only check that does not return the value). If the secret is missing when the flag is on, `azd provision` fails while resolving the reference.

```powershell
azd env set TWILIO_ACCOUNT_SID AC00000000000000000000000000000000     # an identifier, not a credential
azd env set TWILIO_FROM_NUMBER +15555550100
azd env set VOICE_REALTIME_DEPLOYMENT gpt-realtime-2.1
azd env set VOICE_TRANSCRIPTION_DEPLOYMENT gpt-4o-mini-transcribe
azd env set ENABLE_VOICE_CALLS true
azd provision --preview        # then azd provision
```

**One replica.** Live calls are held in memory, and the carrier's webhooks and media stream must reach the replica that holds the call. `modules/hub-app.bicep` uses one named variable (`hubReplicaCount`) for both `minReplicas` and `maxReplicas` and keeps single revision mode. Single revision mode still starts the new revision before it stops the old one ([Learn](https://learn.microsoft.com/azure/container-apps/revisions)), so a deployment briefly runs two replicas: the old one gets `SIGTERM` and 30 seconds, and the hub hangs up every live call on shutdown; the new replica's start-up closes any call record the old process left open (it asks the carrier to hang up and marks the record failed). **Do not run `azd deploy` or `azd provision` during a call.** A new version of the Key Vault secret restarts the hub within about 30 minutes too ([Learn](https://learn.microsoft.com/azure/container-apps/manage-secrets#reference-secret-from-key-vault)).

**Ingress and WebSockets.** The carrier calls the hub from the internet, so ingress stays `external`, and the transport stays `auto`. Both are pinned in `modules/hub-app.bicep` with `@allowed`, and `main.bicep` passes them as literals, so editing either makes `az bicep build` fail (CI runs it). `http2` is not allowed: Learn describes it as HTTP/2 end to end for gRPC and does not say that WebSocket upgrades work over it. This guards what the template controls. **It does not prove that Container Apps keeps a WebSocket open for a whole call.** Learn lists WebSocket support for HTTP ingress and a 240-second request timeout, and does not say whether the timeout applies to an upgraded WebSocket ([ingress overview](https://learn.microsoft.com/azure/container-apps/ingress-overview)). The hub sends a WebSocket ping every 20 seconds, and `scripts/live-voice-check.mjs` holds a signed WebSocket open through the real ingress for minutes: run it against the deployed hub before the first long call (`docs/VOICE-CALLS.md` section 6.8). This has not been run yet.

**Authentication paths.** `AUTH_EXCLUDED_PATHS` already defaults to `/api/health,/hooks/*`, which covers `/hooks/telephony/status/:callId`, `/hooks/telephony/amd/:callId`, `/hooks/telephony/stream/:callId` (a WebSocket) and `/hooks/telephony/selftest` (a WebSocket). They are outside Entra sign-in on purpose, and `src/hub/src/auth.ts` never trusts `X-MS-CLIENT-PRINCIPAL*` there. Each is authenticated by the carrier's signature (and the stream by a per-call token). `PUBLIC_BASE_URL`, set from the app's FQDN, must stay the externally visible `https://` origin: Twilio signs the exact URL it calls and the hub checks signatures against `PUBLIC_BASE_URL`, so a custom domain or a proxy that changes the origin breaks every check.

**Cost of keeping it enabled.** Nothing runs when no call is active, so there is no standing Azure cost. A call costs the carrier and the model by the minute, and a Twilio number about 1.15 USD a month (`docs/VOICE-CALLS.md` section 8).

**Undo.** `azd env set ENABLE_VOICE_CALLS false`, then `azd provision` when no call is live: the secret reference and the voice settings leave the app. The Key Vault secret stays: ARM can create, update, read and list secrets but not delete them (REST API 2024-11-01), so rotate the Twilio token and delete the secret from a machine that reaches the vault's data plane, or let `azd down` remove the vault. Release the Twilio number (it bills monthly), delete the voice deployments if nothing else uses them, and remove by hand a role assignment the template added on a second Foundry account (a template deployment does not remove what it no longer declares).

## 11. Hardening options

| Option | How |
|---|---|
| Restrict who can sign in | Entra admin center, Enterprise applications, `BotDesk (<env>)`, Properties, set **Assignment required** to Yes, then assign a group. CLI: `az ad sp update --id <ENTRA_CLIENT_ID> --set appRoleAssignmentRequired=true` (if the CLI reports a Continuous Access Evaluation challenge, run `az login --scope https://graph.microsoft.com//.default` first). Done on `botdesk-dev` on 2026-12-13 (section 12) |
| Tighter Key Vault role for the hub | Replace Key Vault Crypto User with **Key Vault Crypto Service Encryption User** (`e147488a-f6f5-4113-8e2d-b22465e65bf6`: read key metadata, wrap and unwrap only) |
| Narrow Playwright's Key Vault access | The workspace identity reads the whole vault (Secrets User). Once its secret-store secrets exist, assign the role per secret instead |
| Network isolation, the rest | The data stores are private already (section 1). What remains public: the hub's ingress (behind Entra sign-in; make the environment `internal` and front it with Application Gateway or Front Door for a private-only hub), ACR (Premium SKU for a private endpoint) and the shared Foundry account. Outbound traffic from the environment is unrestricted: add a user-defined route and Azure Firewall to control egress |
| CI/CD | `azd pipeline config` with federated credentials; set `AZURE_PRINCIPAL_TYPE=ServicePrincipal`; set `BOTDESK_SKIP_ENTRA=true` unless the pipeline principal may manage app registrations |

## 12. Verification status and open items

### Verified live on the first real deployment (`botdesk-dev`, 2026-12-06)

| Check | Result |
|---|---|
| `azd provision` (twice: the second run is the idempotence check) and the postprovision hook | Succeeded. The Bicep deployment took about 11 minutes, almost all of it the cross-region Cosmos private endpoint (8 min 25 s); the Container Apps environment took about 3 minutes |
| Entra app registration through Microsoft Graph REST with azd's token | Created `BotDesk (botdesk-dev)` with the redirect URI for the hub's FQDN, ID-token issuance on, a service principal and the deployer as owner. Re-runs adopt it |
| Key Vault secrets written through ARM while the vault's public access is disabled | `entra-client-secret`, `vapid-private-key` and `vapid-public-key` created; the container app accepted both Key Vault secret references |
| Container Apps authentication (Easy Auth) | Enabled with the new client ID, `RedirectToLoginPage`, `/api/health` and `/hooks/*` excluded. Right after the hook (CLI-configured) a browser request to `/` got a **302 to the Microsoft sign-in page**. After the second `azd provision` re-declared the same settings in Bicep with `preserveUrlFragmentsForLogins: true`, a browser request to `/` gets Easy Auth's own redirect page instead (HTTP 200, a JavaScript redirect to the same authorize URL with `response_type=code id_token` and the correct redirect URI, no app content), and `/.auth/login/aad` answers 302 to Microsoft. API-style requests, `/index.html` and `/.auth/me` get **401 from the platform** (`www-authenticate: Bearer realm=...`). **The `/hooks/*` wildcard exclusion works**: a request to `/hooks/<unknown>` reached the hub, which answered 401 itself |
| Computer image build in ACR Tasks | `computer:5e7591af9c1a` built and pushed in 3 min 45 s: the first real Docker build of `src/computer-server/Dockerfile` |
| Second `azd provision` (idempotence) | 2 min 10 s including both hooks. The virtual network, the three private endpoints and the Container Apps environment were no-ops (1 to 2 s each). The hub app got a new revision with the `/api/health` startup, liveness and readiness probes; it became healthy, took 100% of the traffic, and the previous revision was deactivated. The Entra app, secrets and Easy Auth settings were adopted unchanged |
| Hub image build and deploy (`azd deploy`, remote build) | 1 min 57 s end to end. The build's `npm ci` ran against the public registry (759 packages, so the rewritten lockfile works there). The revision is healthy and `/api/health` answers 200 in about 0.14 s with `backend: aca-sandbox` and the model configured. The very first request after deployment timed out at 30 s while the new environment's ingress warmed up |
| Private connectivity from inside the environment (a one-off Container Apps job running as `id-hub` with the hub image, deleted afterwards) | All three data-store hostnames resolve to private addresses in `10.40.1.0/27`; Cosmos DB create, read and delete (through the cross-region private endpoint); blob put, get and delete; Key Vault wrap and unwrap round trip with `vault-kek`; **a real Foundry Responses API call to `gpt-6-luna` returned a completion**; outbound internet reachable (the hub's `web_fetch` needs it) |
| Live role verification | Pass. `id-hub` has AcrPull, Crypto User on the single key, Secrets User on the vault, Blob Data Contributor on the account, SandboxGroup Data Owner, Cognitive Services OpenAI User on the Foundry account, Playwright Workspace Contributor, and the Cosmos SQL Data Contributor role on the database `botdesk`; `id-sandboxes` has AcrPull and Blob Data Contributor on `computer-state` only; the Playwright workspace identity has Secrets User on the vault. No generic Contributor or Owner for any application identity, no stale principals |

### Changes and checks since then (`botdesk-dev`, 2026-12-13)

Read back from Azure on 2026-12-13 unless a row says "reported". The Copilot session that prepared the phone-call go-live ran the probe, the Entra change and the preview, and reported those results.

| Check or change | Result |
|---|---|
| `azd deploy` of `main`, twice: `01a6e53`, then `b2bab9e` (the first-sign-in fix, PR #15) | Both succeeded. The live revision is `ca-hub-j2ixipbsk2gmg--azd-1797220487` (image tag `azd-deploy-1797220388`): 100% of traffic, one replica, healthy. `/api/health` answers `ok` with `backend: aca-sandbox`; the app has no `VOICE` or `TWILIO` environment variable; `/hooks/telephony/*` answers 404, so calls are off. The previous revision is stopped |
| Sign-in restriction (reported, read back through Microsoft Graph by the session) | **Assignment required** is Yes on `BotDesk (botdesk-dev)` and only the admin account is assigned. The tenant has 71 accounts, and before this all of them could sign in. The postprovision hook never writes this setting, so a later `azd provision` does not undo it. Nobody has signed in yet |
| Voice Foundry account and deployments, created by hand and outside the template | `ai-botdesk-voice-j2ixipbsk2gmg` in `rg-botdesk-dev`, `eastus2`: AIServices S0, key authentication off, tagged `managed-by=manual`. Deployments `gpt-realtime-2.1` (2026-07-07) and `gpt-4o-mini-transcribe` (2025-12-15), both GlobalStandard at capacity 1: pay per token, no standing cost. Its "OpenAI Realtime API" endpoint is `https://ai-botdesk-voice-j2ixipbsk2gmg.openai.azure.com/`. No role is assigned on it yet: set `VOICE_FOUNDRY_ACCOUNT_NAME` and `VOICE_FOUNDRY_RESOURCE_GROUP=rg-botdesk-dev`, and the next `azd provision` gives `id-hub` the role (section 10) |
| Model probe from a laptop with the hub's own realtime client, the real instructions and tools, and an admin Entra token (reported; no carrier, no phone) | Five of five checks passed. The default Entra scope works on the `openai.azure.com` host; `audio/pcmu` is accepted; the AI disclosure came out word for word, with first audio 548 ms after the request; the transcription deployment transcribed the other party; the `end_call` tool returned valid arguments; the model answers on speech and a cancel (barge-in) works; per-response token usage is reported. The handshake takes about 0.45 s. Not covered: `id-hub`'s managed identity (same role and audience, but the hub itself never called the deployment) |
| `azd provision --preview` with the hooks skipped (reported, read-only) | No creates and no deletes. One real change: the Cosmos DB account's `enableAutomaticFailover` would go from true to false, which only matters for an account with more than one region (this one has a single region, `East US 2`, serverless, with periodic backup). The voice account shows as outside the template. The rest is what-if noise |
| Key Vault write path | The hook wrote three secrets through ARM on 2026-12-06 with the vault's public access off. A dry run of `scripts/store-twilio-token.ps1` listed the vault's secrets the same way (`entra-client-secret`, `vapid-private-key`, `vapid-public-key`; no `twilio-auth-token` yet). The token itself has not been stored |
| Twilio's signature rules against the hub's checks (reported, documentation only) | They match Twilio's security page, dated 2026-10-14: the port is dropped for HTTPS voice callbacks, the `https` and `wss` schemes are used, and there is a trailing-slash fallback. `PUBLIC_BASE_URL` equals the app's FQDN exactly. Nothing ran against Twilio |
| Cost of all of the above | Under 10 US cents: the probe about 4 cents, the two image builds about 4 cents, transcription under 1 cent |
| Rollback (not rehearsed) | The previous image (`azd-deploy-1797214745`) and older ones are in the registry. To go back, point the app at one: `az containerapp update -g <rg> -n <app> --image <registry>/botdesk/hub-<env>:azd-deploy-<number>` (list the tags with `az acr repository show-tags`). Learn gives no rollback procedure for single revision mode, and this was not tried |

### Verified before deploying (read-only)

| Check | Result |
|---|---|
| `az bicep build` and `az bicep lint` (Bicep 0.47.16) and Bicep 0.49.2 | Clean |
| Phone-call changes (`ENABLE_VOICE_CALLS`): `az bicep build` and `az bicep lint` (Bicep 0.47.16), and the template evaluated offline with `bicep snapshot`, flag off and flag on, compared with the original template at `HEAD` | Clean. With the flag off the evaluated resources equal the original's, except that an empty array is concatenated to the hub app's environment list (the list itself is unchanged): same secrets, ingress, scale, revision mode and role assignments. With it on, the result adds the `twilio-auth-token` secret reference, the voice environment variables and, when a second Foundry account is named, its role assignment. No `az deployment` command, `what-if` or `azd provision --preview` was run for these changes |
| `az deployment sub validate` | Passed |
| `az deployment sub what-if` against the subscription | Succeeded: 34 resources to create with Playwright off, 37 with it on; **0 deletes, 0 modifications, 0 unsupported** (before private networking was added) |
| `azd provision --preview -e botdesk-dev` | Succeeded (also with private networking) |
| azd parameter substitution (`${VAR=default}` with commas and `*`, empty values, integer and boolean coercion, `AZURE_PRINCIPAL_ID`) | Proven with throwaway projects that fail validation on any wrong value |
| Hooks: PowerShell parse, `bash -n`, dry runs of both postprovision hooks (reads live, writes printed), the bash REST helpers against a local mock server (10 checks) | Passed |
| Hub image build stage | Reproduced from a copy filtered by `.dockerignore`: `npm ci` (lockfile in sync), `build:web`, `build:hub` all succeeded |
| Hub image runtime stage | Reproduced: only the pinned externals installed (`playwright`, `playwright-core`, and the page extractor `jsdom`, `@mozilla/readability`, `turndown`); the bundle starts with no other `node_modules`, `/api/health` returns 200, a scripted chat and `web_fetch` run, the extractor modules resolve from the bundle's location, the Dockerfile `HEALTHCHECK` command exits 0, the PWA is served, `/api/me` returns 401 without a principal |

### Not verified yet

Each of these needs a human sign-in or a billable backend run. Treat them as the next milestone (`docs/ROADMAP.md`):

1. **Anything behind sign-in.** Nobody has signed in to the deployed hub: chat, the vault, approvals, routines, the PWA and its manifest, and the hub's own Cosmos, Blob and Key Vault code paths (the probe above used the same identity and endpoints, not the hub's code). The PWA manifest link may need `crossorigin="use-credentials"`: with authentication in front, the browser fetches it without cookies and gets redirected to sign-in. The first-sign-in race fix (PR #15) is deployed but unexercised: after the first sign-in, check that Cosmos DB holds exactly one user document for your object ID.
2. **`COMPUTER_BACKEND=aca-sandbox` through the hub.** The backend itself was validated live (20 checks: creation with the identity lifecycle `None`, the Entra-protected port and per-computer token, a shell, files, a desktop screenshot, the browser, egress rules, identity isolation, suspend and resume, snapshot and restore, delete; `docs/COMPUTER-SERVER.md` section 4.2), run as a signed-in user. The hub's managed identity was also verified as the port caller (its object ID in `objectIds` is accepted). Still open: the hub's own use of the data-plane role, and the PWA path.
3. **Sandbox state volume.** The hub does not mount the `computer-state` Blob container (no `workspaceVolume` is passed), so sandboxes keep their state on their own disk, which suspend, resume and snapshots preserve. With Storage public access disabled, a platform-made Blob mount is expected not to work at all (the platform is not on the private network); not tested.
4. **Playwright Workspaces.** The hub's Playwright Workspace Contributor assignment is inferred for Entra access to the hosted browsers, and the workspace API version is a preview. No browser session was started.
5. **Windows 365 for Agents** on the gateway route works live from a workstation (a temporary blueprint secret stood in for the managed identity), but the hub has never used it: the managed identity as the blueprint's credential, more than one computer at once and the take-over viewer are untested (`docs/BACKENDS-MICROSOFT.md`). **The Graph mailbox** needs tenant enablement (section 10).
6. **Phone calls** (section 10, `docs/VOICE-CALLS.md`): built and tested against fakes, plus one laptop probe of the model path (2026-12-13, above). Nothing has run against real Twilio, MAI Realtime 1 or a real phone; the hub itself has never called the Realtime deployment (the probe used an admin token, not `id-hub`); and no WebSocket has been held open through the real ingress past 240 seconds (a check with placeholder values was offered and declined on 2026-12-13, so it waits for the live run).

Resolved by the first deployment (no longer open): a real Docker build of both images in ACR Tasks, the postprovision hook against live Entra and Key Vault (including `az containerapp auth microsoft update` on an app with no authentication config), the `/hooks/*` wildcard in the excluded paths, a live Responses API call with the hub identity, and the lockfile on the public registry.

**Application Insights telemetry (resolved and verified).** The hub image installs `@azure/monitor-opentelemetry` 1.21.0 and `@opentelemetry/api` 1.9.1 (exact pins in `optionalDependencies` of `src/hub/package.json`; the Dockerfile copies them into the runtime manifest and fails the build if one is missing) and starts Node with `--import @azure/monitor-opentelemetry/loader`. From the deployed hub, Application Insights received requests, dependencies (Cosmos DB calls), custom metrics and performance counters under the role name `botdesk-hub` (`OTEL_SERVICE_NAME`, set in the image), and the start-up warning is gone. What was learned:

- Without the loader the exporter starts but nothing patches `node:http`, so only metrics arrive and there are no requests or dependencies (the hub is one ESM bundle, so `http` loads before any code runs).
- Keep `@opentelemetry/api` on 1.9.x: the SDK packages peer on `<1.10.0`, and a second copy would silently turn `withSpan` spans into no-ops.
- `requests.name` is the bare HTTP method (the bundled Fastify app has no route instrumentation); group by `url`. The default sampler is rate limited (5 traces per second) and drops a little right after a start.
- Query it with the REST API (`az rest --resource https://api.applicationinsights.io ...`) when the `application-insights` CLI extension cannot be installed.

**Lockfile note.** `package-lock.json` was generated through an authenticated internal package feed that the remote build in ACR Tasks cannot read, so all 828 `resolved` URLs were rewritten to `https://registry.npmjs.org/` (the same path layout and tarballs; the sha1 integrity values are unchanged). `npm ci` against the public registry then worked in both remote builds. If a build ever reports `EINTEGRITY`, regenerate the lock on a machine with public access: delete `package-lock.json`, run `npm install --package-lock-only --registry https://registry.npmjs.org/`, then pin `playwright` back to 1.65.1 (`latest` resolves to an alpha).
## 13. Teardown

```powershell
# 1. Capture what you need before the environment disappears
$principal = azd env get-value SERVICE_HUB_IDENTITY_PRINCIPAL_ID
$entra     = azd env get-value ENTRA_CLIENT_ID
$foundry   = az cognitiveservices account show -g rg-bropilot-harness -n cog-jsiqy33thzkaa --query id -o tsv

# 2. Delete the resource group and everything in it
azd down --force

# 3. Remove what lives outside the resource group (the role assignment survives as "Identity not found")
az role assignment list --scope $foundry --query "[?principalId=='$principal'].id" -o tsv |
  ForEach-Object { az role assignment delete --ids $_ }
az ad app delete --id $entra     # needs a fresh Graph sign-in if the CLI reports a Continuous Access Evaluation challenge: az login --scope https://graph.microsoft.com//.default
```

- **Key Vault name lock.** Purge protection keeps the deleted vault, and its name, for the soft-delete retention (7 days), and
  `azd down --purge` cannot override it. To re-create the same environment inside that window, recover the vault first
  (`az keyvault recover --name kv-<token>`) or use a different environment name.
- **Deletion time.** Removing the Container Apps environment alone took about 22 minutes (`ScheduledForDelete`), so `azd down`
  is slow. Delete the hub app first, then the environment, and wait for it before re-creating one with the same name.
- The Foundry account itself is never touched; only the role assignment is removed.
- Remove the Windows 365 pool and the Exchange scoping (section 10) separately if you created them.
- The voice account `ai-botdesk-voice-j2ixipbsk2gmg` was created by hand inside `rg-botdesk-dev`, so `azd down` deletes it with the group even though the template never managed it. Its two deployments go with it; recreate them by hand to turn calls on again (`docs/VOICE-CALLS.md` section 6.2).
- If phone calls were on: release the Twilio number (it bills monthly) and rotate its auth token, delete the voice deployments if nothing else uses them, and remove by hand the role assignment the template added on a second Foundry account (like the first, it survives as "Identity not found").

## 14. Deviations from `.azure/deployment-plan.md`

For the plan owner to record:

1. Managed identity names carry the unique token suffix (`id-hub-<token>`, `id-sandboxes-<token>`).
2. Extra role assignments beyond the plan: hub Key Vault Secrets User, hub Playwright Workspace Contributor, deployer Key Vault Secrets Officer, and `id-sandboxes` AcrPull plus Blob Data Contributor on `computer-state`.
3. A **preprovision** hook was added (read-only prerequisite checks).
4. The Cosmos `events` container is provisioned but unused by the hub today (it only uses `docs`).
5. `Microsoft.App/sandboxGroups@2026-07-01` needs `properties: {}` (preflight rejects the resource without it) and Bicep CLI 0.47 has no types for it, so two lint directives are in `modules/sandbox-group.bicep`.
6. The Playwright workspace uses a preview API version (2026-02-01-preview); the container app, environment and session pool use API 2026-01-01 because Bicep 0.47 has types for that version.
7. Key Vault purge protection is on, so a deleted vault name is reserved for 7 days.
8. The hub image ships `playwright` and `playwright-core` (the esbuild externals, 18 MB) for the lazily loaded `local-chromium` backend, which an Azure deployment does not use; drop them from `src/hub/Dockerfile` if you never run a local browser in the container. The page extractor (`jsdom`, `@mozilla/readability`, `turndown`) is required at run time by `web_fetch` and stays.
9. `HUB_OBJECT_ID` (the hub identity's principal ID) was added to the hub's environment after the plan: the sandbox port admits only that caller, and the hub otherwise has to read it from its own token.
10. The hub image installs the page extractor next to the bundle. Without it the hub still starts but `web_fetch` silently falls back to a plain-text extractor.
11. The storage containers are `botdesk-artifacts` (the hub's attachments; it was `artifacts` in the first template, which no code used), `computer-state` (the sandbox volume) and `session-state` (sealed state of ephemeral computers). The hub keeps its own data out of `computer-state` because the sandbox mounts that container as its `/workspace` volume.
12. **Private networking (the biggest change).** The plan assumed public endpoints with Entra-only data planes. The subscription's tenant-wide policy `MCAPSGovDeployPolicies` rewrites `publicNetworkAccess` to `Disabled` on Key Vault, Storage and Cosmos DB, so the template now adds a virtual network, three private endpoints, three private DNS zones and a VNet-integrated Container Apps environment (`ENABLE_PRIVATE_NETWORKING`, default true). Cost: about +24 USD a month, so the idle baseline is about 45 to 55 USD, not 20 to 30.
13. **The session pool is opt-in** (`ENABLE_SESSION_POOL`, default false). The service rejects 0 ready instances and a custom-container pool bills for dedicated compute while idle, which contradicts the plan's "0 ready instances, no idle cost". The sandbox backend is the primary one anyway.
14. **`COSMOS_LOCATION` (default: the primary region).** Cosmos DB was not available to this subscription in East US, so the account is in East US 2 and reached through a cross-region private endpoint.
15. **The hooks call Microsoft Graph and ARM over REST** instead of `az ad` and the Key Vault data plane: the Azure CLI's Graph token was challenged by Continuous Access Evaluation, and the data plane is unreachable from outside the network. The bash twin therefore now needs `curl` and Node.js 22+ for the Entra step; the PowerShell hook needs nothing new. Both hooks also force UTF-8 for the Azure CLI, because a `UnicodeEncodeError` crashed `az acr build` log streaming on Windows.
16. **`.dockerignore` lists `node_modules` explicitly.** Docker treats `**/node_modules` as matching the root too, but `az acr build` does not: it uploaded about 90 MB of dependencies instead of 8 MB and stalled on a slow link.
17. **Phone calls were added after the plan** (`ENABLE_VOICE_CALLS`, default false): optional parameters, the `twilio-auth-token` Key Vault secret reference, pinned `ingressExternal`, `ingressTransport` and `hubReplicaCount` in `modules/hub-app.bicep`, and an optional role assignment on a second Foundry account (`VOICE_FOUNDRY_ACCOUNT_NAME`). The second account exists because a realtime model has to be deployed in a region that offers it and the shared account's region (`eastus`) lists none. With the flag off the deployed environment is unchanged.

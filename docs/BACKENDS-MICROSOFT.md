# Microsoft-hosted computer back-ends

BotDesk can run its agents on two Microsoft-hosted "computers" instead of a local Chromium:

| Back-end id | Class | What it is | Modes |
| --- | --- | --- | --- |
| `foundry-browser` | `FoundryBrowserComputer` | A managed, isolated cloud browser from **Azure Playwright Workspaces**, reached through the workspace's **remote MCP server**. | Semantic (accessibility snapshot and refs). No pixel input. |
| `w365-agents` | `W365Computer` | A **Windows 365 for Agents** Cloud PC checked out of an agent pool, driven with the Computer-Use MCP tools. | Pixel, semantic (through Edge), allow-listed shell, files, desktop apps. |

Both implement the `Computer` interface of `@botdesk/shared` and are exported from `src/computer-core/src/backends/index.ts`.

`w365-agents` reaches the Cloud PC by **two routes** to the same tools: the partner **session API** (checkout from a pool; the default) and the **Agent 365 Tooling Gateway** (the Computer-Use MCP server `mcp_W365ComputerUse`, the documented route for custom agents, selected with `W365_ROUTE=gateway`). The [gateway route](#gateway-route-agent-365-tooling-gateway) section lists what differs.

> **Status of this work.** Neither service can be exercised from the build machine (they need a Playwright workspace, or a
> Windows 365 for Agents tenant with a registered partner caller). Both back-ends are implemented strictly against the
> documented APIs and tested against **in-process fake services** that speak the documented protocols. Everything that the
> documentation does not define, or that could not be proven, is marked **(unvalidated)** here and in the code comments. The
> list is at the end of this page. Run a smoke test against your own tenant before relying on either back-end.

## Contents

1. [Capabilities at a glance](#capabilities-at-a-glance)
2. [Configuration](#configuration)
3. [Setup: Azure Playwright Workspaces](#setup-azure-playwright-workspaces-foundry-browser)
4. [Setup: Windows 365 for Agents](#setup-windows-365-for-agents-w365-agents)
5. [Using the back-ends in code](#using-the-back-ends-in-code)
6. [How each back-end behaves](#how-each-back-end-behaves)
7. [Security notes: what leaves the Hub](#security-notes-what-leaves-the-hub)
8. [Preview and GA status](#preview-and-ga-status)
9. [Tests](#tests)
10. [Unvalidated assumptions](#unvalidated-assumptions)
11. [Sources](#sources)

## Capabilities at a glance

| Capability | `foundry-browser` | `w365-agents` |
| --- | --- | --- |
| `pixel` | no (`act()` returns `{ ok: false, error: 'pixel_mode_unsupported' }`, never throws) | yes |
| `semantic` | yes (`browser_snapshot` + ref tools) | yes, on `browser` screens (Edge DOM and accessibility tools) |
| `shell` | no | yes, allow-listed (`execute_shell_command`: no pipes or redirects, 30 s at most) |
| `files` | no | yes, through Python (`execute_python_code`), 2 MiB per file by default |
| `desktopApps` | no | yes |
| `multiScreen` | yes: every screen is its own browser session | no: one desktop. `browser` screens are distinct ids that share it (calls are serialized); one `desktop` screen at most |
| `frameStreaming` | `poll` (`browser_take_screenshot`, 1 fps default, 2 fps cap) | `poll` (`take_screenshot`, same bounds) |
| `takeover` | `embed`: the service's live view (`status().embed = { kind: 'iframe', url }`) | `embed` on the session API route: the vendor ScreenShare viewer (`status().embed = { kind: 'w365-screenshare', url }`). `none` on the gateway route: there is no viewer, so the agent's `request_takeover` ends its task with a report |
| `state` | `ephemeral` | `ephemeral` (non-persistent pool Cloud PC; reset on release) |
| `serverSideSecrets` | **yes**: secret store, the Hub never handles the value | no: the value transits to the Cloud PC (see [Security notes](#security-notes-what-leaves-the-hub)) |
| `handleInput` | no-op (take-over happens in the embedded viewer) | no-op (same) |
| `describeAt` | `null` | `null` (the tool catalog has no hit-test tool) |
| Session loss | sessions never reconnect: the screen is closed and `screen-closed` is emitted | `404` on the MCP endpoint (session API route) or on the MCP session (gateway route): a new Cloud PC is checked out or started, a `state` event with detail is emitted, the desktop is reset |

For both, `setController('human')` gates every mutating call: `semantic()` returns `{ ok: false, error: 'screen_controlled_by_human' }`, `act()` does the same, and `fillSecret()` returns `{ ok: false, reason: 'unsupported', message: 'screen_controlled_by_human' }`. Observations (`screenshot`, `snapshot`, `extract`) stay available to the supervisor UI.

## Configuration

The Hub wiring (not part of these back-ends) reads these environment variables. The back-ends themselves take plain constructor options.

| Variable | Used by | Meaning |
| --- | --- | --- |
| `PLAYWRIGHT_WORKSPACE_ID` | `foundry-browser` | Workspace ID shown in the Azure portal. |
| `PLAYWRIGHT_REGION` | `foundry-browser` | Azure region of the **workspace** (for example `eastus`), not the region nearest to the Hub. |
| `PLAYWRIGHT_SECRET_STORE_ID` | `foundry-browser` | Optional secret store ID (preview), sent as the `x-ms-secret-store-id` header. |
| `W365_POOL_ID` | `w365-agents` | The Cloud PC agent pool ID used in `POST /api/pools/{poolId}/sessions`. Session API route only. |
| `W365_SESSION_API` | `w365-agents` | Base URL of the Windows 365 for Agents session API (see [the pool step](#4-find-the-pool-id-and-the-session-api-base)). Session API route only. |
| `W365_TOKEN_SCOPE` | `w365-agents` | Session API route: the token scope the session API expects (not published, so no default). Gateway route: the scope of the Windows 365 for Agents MCP application, default `da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All` (the `audience` and `scope` of `mcp_W365ComputerUse` in `ToolingManifest.json`); set it only if Microsoft changes them. |
| `W365_ROUTE` | `w365-agents` | `session-api` (default) or `gateway`. |
| `W365_GATEWAY_URL` | `w365-agents` (gateway) | Optional. Default: `https://agent365.svc.cloud.microsoft/agents/tenants/{AZURE_TENANT_ID}/servers/mcp_W365ComputerUse`. |
| `W365_BLUEPRINT_ID` | `w365-agents` (gateway) | Application (client) ID of the agent identity blueprint. |
| `W365_AGENT_IDENTITY_ID` | `w365-agents` (gateway) | Application (client) ID of the agent identity created from the blueprint. |
| `W365_AGENT_USER` | `w365-agents` (gateway) | The agent user: object ID or user principal name. |
| `W365_GATEWAY_MAX_COMPUTERS` | `w365-agents` (gateway) | Computers the hub runs at the same time (default 1; a further start is refused). They all sign in as one agent user, and it is unvalidated whether two sessions of one agent user stay separate. |
| `W365_BROWSER_MODE` | `w365-agents` (gateway) | How the Cloud PC drives Edge (`chromium`, `legacy` or `default`; unset means `chromium`). `default` sends no `browserMode` property and leaves the choice to the service. Live, the Edge tools answered about 30 seconds after a `chromium` session started, and failed their first calls for about three minutes in a session started without the property. |

Credentials are never environment variables of these back-ends: a workspace access token is a `Secret`, an Entra identity is a `TokenCredential`, and the Windows 365 bearer comes from a `getToken()` function. Where the Hub gets them from (vault, managed identity) is the Hub's concern.

### Option interfaces

`FoundryBrowserOptions` (`src/computer-core/src/backends/foundry-browser/types.ts`):

```ts
type FoundryBrowserAuth =
  | { kind: 'entra'; credential?: TokenCredential; scope?: string } // default DefaultAzureCredential, scope https://mcp.playwright.microsoft.com/.default
  | { kind: 'token'; token: Secret };                               // workspace access token, sent RAW in x-api-key

interface FoundryBrowserOptions {
  id: string;
  workspaceId: string;
  region: string;                      // region of the workspace
  auth: FoundryBrowserAuth;
  secretStoreId?: string;              // preview; x-ms-secret-store-id
  endpoint?: string;                   // override (tests); https unless loopback
  viewport?: { width: number; height: number };   // advisory; the real size comes from the first screenshot
  networkPolicy?: NetworkPolicy;       // Hub-side gate for navigate / tabs-new URLs only
  networkPolicyOptions?: NetworkPolicyEnforcerOptions;
  dialogPolicy?: 'accept' | 'dismiss'; // JavaScript confirm()/prompt(); default accept
  maxScreens?: number;                 // default 8
  requestTimeoutMs?: number;           // default 225 s
  retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  frames?: { defaultFps?: number; maxFps?: number };
  secretNames?: string[];              // names the model may never type itself
  logger?: BackendLogger;
  clientFactory?: PlaywrightMcpClientFactory;     // tests and stubs
}
```

`W365Options` (`src/computer-core/src/backends/w365/types.ts`):

```ts
type W365SessionKind =
  | { kind: 'human'; userObjectId: string }                                        // header user-object-id
  | { kind: 'agentic'; agentUserId: string; getAgentIdentityToken: () => Promise<string> }; // x-ms-authorization-auxiliary + user-object-id

interface W365GatewayOptions {
  url: string;                         // the Computer-Use MCP server on the gateway (gatewayUrlFor(tenantId)); https unless loopback
  startTimeoutMs?: number;             // StartSession deadline; default 45 s
  invalidateToken?: (rejected: string) => void;  // called with a token the gateway refused (401/403); the request is repeated once
}

interface W365Options {
  id: string;
  sessionApiBase?: string;             // W365_SESSION_API; https unless loopback. Required without `gateway`
  poolId?: string;                     // W365_POOL_ID. Required without `gateway`
  gateway?: W365GatewayOptions;        // the gateway route; sessionApiBase, poolId, sessionKind, headers and endpointOverrides are then unused
  getToken: () => Promise<string>;     // bearer; called before every request (gateway route: agentUserTokens(...))
  sessionKind?: W365SessionKind;
  headers?: Record<string, string>;    // extra static headers for Checkout/Checkin
  sessionApiVersion?: string;          // default 2.0
  mcpApiVersion?: string;              // default 1.0
  endpointOverrides?: { computerUrl?: string; computerId?: string; screenshareUrl?: string };
  allowedComputerHosts?: string[];     // hosts besides the session API's registrable domain that may receive bearer tokens
  viewport?: { width: number; height: number };   // advisory until get_screen_size answers
  getEmbedToken?: () => Promise<string>;          // adds status().embed.token
  checkoutTimeoutMs?: number;          // default 45 s (checkout can take 30 s)
  requestTimeoutMs?: number;           // default 60 s
  heartbeatMs?: number;                // default 15 min, at most 20 min (idle eviction is 30 min)
  settleMs?: number;                   // pause after mutating pixel actions; default 400
  pixelsPerNotch?: number;             // default 100
  typeMode?: 'paste' | 'keys';         // default paste
  maxFileBytes?: number;               // default 2 MiB
  deviceReadyTimeoutMs?: number;       // 503 means "device not ready"; default 30 s
  deviceReadyPollMs?: number;          // default 2 s
  retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  frames?: { defaultFps?: number; maxFps?: number };
  maxScreens?: number;                 // default 10
  maxReacquires?: number;              // default 2
  logger?: BackendLogger;
  sessionApiFactory?: (config: SessionApiConfig) => W365SessionApi;   // tests, alternative gateways
  mcpClientFactory?: (config: McpPostConfig) => McpPostClient;        // tests, alternative gateways
}
```

Both loggers receive `(level, message, meta?)`. Messages and metadata never contain tokens, typed text, selectors, URLs of pages or secret values.

## Setup: Azure Playwright Workspaces (`foundry-browser`)

You need an Azure subscription and permission to create resources. Steps marked (portal) are done in the Azure portal.

### 1. Create a workspace (portal)

1. Sign in to the [Azure portal](https://portal.azure.com/), choose **Create a resource**, search for **Playwright Workspaces**, and select **Create**.
2. Choose subscription and resource group, a **Name** (3 to 24 characters: letters, digits and hyphens), and a **Location**.
3. Select **Review + Create**, then **Create**, then **Go to resource**.

The region you pick is the region you must put in `PLAYWRIGHT_REGION`: the MCP endpoint is regional and only works for workspaces of that region. The **Overview** page shows the location and the workspace ID (`PLAYWRIGHT_WORKSPACE_ID`). For infrastructure as code the resource type is `Microsoft.LoadTestService/playwrightWorkspaces`; see the [template reference](https://learn.microsoft.com/azure/templates/microsoft.loadtestservice/2026-11-01-preview/playwrightworkspaces).

The endpoint the back-end builds is:

```text
https://<region>.mcp.playwright.microsoft.com/playwrightworkspaces/<workspace-id>/mcp
```

### 2. Choose how BotDesk authenticates

**Microsoft Entra ID (recommended).** Resource `https://mcp.playwright.microsoft.com`, delegated scope `https://mcp.playwright.microsoft.com/Playwright.Mcp.Tools`. The identity needs an Azure RBAC role on the workspace. The built-in roles are **Playwright Workspace Reader** (read-only; it cannot run on the service), **Contributor** and **Owner**; give the Hub's identity (managed identity or service principal) **Playwright Workspace Contributor** at the workspace scope, the least privileged role that can run on the service ([manage access](https://learn.microsoft.com/azure/app-testing/playwright-workspaces/how-to-manage-workspace-access)). **(unvalidated)**: that the MCP server needs exactly this role to create browser sessions. Use `auth: { kind: 'entra', credential }`; without a credential `DefaultAzureCredential` is used, and the token scope defaults to `https://mcp.playwright.microsoft.com/.default`. **(unvalidated)**: which scope the service accepts from non-interactive callers; set `auth.scope` to the delegated scope if `.default` is refused.

**Workspace access token (compatibility).** Disabled by default and less secure.

1. Open the workspace, **Settings** > **Access Management**, enable **Playwright Service Access Token**.
2. Select **Generate token**, give it a name and an expiration date, and copy it immediately (it cannot be shown again). You need the **Contributor** or **Owner** role to do this.
3. Store it in the Hub's vault and pass it as `auth: { kind: 'token', token: new Secret(value) }`. The back-end sends it raw in the `x-api-key` header (no `Bearer`). The token must belong to the same workspace as the endpoint.

The token acts with the permissions of the user who created it. Treat it like a password; revoke it if it may have been exposed ([manage access tokens](https://learn.microsoft.com/azure/app-testing/playwright-workspaces/how-to-manage-access-tokens)).

### 3. Optional: a secret store for server-side credentials (preview)

A secret store lets BotDesk sign in to a site **without the Hub ever handling the password**: secrets stay in your Azure Key Vault, BotDesk refers to them by name, and the service resolves them just in time with the workspace's managed identity and only on the allowed domain ([secret store](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/capabilities/secret-store)).

1. **Key Vault.** Use a key vault with the Azure RBAC permission model. Create one secret per credential (for example `contoso-username`, `contoso-password`) and copy each **versionless** secret URI (`https://<key-vault-name>.vault.azure.net/secrets/<secret-name>`).
2. **Workspace identity.** Workspace > **Settings** > **Identity**: turn the system-assigned identity **On**, or add a user-assigned identity.
3. **Role.** On the key vault, **Access control (IAM)** > **Add role assignment** > **Key Vault Secrets User**, assigned to that managed identity. You can scope the assignment to individual secrets.
4. **Create the store.** Workspace > **Settings** > **Secret stores** > **Create**. Name it, choose the identity type, then **Add domain** for each site: the **Domain** (for example `portal.contoso.com`; the secret is only entered on pages of that domain), the **Secret name** the agent will use, and the **Secret URI**. A workspace can have up to 100 stores, and a store up to 50 secrets.
5. Copy the **Secret store ID** into `PLAYWRIGHT_SECRET_STORE_ID`. The back-end sends it as the `x-ms-secret-store-id` header when it creates a browser session; secrets are applied at session creation and cannot change while a session runs.

You need the **Contributor** or **Owner** role on the workspace to create stores.

### 4. Foundry connection note

`foundry-browser` connects to the workspace endpoint directly; it does **not** need a Microsoft Foundry project. If you also want Foundry Agent Service agents to use the same workspace, create a project connection to the endpoint: authentication method **Microsoft Entra Agent Identity** with audience `https://mcp.playwright.microsoft.com` (give the project's managed identity a workspace role), or a **Custom keys** connection with a key named `x-api-key` and a workspace access token ([remote MCP server](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp)). Foundry's own browser automation tool is a separate, GA feature ([Foundry browser automation](https://learn.microsoft.com/azure/foundry/agents/how-to/tools/browser-automation)).

### Service facts the back-end relies on

- Streamable HTTP MCP. Browser sessions belong to their creator, calls for one session are processed in order, an idle session is cleaned up after **15 minutes**, a closed or expired session cannot be reopened, and connection loss is terminal. The back-end therefore treats `SessionNotFound`, `SessionClosed` and `SessionExpired` as "screen gone".
- `browser_snapshot` output is cut at 64 KiB; inline screenshots are limited to 768 KiB; `browser_file_upload` accepts 20 files, 10 MiB each and 50 MiB in total; `browser_wait_for` takes `text`, `textGone` or `time` (0 to 180 s).
- After a `dialog-opened` outcome the action must not be repeated; the dialog is answered with `browser_handle_dialog` (the back-end does this according to `dialogPolicy`).
- `browser_run_code` is **never** called, and no public method passes caller-supplied code to `browser_evaluate`.

## Setup: Windows 365 for Agents (`w365-agents`)

Windows 365 for Agents provides non-persistent Cloud PCs from a shared **agent pool**. An agent checks one out for a task and checks it back in; idle sessions are evicted after 30 minutes. The admin side is Microsoft Graph and the Microsoft Intune admin center; the runtime side is the session API plus the per-session MCP endpoint ([overview](https://learn.microsoft.com/windows-365/agents/introduction-windows-365-for-agents), [MCP tool overview](https://learn.microsoft.com/windows-365/agents/mcp-tool-overview)).

### 1. Licenses and billing

A provisioning policy (agents) requires a Microsoft Intune license, an [Agent 365 license](https://learn.microsoft.com/microsoft-agent-365/onboard) in the tenant, and an active [Windows 365 for Agents billing plan](https://learn.microsoft.com/windows-365/agents/billing-w365a) (created in the Microsoft 365 admin center; checkout fails when the agent user is not covered by billing).

### 2. Create the pool

Either of these, both documented:

- **Intune admin center:** **Devices** > **Provision Cloud PCs** > **Provisioning policies (Agents)** > **Create policy**. Choose **Non-persistent**, the pool size, a billing plan, a geography and an image, then add the agent users under **Assignments**. Provisioning takes about 20 to 30 minutes ([provisioning policy](https://learn.microsoft.com/windows-365/agents/create-provisioning-policy-agents)).
- **Microsoft Graph (beta):** `POST https://graph.microsoft.com/beta/deviceManagement/virtualEndpoint/cloudPcPools` with the `#microsoft.graph.cloudPcAgentPool` type and the `CloudPC.ReadWrite.All` permission ([create cloudPcPool](https://learn.microsoft.com/graph/api/virtualendpoint-post-cloudpcpools?view=graph-rest-beta), [cloudPcAgentPool](https://learn.microsoft.com/graph/api/resources/cloudpcagentpool?view=graph-rest-beta)). The documented example body:

```json
{
  "@odata.type": "#microsoft.graph.cloudPcAgentPool",
  "displayName": "Contoso Development Pool",
  "cloudPcConfiguration": {
    "imageId": "microsoftwindowsdesktop_windows-ent-cpc_win11-23h2-ent-cpc-m365",
    "imageType": "gallery",
    "osLocale": "en-US"
  },
  "networkConfiguration": {
    "@odata.type": "#microsoft.graph.cloudPcMicrosoftHostedNetworkConfiguration",
    "geographicLocationType": "usWest",
    "regionGroups": [{ "regionGroup": "usWest", "regions": ["westus2", "westus3"] }]
  },
  "billingConfiguration": { "billingType": "payAsYouGo", "billingPlanId": "00000000-0000-0000-0000-000000000001" },
  "scalingPolicy": { "minimumCount": 2, "maximumCount": 10 },
  "capabilities": { "@odata.type": "#microsoft.graph.cloudPcAgentPoolCapabilityConfiguration", "enableSingleSignOn": true }
}
```

Graph `/beta` APIs can change and are not supported for production use. Pool users are assigned with the pool's `assignments` collection (`#microsoft.graph.cloudPcAgentPoolUserAssignment`); see the resource page.

### 3. Register BotDesk as a caller

The MCP tool overview lists "register trusted partner callers" among the administration tasks, and the session API is called by a *partner application*. **The registration procedure is not published** in the public documentation. **(unvalidated)**: ask the Windows 365 for Agents team or your Microsoft account team how a caller is registered for your tenant, and which token audience and scope the session API expects. The checkout requests an `x-ms-authorization-auxiliary` agent identity token for **agentic** sessions (`sessionKind: { kind: 'agentic', ... }`) or a `user-object-id` for **human** sessions.

For screen sharing the vendor documentation lists the `Computer.See` and `Computer.Control` scopes on the Windows 365 Agents resource application (`90ecec28-f5a6-42b3-9bde-dae1ca98f8b5`), granted with `a365 setup permissions custom` ([screen sharing](https://github.com/microsoft/windows-365-for-agents/blob/main/docs/screen-sharing.md)).

### 4. Find the pool ID and the session API base

`W365_POOL_ID` is the ID of the `cloudPcAgentPool`. When the pool is active, Graph returns a `poolUrl`, "the endpoint URL used to check out and check in agent sessions" (for example `https://westus2.sessionmanagement.regional.cloudinferenceplatform.azure.com/sessions`). **(unvalidated)**: whether `W365_SESSION_API` is that URL's origin or includes its path; the back-end appends `/api/pools/{poolId}/sessions` to the base you give it, so use the origin (without `/sessions`) first.

### 5. Authentication and tokens

`getToken()` supplies the bearer for both the session API and the per-session MCP endpoint, and is called before every request, so cache and refresh inside it. The documented audiences are those of the A365 identity model (the agent-user token for the Computer-Use MCP server); the audience the partner session API itself expects is **not published (unvalidated)**.

The back-end only sends tokens to hosts it trusts: `sessionApiBase` must be https (loopback excepted), and the `computerUrl` returned by Checkout must be https on the session API's registrable domain or match `allowedComputerHosts`.

### 6. Intune

Cloud PCs for Agents are Entra ID-joined and Intune-managed; use the Intune admin center (**Devices** > **All devices**, **Session Usage**) for monitoring and policy ([device management](https://learn.microsoft.com/windows-365/agents/device-management-cloud-pcs-agents)). Device preparation (an Autopilot device preparation policy) can install apps and scripts when Cloud PCs enroll; Python must be present on the image for the file tools.

### Gateway route (Agent 365 Tooling Gateway)

The Copilot Studio tool catalog and the vendor's quick start reach the same tools through the **Agent 365 Tooling Gateway**: the Computer-Use MCP server `mcp_W365ComputerUse` at `https://agent365.svc.cloud.microsoft/agents/tenants/{tenantId}/servers/mcp_W365ComputerUse` (Streamable HTTP, the bearer token of an Entra **agent user**; [tool catalog](https://learn.microsoft.com/microsoft-copilot-studio/mcp-windows-365-agents), [API reference](https://github.com/microsoft/windows-365-for-agents/blob/main/docs/api-reference.md)). It needs no partner registration, which makes it the better documented route for a custom agent. Set `W365_ROUTE=gateway`; the session API stays the default. **Validated live on 2026-12-06 and 2026-12-08**: the Entra setup, the token exchange, the handshake, the three session tools, and real Cloud PC sessions on a pool of one non-persistent Windows 11 Enterprise Cloud PC (the desktop, shell and Edge tools, and the reset after a session). What is still unvalidated is listed at the end of this page.

| | Session API route | Gateway route |
| --- | --- | --- |
| Start | `POST /api/pools/{poolId}/sessions` (idempotent), then the per-session MCP handshake | The MCP handshake, then the `mcp_W365ComputerUse_StartSession` tool (sends `sessionProperties.browserMode`, `chromium` unless `W365_BROWSER_MODE` says otherwise, and no `sessionKind`; returns `sessionId`). It has no idempotency key, so it is repeated only after HTTP 429 or 503 or a "No free W365 sessions" answer (nothing was allocated), never after a timeout or a 5xx |
| Stop | `DELETE /api/sessions/{id}` | The `mcp_W365ComputerUse_EndSession` tool, then the MCP session is closed. When the MCP session is already gone, the session is ended from a new connection |
| Token | A bearer for the session API (audience not published) | The token of an agent user (below) |
| Pool | `W365_POOL_ID` | None: the Cloud PC comes from the pool the agent user is assigned to. `StartSession` also takes `sessionProperties.poolId` for an agent user with several pools; the hub does not send it yet **(unvalidated)** |
| Take-over | The screen-share viewer (`capabilities.takeover` is `embed`) | None: `takeover` is `none` and `status().embed` is unset. The agent's `request_takeover` tool ends the task as blocked, with a report, instead of asking |
| Tools and heartbeat | Desktop, Edge, shell, files; `get_screen_size` after 15 minutes of silence | The same tools, each call carrying the `sessionId` that `StartSession` returned |
| Lost session | `404` on the per-session endpoint: a new Cloud PC is checked out | The tool error "No W365 session found" (the Cloud PC session) or `404` on the MCP session: the new connection first ends the lost session (`EndSession` takes the session ID), then starts a new one |

The desktop and Edge tools have the same names on both routes, so pixel mode, semantic mode and the shell work as on the other route. The file tools need Python on the Cloud PC image (the plain image has none), and secrets and the less common Edge actions are not validated live.

**Identity.** The token is the one of an **agent user**: a user object linked one-to-one to an agent identity, which is created from an agent identity blueprint, and which the pool admits. The hub gets it with the three requests that the Teams agent factory appendix ["Get an Agentic User token yourself"](https://learn.microsoft.com/microsoftteams/platform/concepts/agentic-identity/agent-factory/route-messages) documents (the *multi-instance* protocol), using only its managed identity as the blueprint's credential:

1. **Blueprint token.** `client_id` is the blueprint, `scope` is `api://AzureADTokenExchange/.default`, `fmi_path` is the agent identity, and the client assertion is the hub identity's managed identity token for `api://AzureADTokenExchange` (set up as a federated identity credential on the blueprint).
2. **Agent identity token.** `client_id` is the agent identity, the same scope, and the blueprint token as the client assertion.
3. **Agent user token.** `grant_type=user_fic`, `client_id` is the agent identity, the blueprint token is the client assertion, `user_id` (or `username`) names the agent user, `user_federated_identity_credential` is the agent identity token, and `scope` is `da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All`: the `audience` and `scope` of `mcp_W365ComputerUse` from the Agent 365 discovery endpoint (`GET https://agent365.svc.cloud.microsoft/agents/v2/discoverMCPServers`) and `ToolingManifest.json`, joined the way the Agent 365 SDK joins them. The token's audience is the Windows 365 for Agents MCP application, `scp` is `Tools.ListInvoke.All`, and it is a user token (`idtyp` `user`, `oid` the agent user, `azp` the agent identity). Microsoft's [Entrabot reference implementation](https://microsoft.github.io/entrabot/architecture/identity-and-token-flow/) also sends `requested_token_use=on_behalf_of`; Microsoft Entra ID does not need it (validated), so it is left out. The `scopes_supported` entry of the gateway's protected resource metadata (`{server URL}/.default`) is **not** usable: Entra ID resolves it to the shared Agent 365 Tools application and answers `AADSTS65001` for an agent identity without a grant on that application.

`w365/agent-auth.ts` (`agentUserTokens`) caches the result, refreshes it five minutes before it expires (in the background while the current token is still valid, so no caller waits on Microsoft Entra ID), gives the managed identity credential the same deadline as a token request, shares one exchange between concurrent callers, keeps serving a still-valid token when Microsoft Entra ID is unavailable, drops a token the gateway refused (the gateway client repeats a 401 or 403 once with a fresh token), reports failures with the `AADSTS` code, the reason and the correlation ID, and never logs or returns a token. A delegated grant must authorize the agent identity to act as the agent user for that scope (`scripts/w365-agent-setup.ps1` creates it; the Agent 365 CLI does it with `a365 setup permissions mcp`).

Microsoft recommends its SDKs (Microsoft.Identity.Web, the Entra ID Auth SDK sidecar) over hand-built token requests. The hub is Node.js and the appendix documents these requests for self-implementers, so this module implements them; `W365Options.getToken` takes any provider, so one backed by the sidecar can replace it. A single-instance blueprint (its client ID equals the agent identity's) uses a different request and is refused. The hub is for the public cloud only.

**Setup.** `scripts/w365-agent-setup.ps1` creates the agent identity blueprint, the federated credential for `id-hub`, the blueprint's service principal and permission, the agent identity, the agent user and the delegated grant in one idempotent run (validated live); the other tenant-level steps (the Cloud PC pool and the spending policy, which cost money, the `azd env` settings and how to read the errors) are in [`docs/INFRA.md` section 10](INFRA.md#10-tenant-level-setup-documentation-only-not-provisioned-by-azd).

**How the route behaves**

- One MCP connection per session. After a connection closes the client never reconnects by itself: the computer re-acquires instead (a new connection and a new `StartSession`). A lost connection cannot end its own session, so the new one ends the lost session first (`EndSession` takes the session ID), and `stop()` does the same from a new connection when its own is gone.
- `StartSession` returns the session ID in structured content, in a JSON text part, or as the first UUID of a text part; without one the start fails (a session whose ID is unknown cannot be ended). Live, it answers one JSON text part (`message`, `sessionId`, `createdAt`, `lastUsedAt`, `environment`, `screenShareUrl`, `mcpProtocolVersion`, `instruction`) and a `CorrelationId` part, takes no `sessionKind`, and returned in about 2 seconds from the always-available Cloud PC. The `screenShareUrl` is not used, because the take-over viewer needs a token for the vendor's viewer application.
- Failures are reported without request bodies or tokens: 401 and 403 are `unauthorized` and `forbidden` inside the adapter, 404 at connect says that the gateway does not know the server, 429 is rate limiting, a deadline is `timeout`, and a refused call carries the service's reason. The hub reports a refused credential on this route as `computer_unavailable` (HTTP 503), never as 401 or 403, because these are the hub's own credentials and the web app reads a 401 as "signed out".
- The gateway reports tool failures as ordinary results with `isError` (HTTP 200), wrapped as `Error: Error executing tool: Error (-32000): <reason>` plus a `CorrelationId:` line. The computer keeps the reason and the correlation ID. With no Cloud PC pool for the agent user, `StartSession` answers "Failed to start W365 session. Try again or contact support with the correlation ID." (live); the computer adds a hint to check the pool assignment and the spending policy.
- Every **successful** result ends with one more text part that holds only `CorrelationId: <id>, TimeStamp: <time>`, after the tool's own part (live). Joined with a JSON result it is no longer JSON: the first live run returned shell results as raw JSON text and failed the Edge snapshot ("The browser returned no snapshot"). `GatewayMcpClient` therefore drops that part from successful results (`withoutCorrelationPart`); a failure keeps it, because its first part already names the id.
- Every remote tool call carries the `sessionId` that `StartSession` returned, and `bindGatewaySession` adds it (as `sessionId`, or under the name a listed tool's schema declares). Live, a call without it is answered, as a result with `isError`, "W365 remote tools require a string 'sessionId' argument. Call mcp_W365ComputerUse_StartSession first, then pass its sessionId on every remote W365 tool call." The id, not the connection, ties a call to the Cloud PC: a call over a second MCP connection with the same `sessionId` reached the same browser (live). Whether two sessions of one agent user stay separate (a pool of one cannot show it) is **not checked**, so the hub runs one computer at a time on this route and refuses a second (`W365_GATEWAY_MAX_COMPUTERS`, default 1). A slot is given back when the computer stops, fails to start or reports an error, and a computer that recovers by itself takes one again. The limit is per hub process (the hub runs one replica) and best effort: a session that could not be ended lives until the 30-minute eviction.
- **Capacity.** A Cloud PC is reset after every session (the pool is non-persistent), and the pool answers a start with "No free W365 sessions are currently available. Contact your IT administrator to increase session capacity." while every Cloud PC is in use or being reset. With a pool of **one** that took about **20 minutes** after each session (live, three times: 04:12Z to 04:32Z, 05:28Z to 05:47Z, 06:10Z to 06:30Z), and a session that was never ended added the 30-minute eviction to that. The computer classes the answer as `unavailable` (nothing was allocated), repeats the start briefly, and then fails with a hint to add Cloud PCs. Size the pool for the tasks that run at once plus the Cloud PCs that are being reset.
- A session the gateway does not know (never started, ended, or evicted) answers the tool error "No W365 session found" (live, for an unknown ID). The computer treats it as a lost session and re-acquires; `EndSession` for such a session counts as done. A lost MCP session answers HTTP `404`, as documented for the per-session endpoint, and is handled the same way. A new connection can neither list nor end a session it did not start (`GetSessionDetails` and `EndSession` need the ID), so a process that dies without `EndSession` holds its Cloud PC until the 30-minute eviction.
- `tools/list` names only the three session tools, **before and after** `StartSession` (live). The Cloud PC tools are not listed, yet they are callable by name. The computer therefore filters the session tools out of the catalog, which leaves it unknown: the documented tool names and the parameter spellings that were checked live are used (below), and a catalog without `take_screenshot` is logged as a warning only when the gateway does list Cloud PC tools. The parameter names that the two documentation sources spell differently resolve to the GitHub catalog's: `scroll` takes `scrollX` and `scrollY` in notches (it **ignores** `deltaX` and `deltaY` without an error and answers "Scrolled (0,0)", which is why the computer sends `scrollX` and `scrollY` when no schema is listed), `browser_list_tabs` returns `tabId` strings, and `browser_snapshot` returns the flat `{snapshotId, nodeCount, nodes: [{ref, role, name}]}` layout.
- **Edge.** Edge starts with the first `browser_*` call. A session started without a browser mode failed its first Edge calls for about three minutes ("Invalid JSON response from remote MCP server", an empty answer after 30 s, or a 500) before every tool worked. With `browserMode: chromium` (the computer's default) the first call took about 12 s and failed once ("Navigate: Navigating frame was detached"), and the Edge tools worked from the second call on (about 30 s after the session started). The computer retries those start-up errors of the first Edge call for up to 4 minutes (`edgeWarmupMs`), but never after an Edge tool has answered, and says "Edge on the Cloud PC did not start in time" when the time runs out. `browser_get_page_state` needs its `fields` argument (without it: "An error occurred invoking 'browser_get_page_state'"); the computer always sends it.
- **Shell and Python.** `execute_shell_command` answers `{stdout, stderr, exitCode, success, timedOut, resourceLimitsApplied}` and refuses with exit code -1 in `stderr`: "Command 'start' is not in the whitelist.", "Dangerous pattern: Windows %VARIABLE% expansion is not allowed." (the computer turns both into `policy_denied`). The commands run as `azuread\botdeskcomputeragent` (the agent user's profile). The plain Windows 11 Enterprise image has **no Python**: `execute_python_code` answers `success: false` with "Python is not installed or could not be found on this system." (and, now and then, an HTTP 403), so the file tools fail until Python is added; the computer says so ("Python is not installed on the Cloud PC, and the file tools need it").

### Service facts the back-end relies on

- **Checkout** `POST /api/pools/{poolId}/sessions?api-version=2.0` returns `sessionId`, `status` (for example `Succeeded`), `computerUrl`, `screenshareUrl` and `connectivityUrl`. `x-ms-sessionId` (a UUID v4) is the idempotency key, so a retry never allocates a second device; it can take 30 s, so the client deadline is 45 s.
- **Checkin** `DELETE /api/sessions/{sessionId}?api-version=2.0` with `x-ms-sessionId` set to the same ID; `204` means accepted. `stop()` always attempts it and only logs a failure.
- **MCP** `POST {computerUrl}/mcp?api-version=1.0` with `x-ms-computerId`; one JSON-RPC message per POST. `initialize`, then the `notifications/initialized` notification, then `tools/list` or `tools/call`. HTTP `503` means the device is not ready (retried for about 30 s); `404` means the session is gone, and the back-end checks out a new Cloud PC.
- Idle sessions are evicted after 30 minutes. `get_screen_size` is the documented lightweight heartbeat; it is sent after 15 minutes of silence by default (at most 20).
- Requests are limited to about 30 s and 4 MB, and shell stdout and stderr to 32 KB.
- Parameter names that the documentation sources spell differently (`deltaX`/`deltaY` versus `scrollX`/`scrollY`, `tabIndex` versus `tabId`, `selector` versus `query`) are resolved from the live `tools/list`.

## Using the back-ends in code

```ts
import { Secret } from '@botdesk/shared';
import { FoundryBrowserComputer, W365Computer } from './backends'; // once the package barrel re-exports them

const browser = new FoundryBrowserComputer({
  id: 'u1-foundry',
  workspaceId: process.env.PLAYWRIGHT_WORKSPACE_ID!,
  region: process.env.PLAYWRIGHT_REGION!,
  auth: { kind: 'entra' },                       // or { kind: 'token', token: new Secret(accessToken) }
  ...(process.env.PLAYWRIGHT_SECRET_STORE_ID ? { secretStoreId: process.env.PLAYWRIGHT_SECRET_STORE_ID } : {}),
});

const cloudPc = new W365Computer({
  id: 'u1-w365',
  sessionApiBase: process.env.W365_SESSION_API!,
  poolId: process.env.W365_POOL_ID!,
  getToken: async () => (await credential.getToken(SESSION_API_SCOPE)).token, // scope: see the unvalidated list
  sessionKind: { kind: 'human', userObjectId },
});

// The gateway route: no pool and no session API. The agent user's token comes from agentUserTokens.
const tokens = agentUserTokens({
  tenantId,
  blueprintId: process.env.W365_BLUEPRINT_ID!,
  agentIdentityId: process.env.W365_AGENT_IDENTITY_ID!,
  agentUser: process.env.W365_AGENT_USER!,
  scope: process.env.W365_TOKEN_SCOPE ?? GATEWAY_TOKEN_SCOPE,
  getAssertion: async () => (await credential.getToken(TOKEN_EXCHANGE_SCOPE)).token, // the hub's managed identity
});
const gatewayCloudPc = new W365Computer({
  id: 'u1-w365-gateway',
  gateway: { url: gatewayUrlFor(tenantId), invalidateToken: (rejected) => tokens.invalidate(rejected) },
  getToken: tokens,
});
```

The embedded live views are read from `status().embed`. For Windows 365 the vendor viewer needs the `computerUrl` and bearer token as well (`new ScreenShareViewer({ container, baseUrl: computerUrl, computerId })`, then `connect(bearer)`); `W365Computer.getSessionInfo()` returns `{ sessionId, computerUrl, computerId, screenshareUrl }` for that (the gateway route has none of the last three, only the `sessionId`), and the optional `getEmbedToken` option puts a token in `status().embed.token`. The `ComputerStatus.embed` type has no `computerUrl` field; see the contract notes in the build report.

## How each back-end behaves

### `FoundryBrowserComputer`

- `openScreen` creates a browser session (`create_browser_session`, which returns `browserSessionId` and optionally `liveViewUrl`); `closeScreen` calls `close_browser_session`; `stop()` closes every session. The secret store header applies at session creation.
- `snapshot()` is `browser_snapshot` with the `[ref=...]` tokens kept; the 64 KiB truncation is honored. Values of fields that look sensitive (or that the Hub marked after filling a secret) are redacted by a Hub-side probe before the snapshot leaves the back-end.
- `semantic()` maps every `SemanticAction`: `navigate` and `back`, `click` (with `doubleClick` and `button`), `type` (with `submit`), `press_key`, `select`, `hover`, `wait_for`, `tabs` and `upload`. A timed-out click is **not** retried blindly: the service documents that the click may have happened.
- `extract()` reads the page with `browser_snapshot` text plus a Hub-authored `browser_evaluate` of `document.body.innerText` and the links. This is Hub-side only and is never exposed to a model.
- `fillSecret()`:
  1. **Domain binding first.** The registrable domain of the tab *and* of the document that owns the target element (an iframe can differ) must be in `allowedDomains`; otherwise `{ ok: false, reason: 'domain_mismatch', origin }` and nothing is typed.
  2. `kind: 'password'` is typed only into `input[type=password]`, checked with a Hub-side probe, otherwise `not_password_field`.
  3. With `secretName` (and a configured secret store) the Hub types only the secret **name** as the `text` of `browser_type`; the workspace resolves it and enters the value, so the Hub never calls `Secret.reveal()`. The documentation says the agent "refers to a credential only by its secret name" but does not define the typing syntax, so this is **(unvalidated)**; afterwards a probe verifies the field does *not* literally contain the name, which would mean the store did not substitute it, and the call then fails closed.
  4. Without `secretName`, `req.value.reveal()` is typed with `browser_type` over TLS: the value then transits to the managed browser.
  5. The value never appears in an error, a log, an event or a return value; every failure maps to a fixed message.
- Retries with backoff for transient errors; an action whose effect is unknown is not repeated. A lost session closes the screen and emits `screen-closed`.
- `networkPolicy` only checks URLs passed to `navigate` and `tabs new` from the Hub. The remote browser's redirects and sub-requests are not inspected; use the workspace's own network controls for real egress control.

### `W365Computer`

- `start()` is Checkout (retried with the same idempotency key) plus the MCP handshake and `tools/list`; `stop()` is Checkin. A background heartbeat keeps the session alive. On the [gateway route](#gateway-route-agent-365-tooling-gateway) `start()` is the MCP handshake plus `StartSession`, and `stop()` is `EndSession` plus closing the MCP session.
- Pixel mode: `screenshot()` is `take_screenshot` (PNG; a JPEG request is answered with PNG and the frame reports its real type). `act()` maps `click`, `double_click`, `move`, `drag` (first to last point), `scroll`, `type`, `keypress` and `wait`, stops at the first failure and pauses `settleMs` after mutating actions. Scrolls convert pixels to wheel notches (`pixelsPerNotch`, at least one notch) and are split so no call exceeds the documented range of -20 to 20. Key names are normalized to the tool's lowercase spelling (`Control` to `ctrl`, `Escape` to `esc`). Modifier keys on clicks are refused; points inside the 5 px corner failsafe zone are refused.
- Semantic mode uses the Edge DOM and accessibility tools: `browser_snapshot` with `browser_click_ref`, `browser_type_ref`, `browser_hover_ref`, `browser_keypress_ref`, tabs, `browser_select_option` (CSS selector only) and `browser_set_file_input_ref` (uploads are first written to `%TEMP%` on the Cloud PC). `pageInfo` uses `browser_get_page_state`, or `browser_get_url` and `browser_get_title`.
- `exec()` uses `execute_shell_command`. The service checks every command against an allow list (`git`, `npm`, `dotnet`, `python`, `cargo`, `node`, `pip`, `dir`, `mkdir`, `del`, `copy`, `move`, `robocopy`, `findstr`, `where`, `type`, `notepad`) and blocks dangerous patterns: shell metacharacters (`|`, `;`, `&`, `<`, `>`), `%VAR%` expansion, interpreter eval flags (`python -c`, `node -e`), `git config --global`, `npm -g`, path-prefixed executables, `rm -rf`, `sudo`, and disk or system commands. Stdout and stderr are cut at 32 KB each. Environment variables cannot be set, and the timeout is clamped to 30 s. A refused command is a `policy_denied` error; use Python (`execute_python_code`, which has its own 30 s and 512 MB limits) for anything else. `readFile`, `writeFile` and `listFiles` use Hub-authored Python scripts in chunks that stay within the 32 KB stdout and 262,144-character code limits; relative paths resolve in `~/botdesk` and `..` is rejected.
- `fillSecret()` follows the same order: address from `browser_get_url` and domain check first, password-field check with a Hub-side `browser_eval_js` probe, a Hub-side expression that empties the field (the documentation of `browser_type` does not say whether it replaces or appends), then `browser_type` on a temporarily tagged element, so the value goes into exactly the element that was verified. It never uses `type_text` (which can paste through the clipboard) and ignores `secretName` (`serverSideSecrets` is false). `clearFirst: false` is only honored when the live `browser_type` schema declares a `clear` parameter; otherwise it is refused.
- JavaScript dialogs are not handled: the catalog offers `browser_handle_dialog`, but this back-end does not call it yet, so a page blocked by a dialog fails its actions until a human (through the screen-share viewer) answers it.
- A `404` re-acquires: observations are retried on the new Cloud PC; an action is **not** replayed (its target is gone) and reports that the desktop was reset. Snapshots and the Edge address are forgotten. After `maxReacquires` losses in a row the back-end gives up.

## Security notes: what leaves the Hub

**To Azure Playwright Workspaces (`foundry-browser`)**

- Credentials: an Entra bearer token on every request, or the workspace access token in `x-api-key`.
- Everything the agent does: URLs, typed text, selected values, uploaded files (base64). Everything the browser shows comes back: page snapshots, screenshots, extracted text.
- **Secrets, value path:** a password typed without `secretName` is sent over TLS to the managed browser. Prefer the secret store, where only the name travels and Key Vault releases the value to the service on the allowed domain.
- After a value is entered into a page, scripts on that page and developer tools can read it ([secret store caution](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/capabilities/secret-store)). Only fill secrets on sites you trust; domain binding enforces the domain, not the trustworthiness of the page.
- The live view URL grants a view of the session: treat it like a credential. **(unvalidated)**: how long it stays valid.
- A workspace access token inherits the creator's permissions; a Foundry project connection holding one is a shared secret.

**To Windows 365 for Agents (`w365-agents`)**

- Bearer tokens (session API and MCP), and for agentic sessions the agent identity token. Tokens are only sent to the session API and to a `computerUrl` on a trusted host.
- Full-desktop screenshots, every typed character (paste mode puts text on the Cloud PC's clipboard), shell commands and their output, and file contents. The 5 px corner failsafe and the shell allow-list are enforced by the service.
- **Secrets:** the value is sent in one `browser_type` call over TLS and then lives in the Cloud PC's browser. There is no server-side store.
- Cloud PCs for Agents are non-persistent: anything stored on them is lost at check-in, so copy results out first. The Hub always attempts Checkin; an unreleased session is evicted after 30 minutes and billed until then.
- Human supervision uses the vendor viewer (WebRTC) with a bearer token; keep `getEmbedToken` tokens short-lived and out of logs.
- Gateway route: the agent user's token goes only to the gateway URL (https is required, loopback excepted for tests, and redirects are refused). The managed identity token that serves as the blueprint's credential goes only to the Microsoft Entra ID token endpoint. Tokens are never logged, never appear in errors, and an `AADSTS` message is cut at the trace ID. The gateway sees everything the agent does on the Cloud PC, as the session API does. There is no screen-share viewer, so no viewer token exists.

## Preview and GA status

| Item | Status | Source |
| --- | --- | --- |
| Playwright Workspaces remote MCP server | The Learn page carries no preview notice. | [remote MCP](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp) |
| Playwright Workspaces **secret store** | **Preview** (the page says so and links the Azure preview terms). | [secret store](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/capabilities/secret-store) |
| Workspace access tokens | Supported, but disabled by default and less secure than Entra. | [remote MCP](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp) |
| Foundry browser automation tool (not used by BotDesk) | GA | [Foundry](https://learn.microsoft.com/azure/foundry/agents/how-to/tools/browser-automation) |
| Windows 365 for Agents | Described as generally available in the vendor repository. | [GitHub](https://github.com/microsoft/windows-365-for-agents) |
| Agent 365 (Tooling Gateway, Agent 365 CLI) | Generally available for commercial customers since May 2026 (Microsoft 365 E7 or a standalone license). | [Security blog](https://www.microsoft.com/en-us/security/blog/2026/05/01/microsoft-agent-365-now-generally-available-expands-capabilities-and-integrations/) |
| Microsoft Entra Agent ID (blueprints, agent identities, agent users) | Generally available. The admin center wizard for blueprints and identities is marked preview, and single-instance blueprints are preview. | [What's new](https://learn.microsoft.com/entra/agent-id/whats-new-agent-id) |
| `mcp_W365ComputerUse` on the gateway | The Learn page carries no preview notice. | [Copilot Studio MCP catalog](https://learn.microsoft.com/microsoft-copilot-studio/mcp-windows-365-agents) |
| Microsoft Graph `cloudPcAgentPool` and `cloudPcPools` APIs | **Beta** (`/beta`, subject to change, not supported for production). | [Graph](https://learn.microsoft.com/graph/api/virtualendpoint-post-cloudpcpools?view=graph-rest-beta) |
| Copilot Studio computer use with a Cloud PC pool | **Preview** | [Windows 365 for Agents overview](https://learn.microsoft.com/windows-365/agents/introduction-windows-365-for-agents) |
| Screen-share SDK | Distributed from a CDN (`screenshare-embed.js`); no version pin is documented. | [MCP tool overview](https://learn.microsoft.com/windows-365/agents/mcp-tool-overview) |

## Tests

```powershell
npx vitest run src/computer-core/src/backends
npx eslint src/computer-core/src/backends
npx tsc -p src/computer-core/tsconfig.json --noEmit
```

- `foundry-browser/fake-server.ts` is an in-process fake Playwright Workspaces MCP server (MCP SDK `McpServer` with the Streamable HTTP transport on an ephemeral loopback port) with a small page model: refs, navigation, tabs, a login form, an iframe with a foreign-origin password field, dialogs, and a secret store keyed by `x-ms-secret-store-id` that injects values only on allowed domains. It records every request, so tests can prove what was **not** sent (for example that nothing is sent after a domain mismatch, and that no secret value appears in any request when the secret-name path is used).
- `w365/fake-server.ts` and `w365/fake-desktop.ts` are an in-process fake Session API and MCP-over-POST server (`node:http`) with a fake desktop, in-memory file system, shell and Edge page model. They cover the auth headers, checkout idempotency and retries, the handshake order, `503` readiness, heartbeat, `404` re-acquire, every pixel action, semantic actions, shell and file operations, domain-mismatch refusal, embed information and checkin on stop.
- `w365/fake-gateway.ts` is an in-process fake of the Agent 365 Tooling Gateway's Computer-Use MCP server in front of the same fake Cloud PC: Streamable HTTP with `Mcp-Session-Id` (or stateless), JSON or server-sent-event answers, `StartSession`, `EndSession` and `GetSessionDetails`, the protected resource metadata, a 401 with `WWW-Authenticate`, and injected HTTP failures. `FakeW365Service` mounts it (`fake.gateway`, `fake.gatewayUrl`); `w365.gateway.test.ts` covers the start and stop sequence, the bearer token on every request, the failure mapping, the re-acquire rules and the refused-token retry. `agent-auth.test.ts` runs the token provider against a fake Microsoft Entra ID token endpoint that records the form of every request, so the exact parameters of the three requests are asserted.
- The Hub-authored page scripts of both back-ends also run in **real Chromium** (`page-functions.dom.test.ts`, `page-scripts.dom.test.ts`; skipped when no browser is installed), and the Python file scripts run under a **real Python** when one is on `PATH` (`w365.files.test.ts`; skipped otherwise). This validates that code against a real DOM and interpreter; it does not validate the vendor services.
- The fakes are exported from each folder's `testing.ts`, not from the production barrel.

## Unvalidated assumptions

Nothing below could be checked without a live service. Each is also marked `(unvalidated)` in the code.

**Playwright Workspaces (`foundry-browser`)**

1. The Entra token scope accepted for non-interactive callers (`.default` of the resource versus the delegated `Playwright.Mcp.Tools` scope); configurable with `auth.scope`.
2. The layout of tool results, which the documentation does not define: the snapshot text and its truncation marker, the tabs list, the `browser_evaluate` result, the encoding of errors (code, safe message, `retryable`, correlation ID inside the MCP result), the session-created result (`browserSessionId`, `liveViewUrl`) and the `dialog-opened` outcome. The parsers are tolerant, and the fake can produce several layouts.
3. The exact mechanism for entering a secret by name (see the `fillSecret` notes above) and the assumption that a field still holding the literal name means the store did not substitute it.
4. The format of snapshot refs (a lenient pattern is used), whether the server keeps MCP session state (the back-end does not depend on it), and the parameter shapes of tools beyond those on the Learn page (for example `browser_file_upload` file entries).
5. That `browser_evaluate` accepts a function declaration with a leading block comment, and how it represents the result.
6. How live view URLs behave (lifetime, embedding in an iframe).

**Windows 365 for Agents (`w365-agents`)**

1. The token audience and scope of the partner session API, how a trusted partner caller is registered, and whether `W365_SESSION_API` is the origin of the pool's `poolUrl`.
2. Checkout details beyond the documented fields: the set of `status` values, the exact `x-ms-authorization-auxiliary` value format (a `Bearer ` prefix is added when missing), and what a repeated idempotent checkout returns.
3. Key names beyond the documented examples (`ctrl`, `alt`, `tab`, `shift`, `s` are shown in the catalog; the rest of the lowercase table follows the same convention), and `usePaste` defaults (Learn: type; GitHub: paste; `typeMode` decides).
4. The result layouts the documentation leaves open: `browser_snapshot` (the Learn page only says "a JSON object containing the accessibility snapshot and ref IDs"; the flat `nodes` list with a `snapshotId` from the GitHub catalog is parsed, nested trees too), and how a *refused* shell command is reported (an MCP error or a JSON result with `success: false`; both are handled). `get_screen_size` (`{width, height}`), `browser_list_tabs` (`[{index, title, url}]`, no active flag, so the active tab is found by matching the URL), `browser_get_page_state` and the shell result (`{stdout, stderr, exitCode, success, timedOut, resourceLimitsApplied}`) are documented.
5. That Python is installed on the Cloud PC image (the plain Windows 11 Enterprise image that the gateway route was tested on has none) and the sandbox allows the file access the scripts use.
6. That the MCP endpoint answers plain JSON (a single SSE event is tolerated), and that `503` always means "device not ready".
7. The default heartbeat (15 minutes; the documented eviction is 30), and the screen-share token flow (`getEmbedToken`, and the `computerUrl` the viewer needs).
8. That the parameter spellings reported by the live `tools/list` are what the tools accept; the back-end adapts to `tools/list` and falls back to the Learn catalog names when it cannot be read.

**Windows 365 for Agents through the gateway (`W365_ROUTE=gateway`)**

*Validated live on 2026-12-06 and 2026-12-08*, with the setup script, the adapter's own `agentUserTokens` and `GatewayMcpClient`, and finally the whole `W365Computer` (default options) on a pool of one non-persistent Windows 11 Enterprise Cloud PC (1920x1080):

1. Microsoft Graph, called with the signed-in administrator's Azure CLI token, creates the blueprint, the federated credential, the blueprint's service principal, the `AgentIdUser.ReadWrite.IdentityParentedBy` grant, the agent identity (the blueprint needed no other Graph role), the agent user (`botdesk-agent@<domain>`) and the delegated grant `Tools.ListInvoke.All` on the Windows 365 for Agents MCP application.
2. The three-request token exchange works, with `scope` `da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All` (or `.../.default`) and without `requested_token_use`. The scope from the protected resource metadata does not (see Identity above). **Not exercised: the managed identity as the blueprint's credential**: the live runs used a temporary blueprint client secret for the first request, because a managed identity token exists only inside Azure.
3. The gateway accepts the token: `initialize` answers 200 with an `Mcp-Session-Id` (server `Microsoft.MCPPlatform.WebApi`), `notifications/initialized` 202, the optional server stream (`GET`) 405, and `tools/list` the three session tools only (before and after `StartSession`). `StartSession` takes the optional `sessionKind` (`local`, `human`, `agentic`) and `sessionProperties` (`displayWidth`, `displayHeight`, `browserMode` `chromium` or `legacy`, `mcpProtocolVersion` `1.0` or `2.0`, `poolId`); `EndSession` and `GetSessionDetails` take `sessionId`. `EndSession` answers `{message, sessionId, duration}`, and `GetSessionDetails` the session's `createdAt`, `lastUsedAt`, `environment`, `screenShareUrl` and `mcpProtocolVersion`.
4. Errors are tool results with `isError` and HTTP 200: an unknown session says "No W365 session found" (`EndSession`: "It may already be ended or expired."), `StartSession` without a pool for the agent user says "Failed to start W365 session." with a correlation ID, and a pool without a free Cloud PC says "No free W365 sessions are currently available." Every successful result ends with a part that only carries the correlation ID.
5. A started session: `StartSession`, with and without `sessionProperties.browserMode: 'chromium'`, returned a session from the always-available Cloud PC (about 2 seconds without the property). The adapter then ran `get_screen_size` and `take_screenshot` (image/png, 1920x1080, about 2.2 MB), `move_mouse` and `click` (a click on the Start button opened Start), `type_text` (the text arrived in the Start search box), `press_keys` (the Windows key and Escape), `drag_mouse` (it selected 540 characters of a page), `scroll` with `scrollY` (3 notches moved the page by 300 px; `deltaY` did nothing), `execute_shell_command` (results, refusals and the agent user's profile), the Edge tools in `chromium` mode (navigate, page state, tabs, snapshot, `browser_eval_js`, a click by ref that followed the link, page extraction) and `EndSession`.
6. The Cloud PC is reset after every session, and the next start is refused for about 20 minutes with a pool of one (three measurements, 19 to 20 minutes). A session that was never ended freed its Cloud PC about 55 minutes after its last call, which fits the documented 30-minute idle eviction plus the reset. A call over a second MCP connection with the same `sessionId` reached the same browser.
7. The plain Windows 11 Enterprise image has no Python (`execute_python_code`: "Python is not installed or could not be found on this system."), so the file tools fail with a clear message until it is added.

*Not validated*:

1. The managed identity as the blueprint's credential: it is the hub's real credential path and was never exercised (item 2 above).
2. Whether one agent user can hold several sessions without sharing a Cloud PC (a pool of one cannot show it), and which pool serves a session when the user has several (`sessionProperties.poolId`, with `sessionKind`, would pick one). Until that is checked the hub runs one gateway computer at a time (`W365_GATEWAY_MAX_COMPUTERS`).
3. What a lost session looks like once a session existed (only the text for an unknown ID was seen), and the idle timeout itself (documented: 30 minutes; the reset after it was measured, not the timeout).
4. The file tools on a Cloud PC that has Python (the scripts ran against the fakes and a local Python only), and the Edge actions that were not exercised: typing into fields, secrets, selecting options, uploads, dialogs and tabs.
5. `displayWidth` and `displayHeight` (the Cloud PC is 1920x1080 by default), `mcpProtocolVersion` `2.0`, the single-instance blueprint protocol (refused) and sovereign clouds (public cloud only).
6. That the hand-built token exchange behaves like Microsoft's SDKs, which Microsoft recommends instead.

## Sources

Everything above was checked against these pages (all accessed while building this):

- Playwright Workspaces: [remote MCP server](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/how-to-playwright-workspaces-remote-mcp), [quickstart: automate browser tasks with the remote MCP server](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/quickstart-automate-browser-tasks-remote-mcp), [secret store](https://learn.microsoft.com/azure/app-testing/playwright-cloud-browsers/capabilities/secret-store), [create a workspace](https://learn.microsoft.com/azure/app-testing/playwright-workspaces/quickstart-run-end-to-end-tests#create-a-workspace), [manage access](https://learn.microsoft.com/azure/app-testing/playwright-workspaces/how-to-manage-workspace-access), [access tokens](https://learn.microsoft.com/azure/app-testing/playwright-workspaces/how-to-manage-access-tokens), [ARM template reference](https://learn.microsoft.com/azure/templates/microsoft.loadtestservice/2026-11-01-preview/playwrightworkspaces), [Foundry browser automation](https://learn.microsoft.com/azure/foundry/agents/how-to/tools/browser-automation).
- Windows 365 for Agents: [MCP tool overview](https://learn.microsoft.com/windows-365/agents/mcp-tool-overview), [agent session lifecycle](https://learn.microsoft.com/windows-365/agents/agent-session-lifecycle), [Cloud PC agent pools](https://learn.microsoft.com/windows-365/agents/cloud-pc-agent-pools), [introduction](https://learn.microsoft.com/windows-365/agents/introduction-windows-365-for-agents), [create a provisioning policy](https://learn.microsoft.com/windows-365/agents/create-provisioning-policy-agents), [billing](https://learn.microsoft.com/windows-365/agents/billing-w365a), [Copilot Studio MCP tool catalog](https://learn.microsoft.com/microsoft-copilot-studio/mcp-windows-365-agents), [Graph: create cloudPcPool](https://learn.microsoft.com/graph/api/virtualendpoint-post-cloudpcpools?view=graph-rest-beta), [Graph: cloudPcAgentPool](https://learn.microsoft.com/graph/api/resources/cloudpcagentpool?view=graph-rest-beta), and the vendor repository [microsoft/windows-365-for-agents](https://github.com/microsoft/windows-365-for-agents) (README, `docs/mcp-tools.md`, `docs/screen-sharing.md`, `docs/api-reference.md`, `docs/faq.md`).
- The gateway route: [Agent 365 tooling](https://learn.microsoft.com/microsoft-agent-365/developer/tooling) (`a365 develop add-mcp-servers`, `a365 setup permissions mcp`, `ToolingManifest.json`, the one-time service principal script), the Agent 365 source for the scope of a server (`resolveTokenScopeForServer` in [microsoft/Agent365-nodejs](https://github.com/microsoft/Agent365-nodejs)) and the `agent365.svc.cloud.microsoft/agents/v2/discoverMCPServers` endpoint that the Agent 365 CLI reads, [agent users](https://learn.microsoft.com/entra/agent-id/agent-user-oauth-flow), [choose an authentication protocol for an agent](https://learn.microsoft.com/entra/agent-id/agent-oauth-protocols), [agent autonomous app OAuth flow](https://learn.microsoft.com/entra/agent-id/agent-autonomous-app-oauth-flow), [create an agent identity blueprint](https://learn.microsoft.com/entra/agent-id/create-blueprint) (the managed identity federated credential), [create agent identities](https://learn.microsoft.com/entra/agent-id/create-delete-agent-identities), [create an agent user](https://learn.microsoft.com/entra/agent-id/create-delete-agent-user-account), the Teams agent factory appendix [Get an Agentic User token yourself](https://learn.microsoft.com/microsoftteams/platform/concepts/agentic-identity/agent-factory/route-messages), and Microsoft's [Entrabot identity and token flow](https://microsoft.github.io/entrabot/architecture/identity-and-token-flow/).

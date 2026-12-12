// BotDesk on Azure: Container Apps hub + ACA Sandboxes / dynamic sessions computers + Cosmos DB, Key Vault, Storage,
// ACR, monitoring. Reuses an existing Foundry account (adds RBAC only). See docs/INFRA.md.
targetScope = 'subscription'

// ---- Core --------------------------------------------------------------------------------------------------------
@minLength(1)
@maxLength(64)
@description('azd environment name (AZURE_ENV_NAME). Drives the resource group name and the unique resource token.')
param environmentName string

@minLength(1)
@description('Primary Azure region (AZURE_LOCATION). eastus is validated for Sandboxes, session pools, Playwright Workspaces and the gpt-6-luna deployment.')
param location string

@description('Region for Cosmos DB (COSMOS_LOCATION); empty uses the primary region. A subscription can lack Cosmos DB access in a region (see isSubscriptionRegionAccessAllowedForRegular in `az cosmosdb locations list`). The data-plane endpoint is global, so the hub works across regions.')
param cosmosLocation string = ''
@description('Object ID of the identity running azd (AZURE_PRINCIPAL_ID). Gets Key Vault Secrets Officer so the postprovision hook can store secrets. Empty skips the assignment.')
param principalId string = ''

@allowed([
  'User'
  'ServicePrincipal'
  'Group'
])
@description('Type of principalId. Use ServicePrincipal when azd runs in CI with a service principal.')
param principalType string = 'User'

// ---- Foundry (reused, not created) -------------------------------------------------------------------------------
@description('Resource group of the existing Foundry (Azure AI Services) account. It must be in this subscription.')
param existingFoundryResourceGroup string

@description('Name of the existing Foundry account that hosts the model deployment.')
param existingFoundryAccountName string

@description('Model deployment used by the planner and the computer-use loop.')
param foundryDeploymentName string = 'gpt-6-luna'

// ---- Hub + computers ----------------------------------------------------------------------------------------------
@description('True once the hub container app exists (azd sets SERVICE_HUB_RESOURCE_EXISTS) so provisioning keeps the deployed image.')
param hubExists bool = false

@allowed([
  'aca-sandbox'
  'aca-session'
  'foundry-browser'
  'w365-agents'
])
@description('Default computer backend for the hub (COMPUTER_BACKEND).')
param computerBackend string = 'aca-sandbox'

@description('Computer image in the registry (SANDBOX_IMAGE). Empty until the postprovision hook builds it; the session pool uses a public placeholder meanwhile.')
param sandboxImage string = ''

@minValue(1)
@maxValue(65535)
@description('Port the computer-server listens on (used as the session pool target port). The hook detects it from src/computer-server/Dockerfile EXPOSE.')
param computerServerPort int = 8080

@description('Deploy the ACA dynamic-session pool (the aca-session backend; ENABLE_SESSION_POOL). Off by default: the service requires at least one ready session, and a custom-container pool runs on dedicated 16-vCPU compute that is billed while any session is ready or active, so it costs money even when idle. The sandbox backend (the default) does not need it.')
param enableSessionPool bool = false

@minValue(2)
param sessionPoolMaxConcurrentSessions int = 10

@minValue(300)
@maxValue(3600)
param sessionPoolCooldownSeconds int = 1800

// ---- Optional capabilities ----------------------------------------------------------------------------------------
@description('Deploy the Playwright Workspaces workspace (foundry-browser backend). Needs the Microsoft.LoadTestService provider registered.')
param enablePlaywrightWorkspace bool = true

@description('Playwright Workspaces secret store ID (PLAYWRIGHT_SECRET_STORE_ID; an identifier, not a credential). Secret stores are created in the portal; leave empty until then.')
param playwrightStoreId string = ''

@description('Windows 365 for Agents pool ID (W365_POOL_ID). Documentation-only integration; the pool is created by a tenant admin.')
param w365PoolId string = ''

@description('Windows 365 for Agents session API endpoint (W365_SESSION_API).')
param w365SessionApi string = ''

@description('Token scope the hub requests for Windows 365 for Agents (W365_TOKEN_SCOPE). Session API route: the audience is not published, so use the value Microsoft gives you. Gateway route: the audience and scope of mcp_W365ComputerUse in ToolingManifest.json; empty means the Windows 365 for Agents MCP scope da81128c-e5b5-4f9e-8d89-50d906f107c5/Tools.ListInvoke.All.')
param w365TokenScope string = ''

@allowed([
  'session-api'
  'gateway'
])
@description('How the hub reaches Windows 365 for Agents (W365_ROUTE). session-api: the partner session API. gateway: the Computer-Use MCP server on the Agent 365 Tooling Gateway, as an Entra agent user (needs the three agent settings below; docs/INFRA.md section 10 and scripts/w365-agent-setup.ps1 set them up).')
param w365Route string = 'session-api'

@description('Application (client) ID of the agent identity blueprint (W365_BLUEPRINT_ID). The hub managed identity must be a federated identity credential on the blueprint. Gateway route only.')
param w365BlueprintId string = ''

@description('Application (client) ID of the agent identity created from the blueprint (W365_AGENT_IDENTITY_ID). Gateway route only.')
param w365AgentIdentityId string = ''

@description('The agent user the hub signs in as, given as an object ID or user principal name (W365_AGENT_USER). It must be allowed to use the Cloud PC agent pool. Gateway route only.')
param w365AgentUser string = ''

@description('Server URL on the Agent 365 Tooling Gateway (W365_GATEWAY_URL). Empty derives it from the tenant ID. Gateway route only.')
param w365GatewayUrl string = ''

@minValue(1)
@maxValue(50)
@description('Computers the hub runs at the same time on the gateway route (W365_GATEWAY_MAX_COMPUTERS). They all sign in as one agent user, and it is unvalidated whether two sessions of one agent user stay separate, so the default is 1: raise it only after checking that in your tenant. Gateway route only.')
param w365GatewayMaxComputers int = 1

@allowed([
  ''
  'chromium'
  'legacy'
  'default'
])
@description('How the Cloud PC drives Edge on the gateway route (W365_BROWSER_MODE, the browserMode property of StartSession). Empty means chromium, with which the Edge tools answered about 30 seconds after a live session started (without the property their first calls failed for about three minutes). legacy asks for the other mode; default sends no property. Gateway route only.')
param w365BrowserMode string = ''

@allowed([
  'local'
  'graph'
])
param mailProvider string = 'local'

param mailDomain string = 'mail.botdesk.local'

@description('Mailbox (user principal name or object id) the Graph mail provider reads and sends as (GRAPH_MAILBOX). Needed when mailProvider is graph.')
param graphMailbox string = ''

// ---- Voice calls: outbound phone calls (optional, off by default; docs/VOICE-CALLS.md) ----------------------------------
@description('Turn on outbound phone calls (ENABLE_VOICE_CALLS): the hub gets VOICE_CALLS_ENABLED=true, the settings below and the Twilio auth token as a Key Vault secret reference. Before turning it on: have a Twilio account and number, store the auth token in Key Vault as twilio-auth-token (docs/VOICE-CALLS.md; it is never a parameter), and have a realtime model deployment (the template never creates one). Nothing runs when no call is active, so it adds no standing cost. The hub is a single replica either way.')
param enableVoiceCalls bool = false

@description('Twilio account SID (TWILIO_ACCOUNT_SID). An identifier, not a credential: the auth token is the credential and lives only in Key Vault.')
param twilioAccountSid string = ''

@description('The Twilio phone number calls are placed from, in E.164 (TWILIO_FROM_NUMBER).')
param twilioFromNumber string = ''

@description('Realtime endpoint (VOICE_REALTIME_ENDPOINT), for example https://<account>.openai.azure.com. Empty: the hub uses the existing Foundry endpoint (FOUNDRY_ENDPOINT). Set it when the realtime deployment lives on another account.')
param voiceRealtimeEndpoint string = ''

@description('Name of the realtime model deployment (VOICE_REALTIME_DEPLOYMENT). The template never creates it: it uses quota, so a person creates it (docs/VOICE-CALLS.md).')
param voiceRealtimeDeployment string = ''

@description('Name of a transcription deployment (VOICE_TRANSCRIPTION_DEPLOYMENT). Azure needs one to transcribe the other party; without it only the assistant side of a call is transcribed.')
param voiceTranscriptionDeployment string = ''

@allowed([
  'g711_ulaw'
  'pcm16'
])
@description('Audio format asked of the model (VOICE_REALTIME_AUDIO): g711_ulaw passes the carrier audio straight through; pcm16 (24 kHz PCM, resampled in the hub) is for a model without G.711.')
param voiceRealtimeAudio string = 'g711_ulaw'

@description('Voice name (VOICE_REALTIME_VOICE). Empty: the hub default.')
param voiceRealtimeVoice string = ''

@description('Microsoft Entra token scope for the realtime endpoint (VOICE_REALTIME_TOKEN_SCOPE). Empty: the hub default, the scope its Foundry client uses. If the endpoint answers 401, try https://ai.azure.com/.default (the scope Learn uses in its realtime examples).')
param voiceRealtimeTokenScope string = ''

@description('Calling codes the hub allows, comma-separated and without "+" (VOICE_ALLOWED_COUNTRIES). 1 is the United States and Canada. The hub refuses a code the Settings page does not offer, and a user can only narrow this list.')
param voiceAllowedCountries string = '1'

@minValue(0)
@maxValue(30)
@description('Longest call the hub allows, in minutes (VOICE_MAX_CALL_MINUTES): 1 to 30, or 0 for the hub default. A user can only lower it.')
param voiceMaxCallMinutes int = 0

@minValue(0)
@maxValue(100)
@description('Calls per user per rolling 24 hours (VOICE_MAX_CALLS_PER_DAY): 1 to 100, or 0 for the hub default.')
param voiceMaxCallsPerDay int = 0

@minValue(0)
@maxValue(1000)
@description('Estimated spend cap per user per rolling 24 hours, in whole USD (VOICE_DAILY_SPEND_CAP_USD): 1 to 1000, or 0 for the hub default.')
param voiceDailySpendCapUsd int = 0

@minValue(0)
@maxValue(1800)
@description('Longest a call may stay on hold, in seconds (VOICE_MAX_HOLD_SECONDS): 30 to 1800, or 0 for the hub default.')
param voiceMaxHoldSeconds int = 0

@description('Resource group of a second Foundry (Azure AI Services) account that hosts the realtime deployments (VOICE_FOUNDRY_RESOURCE_GROUP). Empty: the resource group of the existing Foundry account. Same subscription only.')
param voiceFoundryResourceGroup string = ''

@description('Name of that second account (VOICE_FOUNDRY_ACCOUNT_NAME). A realtime model must be deployed in a region that offers it, and the existing account may not be in one (docs/VOICE-CALLS.md). When set and different from the existing account, the template gives the hub identity Cognitive Services OpenAI User on it, as it does for the existing account, and creates no deployment. Empty: the realtime deployment is on the existing account.')
param voiceFoundryAccountName string = ''

// ---- Written back by the postprovision hook -----------------------------------------------------------------------
@description('Client ID of the Entra app registration (ENTRA_CLIENT_ID). Set by the hook; empty on the first provision.')
param entraClientId string = ''

@description('Comma-separated paths that bypass sign-in.')
param authExcludedPaths string = '/api/health,/hooks/*'

@allowed([
  'RedirectToLoginPage'
  'Return401'
  'Return403'
  'AllowAnonymous'
])
param authUnauthenticatedAction string = 'RedirectToLoginPage'

@description('Public VAPID key (VAPID_PUBLIC_KEY). Set by the hook after it stores the private key in Key Vault.')
param vapidPublicKey string = ''

@description('VAPID subject (mailto: or https: URL). Defaults to the hub URL.')
param vapidSubject string = ''

// ---- Data protection / cost knobs ---------------------------------------------------------------------------------
@description('Private networking (ENABLE_PRIVATE_NETWORKING): the Container Apps environment joins a virtual network and Cosmos DB, Blob Storage and Key Vault get private endpoints (with private DNS) and public network access disabled. Required where policy forces public access off (for example MCAPS subscriptions); about 25 USD/month for the three endpoints. Set false only where the data stores may be public. The environment cannot be switched in place: changing this on an existing deployment needs the environment recreated.')
param enablePrivateNetworking bool = true

@description('Allow shared-key access on the storage account. Keep false unless a consumer is verified to need keys or SAS.')
param allowStorageSharedKeyAccess bool = false

@minValue(7)
@maxValue(90)
@description('Key Vault soft-delete retention. Purge protection is on, so a deleted vault name stays reserved this long.')
param keyVaultSoftDeleteRetentionDays int = 7

@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

@description('Default TTL of the Cosmos events container in seconds (default 30 days).')
param eventsTtlSeconds int = 2592000

// ---- Naming and tags ----------------------------------------------------------------------------------------------
// Names are computed here (not read from module outputs) so role-assignment GUIDs are known when the deployment starts
// and `what-if` can show every assignment.
var resourceToken = toLower(uniqueString(subscription().id, environmentName, location))
var tags = {
  'azd-env-name': environmentName
}
var names = {
  hubIdentity: 'id-hub-${resourceToken}'
  sandboxesIdentity: 'id-sandboxes-${resourceToken}'
  logAnalytics: 'log-${resourceToken}'
  applicationInsights: 'appi-${resourceToken}'
  registry: 'cr${take(toLower(replace(environmentName, '-', '')), 12)}${resourceToken}'
  keyVault: 'kv-${resourceToken}'
  storage: 'st${resourceToken}'
  cosmos: 'cosmos-${resourceToken}'
  virtualNetwork: 'vnet-${resourceToken}'
  containerEnvironment: 'cae-${resourceToken}'
  sandboxGroup: 'sbg-${resourceToken}'
  sessionPool: 'pool${resourceToken}'
  playwright: 'pw-${resourceToken}'
  hubApp: 'ca-hub-${resourceToken}'
}
// Matches what the MCAPS governance policy enforces anyway, so the template and the deployed state agree.
var dataPublicNetworkAccess = enablePrivateNetworking ? 'Disabled' : 'Enabled'
var identityResourceType = 'Microsoft.ManagedIdentity/userAssignedIdentities'
var hubIdentityResourceId = resourceId(subscription().subscriptionId, rg.name, identityResourceType, names.hubIdentity)
var sandboxesIdentityResourceId = resourceId(
  subscription().subscriptionId,
  rg.name,
  identityResourceType,
  names.sandboxesIdentity
)
var computerStateContainerName = 'computer-state'
// The hub's own containers (artifacts: attachments and thumbnails; session-state: sealed state of ephemeral computers).
// Not computer-state: the sandbox mounts that one as its volume, so nothing of the hub's belongs in it.
var artifactsContainerName = 'botdesk-artifacts'
var sessionStateContainerName = 'session-state'
var keyEncryptionKeyName = 'vault-kek'
var cosmosRegion = empty(cosmosLocation) ? location : cosmosLocation

resource rg 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: 'rg-${environmentName}'
  location: location
  tags: tags
}

// ---- Identities and monitoring ------------------------------------------------------------------------------------
module identities 'modules/identities.bicep' = {
  name: 'identities'
  scope: rg
  params: {
    location: location
    tags: tags
    hubIdentityName: names.hubIdentity
    sandboxesIdentityName: names.sandboxesIdentity
  }
}

module monitoring 'modules/monitoring.bicep' = {
  name: 'monitoring'
  scope: rg
  params: {
    location: location
    tags: tags
    logAnalyticsName: names.logAnalytics
    applicationInsightsName: names.applicationInsights
    retentionInDays: logRetentionDays
  }
}

// ---- Data, secrets and registry -----------------------------------------------------------------------------------
module registry 'modules/registry.bicep' = {
  name: 'registry'
  scope: rg
  params: {
    name: names.registry
    location: location
    tags: tags
    logAnalyticsId: monitoring.outputs.logAnalyticsId
  }
}

module keyVault 'modules/keyvault.bicep' = {
  name: 'keyvault'
  scope: rg
  params: {
    name: names.keyVault
    location: location
    tags: tags
    logAnalyticsId: monitoring.outputs.logAnalyticsId
    softDeleteRetentionInDays: keyVaultSoftDeleteRetentionDays
    keyName: keyEncryptionKeyName
    publicNetworkAccess: dataPublicNetworkAccess
  }
}

module storage 'modules/storage.bicep' = {
  name: 'storage'
  scope: rg
  params: {
    name: names.storage
    location: location
    tags: tags
    allowSharedKeyAccess: allowStorageSharedKeyAccess
    publicNetworkAccess: dataPublicNetworkAccess
    containerNames: [
      artifactsContainerName
      computerStateContainerName
      sessionStateContainerName
    ]
  }
}

module cosmos 'modules/cosmos.bicep' = {
  name: 'cosmos'
  scope: rg
  params: {
    name: names.cosmos
    location: cosmosRegion
    tags: tags
    logAnalyticsId: monitoring.outputs.logAnalyticsId
    hubIdentityId: hubIdentityResourceId
    hubPrincipalId: identities.outputs.hubPrincipalId
    eventsTtlSeconds: eventsTtlSeconds
    publicNetworkAccess: dataPublicNetworkAccess
  }
}

// ---- Private networking -------------------------------------------------------------------------------------------
// The virtual network, the private DNS zones and one private endpoint per data store. The endpoints live in the primary
// region; the Cosmos DB account may be in another region (cosmosLocation), which private endpoints support.
module network 'modules/network.bicep' = if (enablePrivateNetworking) {
  name: 'network'
  scope: rg
  params: {
    name: names.virtualNetwork
    location: location
    tags: tags
  }
}

module keyVaultEndpoint 'modules/private-endpoint.bicep' = if (enablePrivateNetworking) {
  name: 'pe-keyvault'
  scope: rg
  params: {
    name: 'pe-${names.keyVault}'
    location: location
    tags: tags
    subnetId: network.?outputs.privateEndpointSubnetId ?? ''
    targetResourceId: keyVault.outputs.id
    groupId: 'vault'
    privateDnsZoneId: network.?outputs.keyVaultZoneId ?? ''
  }
}

module storageEndpoint 'modules/private-endpoint.bicep' = if (enablePrivateNetworking) {
  name: 'pe-storage'
  scope: rg
  params: {
    name: 'pe-${names.storage}'
    location: location
    tags: tags
    subnetId: network.?outputs.privateEndpointSubnetId ?? ''
    targetResourceId: storage.outputs.id
    groupId: 'blob'
    privateDnsZoneId: network.?outputs.blobZoneId ?? ''
  }
}

module cosmosEndpoint 'modules/private-endpoint.bicep' = if (enablePrivateNetworking) {
  name: 'pe-cosmos'
  scope: rg
  params: {
    name: 'pe-${names.cosmos}'
    location: location
    tags: tags
    subnetId: network.?outputs.privateEndpointSubnetId ?? ''
    targetResourceId: cosmos.outputs.id
    groupId: 'Sql'
    privateDnsZoneId: network.?outputs.cosmosZoneId ?? ''
  }
}

// ---- Compute ------------------------------------------------------------------------------------------------------
module containerEnvironment 'modules/container-env.bicep' = {
  name: 'container-env'
  scope: rg
  params: {
    name: names.containerEnvironment
    location: location
    tags: tags
    logAnalyticsName: monitoring.outputs.logAnalyticsName
    infrastructureSubnetId: network.?outputs.environmentSubnetId ?? ''
  }
}

module sandboxGroup 'modules/sandbox-group.bicep' = {
  name: 'sandbox-group'
  scope: rg
  params: {
    name: names.sandboxGroup
    location: location
    tags: tags
    identityId: identities.outputs.sandboxesId
  }
}

module sessionPool 'modules/session-pool.bicep' = if (enableSessionPool) {
  name: 'session-pool'
  scope: rg
  params: {
    name: names.sessionPool
    location: location
    tags: tags
    environmentId: containerEnvironment.outputs.id
    identityId: identities.outputs.sandboxesId
    acrLoginServer: registry.outputs.loginServer
    image: sandboxImage
    targetPort: computerServerPort
    maxConcurrentSessions: sessionPoolMaxConcurrentSessions
    cooldownPeriodInSeconds: sessionPoolCooldownSeconds
  }
}

module playwright 'modules/playwright.bicep' = if (enablePlaywrightWorkspace) {
  name: 'playwright'
  scope: rg
  params: {
    name: names.playwright
    location: location
    tags: tags
  }
}

// ---- Access -------------------------------------------------------------------------------------------------------
module foundryAccess 'modules/foundry-rbac.bicep' = {
  name: 'foundry-access'
  scope: resourceGroup(existingFoundryResourceGroup)
  params: {
    foundryAccountName: existingFoundryAccountName
    identityId: hubIdentityResourceId
    principalId: identities.outputs.hubPrincipalId
  }
}

// Voice only: the same role on a second Foundry account when the realtime deployments live there (a realtime model has to be
// deployed in a region that offers it, which the existing account's region may not). A role assignment, nothing else: the
// template never creates a deployment, because that spends quota and is done by a person (docs/VOICE-CALLS.md). The role
// (Cognitive Services OpenAI User) already includes the realtime data action, so the existing account needs no change.
var voiceFoundryRg = empty(voiceFoundryResourceGroup) ? existingFoundryResourceGroup : voiceFoundryResourceGroup
var voiceOnOtherFoundry = enableVoiceCalls && !empty(voiceFoundryAccountName) && (voiceFoundryAccountName != existingFoundryAccountName || voiceFoundryRg != existingFoundryResourceGroup)

module voiceFoundryAccess 'modules/foundry-rbac.bicep' = if (voiceOnOtherFoundry) {
  name: 'voice-foundry-access'
  scope: resourceGroup(voiceFoundryRg)
  params: {
    foundryAccountName: voiceFoundryAccountName
    identityId: hubIdentityResourceId
    principalId: identities.outputs.hubPrincipalId
  }
}

module rbac 'modules/rbac.bicep' = {
  name: 'rbac'
  scope: rg
  dependsOn: [
    registry
    keyVault
    storage
    sandboxGroup
    sessionPool
  ]
  params: {
    hubIdentityId: hubIdentityResourceId
    hubPrincipalId: identities.outputs.hubPrincipalId
    sandboxesIdentityId: sandboxesIdentityResourceId
    sandboxesPrincipalId: identities.outputs.sandboxesPrincipalId
    deployerPrincipalId: principalId
    deployerPrincipalType: principalType
    registryName: names.registry
    keyVaultName: names.keyVault
    keyName: keyEncryptionKeyName
    storageAccountName: names.storage
    computerStateContainerName: computerStateContainerName
    sandboxGroupName: names.sandboxGroup
    sessionPoolName: names.sessionPool
    deploySessionPoolAccess: enableSessionPool
    deployPlaywrightAccess: enablePlaywrightWorkspace
    playwrightWorkspaceName: names.playwright
    playwrightPrincipalId: playwright.?outputs.principalId ?? ''
  }
}

// ---- Hub ----------------------------------------------------------------------------------------------------------
// Keep whatever image `azd deploy` shipped when the app already exists; otherwise start from a public placeholder.
module hubImage 'modules/hub-image.bicep' = {
  name: 'hub-image'
  scope: rg
  params: {
    name: names.hubApp
    exists: hubExists
    fallbackImage: 'mcr.microsoft.com/k8se/quickstart:latest'
  }
}

module hub 'modules/hub-app.bicep' = {
  name: 'hub'
  scope: rg
  dependsOn: [
    rbac
    keyVaultEndpoint
    storageEndpoint
    cosmosEndpoint
  ]
  params: {
    name: names.hubApp
    location: location
    tags: tags
    environmentId: containerEnvironment.outputs.id
    environmentDefaultDomain: containerEnvironment.outputs.defaultDomain
    acrLoginServer: registry.outputs.loginServer
    identityId: identities.outputs.hubId
    identityClientId: identities.outputs.hubClientId
    identityPrincipalId: identities.outputs.hubPrincipalId
    exists: hubExists
    image: hubImage.outputs.image
    keyVaultEndpoint: keyVault.outputs.vaultUri
    keyVaultKeyName: keyEncryptionKeyName
    cosmosEndpoint: cosmos.outputs.endpoint
    cosmosDatabaseName: cosmos.outputs.databaseName
    storageBlobEndpoint: storage.outputs.blobEndpoint
    foundryEndpoint: foundryAccess.outputs.endpoint
    foundryDeploymentName: foundryDeploymentName
    applicationInsightsConnectionString: monitoring.outputs.applicationInsightsConnectionString
    computerBackend: computerBackend
    sandboxGroupName: sandboxGroup.outputs.name
    sandboxRegion: location
    sandboxIdentityId: identities.outputs.sandboxesId
    sandboxImage: sandboxImage
    sessionPoolEndpoint: sessionPool.?outputs.managementEndpoint ?? ''
    playwrightWorkspaceId: playwright.?outputs.workspaceId ?? ''
    playwrightRegion: enablePlaywrightWorkspace ? location : ''
    playwrightStoreId: playwrightStoreId
    w365PoolId: w365PoolId
    w365SessionApi: w365SessionApi
    w365TokenScope: w365TokenScope
    w365Route: w365Route
    w365BlueprintId: w365BlueprintId
    w365AgentIdentityId: w365AgentIdentityId
    w365AgentUser: w365AgentUser
    w365GatewayUrl: w365GatewayUrl
    w365GatewayMaxComputers: w365GatewayMaxComputers
    w365BrowserMode: w365BrowserMode
    mailProvider: mailProvider
    mailDomain: mailDomain
    graphMailbox: graphMailbox
    entraClientId: entraClientId
    authExcludedPaths: authExcludedPaths
    authUnauthenticatedAction: authUnauthenticatedAction
    vapidPublicKey: vapidPublicKey
    vapidSubject: vapidSubject
    // WebSocket guards (the carrier's media stream): literals on purpose. The module pins both with @allowed, so changing either
    // fails `az bicep build`. This guards what the template controls; it does not prove WebSockets stay open for a whole call
    // (scripts/live-voice-check.mjs does, against the deployed hub; docs/INFRA.md section 10).
    ingressExternal: true
    ingressTransport: 'auto'
    enableVoiceCalls: enableVoiceCalls
    twilioAccountSid: twilioAccountSid
    twilioFromNumber: twilioFromNumber
    voiceRealtimeEndpoint: voiceRealtimeEndpoint
    voiceRealtimeDeployment: voiceRealtimeDeployment
    voiceTranscriptionDeployment: voiceTranscriptionDeployment
    voiceRealtimeAudio: voiceRealtimeAudio
    voiceRealtimeVoice: voiceRealtimeVoice
    voiceRealtimeTokenScope: voiceRealtimeTokenScope
    voiceAllowedCountries: voiceAllowedCountries
    voiceMaxCallMinutes: voiceMaxCallMinutes
    voiceMaxCallsPerDay: voiceMaxCallsPerDay
    voiceDailySpendCapUsd: voiceDailySpendCapUsd
    voiceMaxHoldSeconds: voiceMaxHoldSeconds
  }
}

// ---- Outputs (UPPERCASE names become azd environment variables) ---------------------------------------------------
output AZURE_LOCATION string = location
output PRIVATE_NETWORKING_ENABLED bool = enablePrivateNetworking
output AZURE_TENANT_ID string = tenant().tenantId
output AZURE_RESOURCE_GROUP string = rg.name
output AZURE_CONTAINER_REGISTRY_ENDPOINT string = registry.outputs.loginServer
output AZURE_CONTAINER_REGISTRY_NAME string = registry.outputs.name
output AZURE_CONTAINER_ENVIRONMENT_NAME string = containerEnvironment.outputs.name
output AZURE_LOG_ANALYTICS_WORKSPACE_ID string = monitoring.outputs.logAnalyticsId
output AZURE_APPLICATION_INSIGHTS_NAME string = monitoring.outputs.applicationInsightsName
output AZURE_KEY_VAULT_NAME string = keyVault.outputs.name
output AZURE_KEY_VAULT_ENDPOINT string = keyVault.outputs.vaultUri
output KEYVAULT_KEY_NAME string = keyEncryptionKeyName
output AZURE_COSMOS_ACCOUNT_NAME string = cosmos.outputs.name
output COSMOS_ENDPOINT string = cosmos.outputs.endpoint
output COSMOS_DATABASE string = cosmos.outputs.databaseName
output AZURE_STORAGE_ACCOUNT_NAME string = storage.outputs.name
output STORAGE_ACCOUNT_URL string = storage.outputs.blobEndpoint
output FOUNDRY_ENDPOINT string = foundryAccess.outputs.endpoint
output FOUNDRY_DEPLOYMENT string = foundryDeploymentName
output SANDBOX_GROUP string = sandboxGroup.outputs.name
output SANDBOX_REGION string = location
output SESSION_POOL_NAME string = sessionPool.?outputs.name ?? ''
output SESSION_POOL_ENDPOINT string = sessionPool.?outputs.managementEndpoint ?? ''
output AZURE_USER_ASSIGNED_IDENTITY_HUB_ID string = identities.outputs.hubId
output AZURE_USER_ASSIGNED_IDENTITY_SANDBOXES_ID string = identities.outputs.sandboxesId
output PLAYWRIGHT_WORKSPACE_ID string = playwright.?outputs.workspaceId ?? ''
output PLAYWRIGHT_REGION string = enablePlaywrightWorkspace ? location : ''
output SERVICE_HUB_NAME string = hub.outputs.name
output SERVICE_HUB_FQDN string = hub.outputs.fqdn
output SERVICE_HUB_URI string = hub.outputs.uri
output SERVICE_HUB_IDENTITY_PRINCIPAL_ID string = identities.outputs.hubPrincipalId
output SERVICE_HUB_IDENTITY_CLIENT_ID string = identities.outputs.hubClientId

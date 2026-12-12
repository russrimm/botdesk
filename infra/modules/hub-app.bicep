// The BotDesk hub container app (API + realtime + orchestrator + PWA host).
//   - 0.5 vCPU / 1 GiB, exactly one replica (the scheduler runs in-process, and so does every live phone call)
//   - external ingress on the hub port, transport auto (WebSockets: the live view, and the carrier's media stream for phone
//     calls); Container Apps authentication (Entra) in front of it
//   - phone calls (enableVoiceCalls, off by default): the voice settings, and the Twilio auth token as a Key Vault reference
//   - user-assigned identity: pulls from ACR and reads Key Vault secret references; the hub uses the same identity for
//     Cosmos DB, Key Vault, Storage, Foundry, Sandboxes and the session pool
// First provision uses a public placeholder image; `azd deploy` replaces it. When the app already exists (azd sets
// SERVICE_HUB_RESOURCE_EXISTS) the currently deployed image is kept so re-provisioning never reverts a deployment.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
@description('Value of the azd-service-name tag; azd finds the app to deploy by this tag.')
param serviceName string = 'hub'
param environmentId string
param environmentDefaultDomain string
param acrLoginServer string
@description('Resource ID of the hub user-assigned identity.')
param identityId string
param identityClientId string
@description('Object (principal) ID of the hub identity. The sandbox ingress admits only this caller (HUB_OBJECT_ID).')
param identityPrincipalId string
@description('True when the container app already exists (probes are only declared for a real image).')
param exists bool = false
@description('Container image to run: the currently deployed image, or the public placeholder for the first provision.')
param image string
param targetPort int = 8787

// ---- WebSocket guards (the carrier's media stream is a WebSocket; docs/INFRA.md section 10) -------------------------
// Both are pinned by @allowed and main.bicep passes literals, so editing either value fails `az bicep build` in CI. This guards
// what the template controls. It does not prove that Container Apps keeps a WebSocket open for a whole call: that is checked
// at run time (scripts/live-voice-check.mjs).
@allowed([
  true
])
@description('Ingress must stay external: the carrier calls the hub from the internet (status callbacks, answering-machine verdicts, the media-stream WebSocket).')
param ingressExternal bool = true
@allowed([
  'auto'
  'http'
])
@description('Ingress transport. Keep auto (the default; Learn lists WebSocket support for HTTP ingress) or http. Not http2: Learn describes it as HTTP/2 end to end for gRPC and does not say WebSocket upgrades work over it.')
param ingressTransport string = 'auto'

// ---- Wiring from the other modules ----------------------------------------------------------------------------
param keyVaultEndpoint string
param keyVaultKeyName string
param cosmosEndpoint string
param cosmosDatabaseName string
param storageBlobEndpoint string
param foundryEndpoint string
param foundryDeploymentName string
param applicationInsightsConnectionString string
@allowed([
  'aca-sandbox'
  'aca-session'
  'foundry-browser'
  'w365-agents'
])
param computerBackend string = 'aca-sandbox'
param sandboxGroupName string
param sandboxRegion string
@description('Resource ID of id-sandboxes, needed to create sandbox disk images from the private registry with managed-identity auth.')
param sandboxIdentityId string
@description('Computer image reference (SANDBOX_IMAGE). Empty until the postprovision hook has built it.')
param sandboxImage string = ''
param sessionPoolEndpoint string
param playwrightWorkspaceId string = ''
param playwrightRegion string = ''
@description('Playwright Workspaces secret store ID (an identifier, not a credential).')
param playwrightStoreId string = ''
param w365PoolId string = ''
param w365SessionApi string = ''
param w365TokenScope string = ''
@allowed([
  'session-api'
  'gateway'
])
param w365Route string = 'session-api'
param w365BlueprintId string = ''
param w365AgentIdentityId string = ''
param w365AgentUser string = ''
param w365GatewayUrl string = ''
@minValue(1)
@maxValue(50)
param w365GatewayMaxComputers int = 1
@allowed([
  ''
  'chromium'
  'legacy'
  'default'
])
param w365BrowserMode string = ''
@allowed([
  'local'
  'graph'
])
param mailProvider string = 'local'
param mailDomain string = 'mail.botdesk.local'
param graphMailbox string = ''

// ---- Authentication (Container Apps authentication / Easy Auth with Microsoft Entra) ----------------------------
@description('Client ID of the Entra app registration. Created by the postprovision hook; empty until then (no auth config is declared).')
param entraClientId string = ''
@description('Name of the container app secret that references the Key Vault secret holding the Entra client secret.')
param entraSecretName string = 'entra-client-secret'
@description('Comma-separated paths that bypass sign-in. /api/health is for probes; /hooks/* are routine webhooks that carry their own bearer key.')
param authExcludedPaths string = '/api/health,/hooks/*'
@allowed([
  'RedirectToLoginPage'
  'Return401'
  'Return403'
  'AllowAnonymous'
])
param authUnauthenticatedAction string = 'RedirectToLoginPage'

// ---- Web push (VAPID) ---------------------------------------------------------------------------------------------
@description('Public VAPID key. Non-empty means the hook stored vapid-private-key in Key Vault and it is wired in as a secret reference.')
param vapidPublicKey string = ''
@description('VAPID subject (mailto: or https: URL). Defaults to the hub URL.')
param vapidSubject string = ''

// ---- Voice calls: outbound phone calls (docs/VOICE-CALLS.md) --------------------------------------------------------
// Nothing below is declared unless enableVoiceCalls is true, so an existing deployment keeps exactly the same environment.
// Optional values are emitted only when set. Numeric limits use 0 for "keep the hub's default"; the hub validates every value
// when it starts, and a bad one stops the new revision from starting (the previous revision keeps serving).
@description('True turns on outbound phone calls: VOICE_CALLS_ENABLED=true, the settings below and TWILIO_AUTH_TOKEN as a Key Vault secret reference. The Key Vault secret twilio-auth-token must exist before this is true (the template never takes the token as a parameter), and the hub must stay a single replica.')
param enableVoiceCalls bool = false
@description('Twilio account SID (TWILIO_ACCOUNT_SID). An identifier, not a credential: the auth token is the credential and lives only in Key Vault.')
param twilioAccountSid string = ''
@description('The Twilio number calls are placed from, in E.164 (TWILIO_FROM_NUMBER).')
param twilioFromNumber string = ''
@description('Realtime endpoint (VOICE_REALTIME_ENDPOINT), for example https://<account>.openai.azure.com. Empty: the hub uses FOUNDRY_ENDPOINT.')
param voiceRealtimeEndpoint string = ''
@description('Name of the realtime model deployment (VOICE_REALTIME_DEPLOYMENT). The template never creates it.')
param voiceRealtimeDeployment string = ''
@description('Name of a transcription deployment (VOICE_TRANSCRIPTION_DEPLOYMENT). Without it only the assistant side of a call is transcribed.')
param voiceTranscriptionDeployment string = ''
@allowed([
  'g711_ulaw'
  'pcm16'
])
@description('Audio format asked of the model (VOICE_REALTIME_AUDIO): g711_ulaw passes the carrier audio straight through, pcm16 is 24 kHz PCM resampled in the hub.')
param voiceRealtimeAudio string = 'g711_ulaw'
@description('Voice name (VOICE_REALTIME_VOICE). Empty: the hub default.')
param voiceRealtimeVoice string = ''
@description('Microsoft Entra token scope for the realtime endpoint (VOICE_REALTIME_TOKEN_SCOPE). Empty: the hub default.')
param voiceRealtimeTokenScope string = ''
@description('Calling codes the hub allows, comma-separated and without "+" (VOICE_ALLOWED_COUNTRIES). 1 is the United States and Canada.')
param voiceAllowedCountries string = '1'
@minValue(0)
@maxValue(30)
@description('Longest call the hub allows, in minutes (VOICE_MAX_CALL_MINUTES): 1 to 30, or 0 for the hub default.')
param voiceMaxCallMinutes int = 0
@minValue(0)
@maxValue(100)
@description('Calls per user per rolling 24 hours (VOICE_MAX_CALLS_PER_DAY): 1 to 100, or 0 for the hub default.')
param voiceMaxCallsPerDay int = 0
@minValue(0)
@maxValue(1000)
@description('Estimated spend cap per user per rolling 24 hours, whole USD (VOICE_DAILY_SPEND_CAP_USD): 1 to 1000, or 0 for the hub default.')
param voiceDailySpendCapUsd int = 0
@minValue(0)
@maxValue(1800)
@description('Longest a call may stay on hold, in seconds (VOICE_MAX_HOLD_SECONDS): 30 to 1800, or 0 for the hub default.')
param voiceMaxHoldSeconds int = 0

var fqdn = '${name}.${environmentDefaultDomain}'
var publicBaseUrl = 'https://${fqdn}'
var vapidSecretName = 'vapid-private-key'
var twilioSecretName = 'twilio-auth-token'
var hasEntra = !empty(entraClientId)
var hasVapid = !empty(vapidPublicKey)

// Exactly one replica, used for both minReplicas and maxReplicas. The routine scheduler runs inside the hub process, and phone
// calls keep every live call in memory: the carrier's webhooks and media stream must reach the replica that holds the call, and
// a second replica would not know it. Do not raise this, and keep activeRevisionsMode Single.
var hubReplicaCount = 1

var secrets = concat(
  hasEntra
    ? [
        {
          name: entraSecretName
          keyVaultUrl: '${keyVaultEndpoint}secrets/${entraSecretName}'
          identity: identityId
        }
      ]
    : [],
  hasVapid
    ? [
        {
          name: vapidSecretName
          keyVaultUrl: '${keyVaultEndpoint}secrets/${vapidSecretName}'
          identity: identityId
        }
      ]
    : [],
  // The Twilio auth token is never a parameter or a value in a file: the operator stores it in Key Vault first
  // (docs/VOICE-CALLS.md), and Container Apps resolves this reference with the hub identity (Key Vault Secrets User).
  enableVoiceCalls
    ? [
        {
          name: twilioSecretName
          keyVaultUrl: '${keyVaultEndpoint}secrets/${twilioSecretName}'
          identity: identityId
        }
      ]
    : []
)

// Voice calls: the master switch, the token as a secret reference, and the settings that are set.
var voiceEnv = enableVoiceCalls
  ? concat(
      [
        { name: 'VOICE_CALLS_ENABLED', value: 'true' }
        { name: 'TWILIO_AUTH_TOKEN', secretRef: twilioSecretName }
        { name: 'VOICE_REALTIME_AUDIO', value: voiceRealtimeAudio }
        { name: 'VOICE_ALLOWED_COUNTRIES', value: voiceAllowedCountries }
      ],
      empty(twilioAccountSid) ? [] : [{ name: 'TWILIO_ACCOUNT_SID', value: twilioAccountSid }],
      empty(twilioFromNumber) ? [] : [{ name: 'TWILIO_FROM_NUMBER', value: twilioFromNumber }],
      empty(voiceRealtimeEndpoint) ? [] : [{ name: 'VOICE_REALTIME_ENDPOINT', value: voiceRealtimeEndpoint }],
      empty(voiceRealtimeDeployment) ? [] : [{ name: 'VOICE_REALTIME_DEPLOYMENT', value: voiceRealtimeDeployment }],
      empty(voiceTranscriptionDeployment)
        ? []
        : [{ name: 'VOICE_TRANSCRIPTION_DEPLOYMENT', value: voiceTranscriptionDeployment }],
      empty(voiceRealtimeVoice) ? [] : [{ name: 'VOICE_REALTIME_VOICE', value: voiceRealtimeVoice }],
      empty(voiceRealtimeTokenScope) ? [] : [{ name: 'VOICE_REALTIME_TOKEN_SCOPE', value: voiceRealtimeTokenScope }],
      voiceMaxCallMinutes == 0 ? [] : [{ name: 'VOICE_MAX_CALL_MINUTES', value: string(voiceMaxCallMinutes) }],
      voiceMaxCallsPerDay == 0 ? [] : [{ name: 'VOICE_MAX_CALLS_PER_DAY', value: string(voiceMaxCallsPerDay) }],
      voiceDailySpendCapUsd == 0 ? [] : [{ name: 'VOICE_DAILY_SPEND_CAP_USD', value: string(voiceDailySpendCapUsd) }],
      voiceMaxHoldSeconds == 0 ? [] : [{ name: 'VOICE_MAX_HOLD_SECONDS', value: string(voiceMaxHoldSeconds) }]
    )
  : []

// Optional values are emitted only when set: the hub validates URLs and rejects empty strings.
var env = concat(
  [
    { name: 'NODE_ENV', value: 'production' }
    { name: 'AUTH_MODE', value: 'entra' }
    { name: 'PORT', value: string(targetPort) }
    { name: 'PUBLIC_BASE_URL', value: publicBaseUrl }
    { name: 'LOG_LEVEL', value: 'info' }
    { name: 'AZURE_CLIENT_ID', value: identityClientId }
    { name: 'HUB_OBJECT_ID', value: identityPrincipalId }
    { name: 'AZURE_TENANT_ID', value: tenant().tenantId }
    { name: 'AZURE_SUBSCRIPTION_ID', value: subscription().subscriptionId }
    { name: 'AZURE_RESOURCE_GROUP', value: resourceGroup().name }
    { name: 'COMPUTER_BACKEND', value: computerBackend }
    { name: 'MODEL_MODE', value: 'foundry' }
    { name: 'FOUNDRY_ENDPOINT', value: foundryEndpoint }
    { name: 'FOUNDRY_DEPLOYMENT', value: foundryDeploymentName }
    { name: 'STORE', value: 'cosmos' }
    { name: 'COSMOS_ENDPOINT', value: cosmosEndpoint }
    { name: 'COSMOS_DATABASE', value: cosmosDatabaseName }
    { name: 'KEYVAULT_URL', value: keyVaultEndpoint }
    { name: 'KEYVAULT_KEY_NAME', value: keyVaultKeyName }
    { name: 'STORAGE_ACCOUNT_URL', value: storageBlobEndpoint }
    { name: 'SANDBOX_GROUP', value: sandboxGroupName }
    { name: 'SANDBOX_REGION', value: sandboxRegion }
    { name: 'SANDBOX_IDENTITY_ID', value: sandboxIdentityId }
    { name: 'SESSION_POOL_ENDPOINT', value: sessionPoolEndpoint }
    { name: 'MAIL_PROVIDER', value: mailProvider }
    { name: 'MAIL_DOMAIN', value: mailDomain }
    { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: applicationInsightsConnectionString }
  ],
  empty(sandboxImage) ? [] : [{ name: 'SANDBOX_IMAGE', value: sandboxImage }],
  empty(playwrightWorkspaceId) ? [] : [{ name: 'PLAYWRIGHT_WORKSPACE_ID', value: playwrightWorkspaceId }],
  empty(playwrightRegion) ? [] : [{ name: 'PLAYWRIGHT_REGION', value: playwrightRegion }],
  empty(playwrightStoreId) ? [] : [{ name: 'PLAYWRIGHT_SECRET_STORE_ID', value: playwrightStoreId }],
  empty(w365PoolId) ? [] : [{ name: 'W365_POOL_ID', value: w365PoolId }],
  empty(w365SessionApi) ? [] : [{ name: 'W365_SESSION_API', value: w365SessionApi }],
  empty(w365TokenScope) ? [] : [{ name: 'W365_TOKEN_SCOPE', value: w365TokenScope }],
  // The default route needs no setting, so existing deployments keep the same environment.
  w365Route == 'gateway' ? [{ name: 'W365_ROUTE', value: w365Route }] : [],
  empty(w365BlueprintId) ? [] : [{ name: 'W365_BLUEPRINT_ID', value: w365BlueprintId }],
  empty(w365AgentIdentityId) ? [] : [{ name: 'W365_AGENT_IDENTITY_ID', value: w365AgentIdentityId }],
  empty(w365AgentUser) ? [] : [{ name: 'W365_AGENT_USER', value: w365AgentUser }],
  empty(w365GatewayUrl) ? [] : [{ name: 'W365_GATEWAY_URL', value: w365GatewayUrl }],
  w365GatewayMaxComputers == 1 ? [] : [{ name: 'W365_GATEWAY_MAX_COMPUTERS', value: string(w365GatewayMaxComputers) }],
  empty(w365BrowserMode) ? [] : [{ name: 'W365_BROWSER_MODE', value: w365BrowserMode }],
  empty(graphMailbox) ? [] : [{ name: 'GRAPH_MAILBOX', value: graphMailbox }],
  hasVapid
    ? [
        { name: 'VAPID_PUBLIC_KEY', value: vapidPublicKey }
        { name: 'VAPID_PRIVATE_KEY', secretRef: vapidSecretName }
        { name: 'VAPID_SUBJECT', value: empty(vapidSubject) ? publicBaseUrl : vapidSubject }
      ]
    : [],
  voiceEnv
)

// The hub image is only probed once a real image is deployed; the placeholder does not serve /api/health.
var probes = exists
  ? [
      {
        type: 'Startup'
        httpGet: { path: '/api/health', port: targetPort }
        initialDelaySeconds: 3
        periodSeconds: 5
        failureThreshold: 24
      }
      {
        type: 'Liveness'
        httpGet: { path: '/api/health', port: targetPort }
        periodSeconds: 30
        failureThreshold: 3
      }
      {
        type: 'Readiness'
        httpGet: { path: '/api/health', port: targetPort }
        periodSeconds: 10
        failureThreshold: 3
      }
    ]
  : []

resource app 'Microsoft.App/containerApps@2026-01-01' = {
  name: name
  location: location
  tags: union(tags, { 'azd-service-name': serviceName })
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      // Single revision mode still starts the new revision before it stops the old one (Learn: zero-downtime deployment), so a
      // deployment briefly runs two replicas and the old one gets SIGTERM, which hangs up its live calls. Do not deploy during a call.
      activeRevisionsMode: 'Single'
      maxInactiveRevisions: 5
      ingress: {
        external: ingressExternal
        targetPort: targetPort
        transport: ingressTransport
        allowInsecure: false
      }
      registries: [
        {
          server: acrLoginServer
          identity: identityId
        }
      ]
      secrets: secrets
    }
    template: {
      containers: [
        {
          name: serviceName
          image: image
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: env
          probes: probes
        }
      ]
      scale: {
        minReplicas: hubReplicaCount
        maxReplicas: hubReplicaCount
      }
    }
  }
}

// Declared only after the hook created the app registration (first run configures the same settings with the CLI).
resource authConfig 'Microsoft.App/containerApps/authConfigs@2026-01-01' = if (hasEntra) {
  parent: app
  name: 'current'
  properties: {
    platform: {
      enabled: true
    }
    globalValidation: {
      unauthenticatedClientAction: authUnauthenticatedAction
      excludedPaths: split(authExcludedPaths, ',')
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: entraClientId
          clientSecretSettingName: entraSecretName
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0'
        }
      }
    }
    login: {
      preserveUrlFragmentsForLogins: true
    }
    httpSettings: {
      requireHttps: true
    }
  }
}

output id string = app.id
output name string = app.name
output fqdn string = fqdn
output uri string = publicBaseUrl

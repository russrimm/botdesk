// The BotDesk hub container app (API + realtime + orchestrator + PWA host).
//   - 0.5 vCPU / 1 GiB, exactly one replica (the scheduler runs in-process)
//   - external ingress on the hub port; Container Apps authentication (Entra) in front of it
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

var fqdn = '${name}.${environmentDefaultDomain}'
var publicBaseUrl = 'https://${fqdn}'
var vapidSecretName = 'vapid-private-key'
var hasEntra = !empty(entraClientId)
var hasVapid = !empty(vapidPublicKey)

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
    : []
)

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
    : []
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
      activeRevisionsMode: 'Single'
      maxInactiveRevisions: 5
      ingress: {
        external: true
        targetPort: targetPort
        transport: 'auto'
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
        minReplicas: 1
        maxReplicas: 1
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

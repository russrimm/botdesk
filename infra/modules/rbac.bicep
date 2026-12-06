// Azure RBAC role assignments for the BotDesk resource group, in one place (see docs/INFRA.md for the matrix).
// Assignments are scoped as narrowly as the resource model allows (key, container, pool, group, workspace).
// Not here: Cosmos DB data-plane role (modules/cosmos.bicep) and Foundry access (modules/foundry-rbac.bicep).
targetScope = 'resourceGroup'

@description('Resource ID of the hub identity (id-hub). Seeds the role-assignment names so they are known when the deployment starts.')
param hubIdentityId string
@description('Object (principal) ID of the hub identity (id-hub).')
param hubPrincipalId string
@description('Resource ID of the sandboxes identity (id-sandboxes). Seeds the role-assignment names.')
param sandboxesIdentityId string
@description('Object (principal) ID of the sandboxes identity (id-sandboxes).')
param sandboxesPrincipalId string
@description('Object ID of the identity running azd. Gets Key Vault Secrets Officer so the postprovision hook can store secrets. Empty skips it.')
param deployerPrincipalId string = ''
@allowed([
  'User'
  'ServicePrincipal'
  'Group'
])
param deployerPrincipalType string = 'User'

param registryName string
param keyVaultName string
param keyName string
param storageAccountName string
param computerStateContainerName string
param sandboxGroupName string
param sessionPoolName string
@description('True when the session pool is deployed; enables the hub\'s Session Executor assignment on it.')
param deploySessionPoolAccess bool = false
@description('True when the Playwright workspace is deployed; enables its two role assignments.')
param deployPlaywrightAccess bool = false
param playwrightWorkspaceName string = ''
@description('System-assigned identity of the Playwright workspace. Empty when the workspace is not deployed.')
param playwrightPrincipalId string = ''

var roleIds = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  keyVaultCryptoUser: '12338af0-0e69-4776-bea7-57ae8d297424'
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  keyVaultSecretsOfficer: 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
  storageBlobDataContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  sandboxGroupDataOwner: 'c24cf47c-5077-412d-a19c-45202126392c'
  sessionExecutor: '0fb8eba5-a2bb-4abe-b1c1-49dfad359bb0'
  playwrightWorkspaceContributor: '78cf819f-0969-4ebe-8759-015c6efcd5bf'
}

resource registry 'Microsoft.ContainerRegistry/registries@2025-11-01' existing = {
  name: registryName
}

resource keyVault 'Microsoft.KeyVault/vaults@2026-02-01' existing = {
  name: keyVaultName
}

resource keyEncryptionKey 'Microsoft.KeyVault/vaults/keys@2026-02-01' existing = {
  parent: keyVault
  name: keyName
}

resource storage 'Microsoft.Storage/storageAccounts@2025-08-01' existing = {
  name: storageAccountName
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2025-08-01' existing = {
  parent: storage
  name: 'default'
}

resource computerStateContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2025-08-01' existing = {
  parent: blobService
  name: computerStateContainerName
}

// Types for this GA API version are not in Bicep CLI 0.47; see modules/sandbox-group.bicep.
#disable-next-line BCP081
resource sandboxGroup 'Microsoft.App/sandboxGroups@2026-07-01' existing = {
  name: sandboxGroupName
}

resource sessionPool 'Microsoft.App/sessionPools@2026-01-01' existing = if (deploySessionPoolAccess) {
  name: sessionPoolName
}

resource playwrightWorkspace 'Microsoft.LoadTestService/playwrightWorkspaces@2026-02-01-preview' existing = if (deployPlaywrightAccess) {
  name: playwrightWorkspaceName
}

// ---- Container registry: pull ------------------------------------------------------------------------------
resource hubAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, hubIdentityId, roleIds.acrPull)
  scope: registry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.acrPull)
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource sandboxesAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, sandboxesIdentityId, roleIds.acrPull)
  scope: registry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.acrPull)
    principalId: sandboxesPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ---- Key Vault ---------------------------------------------------------------------------------------------
// Envelope encryption: wrap/unwrap with the single KEK only (key scope, not vault scope).
resource hubCryptoUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyEncryptionKey.id, hubIdentityId, roleIds.keyVaultCryptoUser)
  scope: keyEncryptionKey
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.keyVaultCryptoUser)
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Container Apps resolves Key Vault secret references (Entra client secret, VAPID private key) with this identity.
resource hubSecretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, hubIdentityId, roleIds.keyVaultSecretsUser)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.keyVaultSecretsUser)
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource deployerSecretsOfficer 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(deployerPrincipalId)) {
  name: guid(keyVault.id, deployerPrincipalId, roleIds.keyVaultSecretsOfficer)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.keyVaultSecretsOfficer)
    principalId: deployerPrincipalId
    principalType: deployerPrincipalType
  }
}

// ---- Storage -----------------------------------------------------------------------------------------------
resource hubBlobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, hubIdentityId, roleIds.storageBlobDataContributor)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      roleIds.storageBlobDataContributor
    )
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Sandbox Azure Blob BYO volume (computer state): the platform mounts this container with the group identity.
resource sandboxesBlobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(computerStateContainer.id, sandboxesIdentityId, roleIds.storageBlobDataContributor)
  scope: computerStateContainer
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      roleIds.storageBlobDataContributor
    )
    principalId: sandboxesPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ---- Compute planes ----------------------------------------------------------------------------------------
resource hubSandboxGroupDataOwner 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(sandboxGroup.id, hubIdentityId, roleIds.sandboxGroupDataOwner)
  scope: sandboxGroup
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      roleIds.sandboxGroupDataOwner
    )
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource hubSessionExecutor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deploySessionPoolAccess) {
  name: guid(sessionPool.id, hubIdentityId, roleIds.sessionExecutor)
  scope: sessionPool
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.sessionExecutor)
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ---- Playwright Workspaces (optional) ----------------------------------------------------------------------
resource playwrightSecretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployPlaywrightAccess) {
  name: guid(keyVault.id, playwrightWorkspace.id, roleIds.keyVaultSecretsUser)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleIds.keyVaultSecretsUser)
    principalId: playwrightPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource hubPlaywrightContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployPlaywrightAccess) {
  name: guid(playwrightWorkspace.id, hubIdentityId, roleIds.playwrightWorkspaceContributor)
  scope: playwrightWorkspace
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      roleIds.playwrightWorkspaceContributor
    )
    principalId: hubPrincipalId
    principalType: 'ServicePrincipal'
  }
}

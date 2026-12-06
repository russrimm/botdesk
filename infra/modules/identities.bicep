// User-assigned managed identities.
//   id-hub        runtime identity of the hub container app (data-plane RBAC to Cosmos, Key Vault, Storage,
//                 Foundry, Sandboxes, session pool; ACR pull).
//   id-sandboxes  platform identity of the sandbox group and the session pool. It is used only by the
//                 platform to pull images / mount volumes and is never exposed inside a computer
//                 (sandbox `identitySettings` / pool `managedIdentitySettings` lifecycle = none).
targetScope = 'resourceGroup'

param location string
param tags object = {}
param hubIdentityName string
param sandboxesIdentityName string

resource hub 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: hubIdentityName
  location: location
  tags: tags
}

resource sandboxes 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: sandboxesIdentityName
  location: location
  tags: tags
}

output hubId string = hub.id
output hubName string = hub.name
output hubPrincipalId string = hub.properties.principalId
output hubClientId string = hub.properties.clientId
output sandboxesId string = sandboxes.id
output sandboxesName string = sandboxes.name
output sandboxesPrincipalId string = sandboxes.properties.principalId

// ACA Sandboxes sandbox group (GA, Microsoft.App/sandboxGroups 2026-07-01). A group is a regional boundary for sandboxes,
// disk images, snapshots and volumes. The hub creates and manages sandboxes through the data plane (Entra, role
// "Container Apps SandboxGroup Data Owner"); the group identity is used by the platform for registry pulls and volumes.
// Every sandbox MUST be created with identitySettings lifecycle "none" for this identity so no token is exposed
// inside a computer (BotDesk security invariant #7).
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
@description('Resource ID of the user-assigned identity (id-sandboxes) attached to the group.')
param identityId string

// Bicep CLI 0.47 does not ship type definitions for this GA API version yet (BCP081), and 0.49's definition omits the
// documented `identity` property (BCP187). The schema was verified on Microsoft Learn (identity + properties.environmentId).
#disable-next-line BCP081
resource sandboxGroup 'Microsoft.App/sandboxGroups@2026-07-01' = {
  name: name
  location: location
  tags: tags
  #disable-next-line BCP187
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  // Required by the 2026-07-01 API even when empty (preflight rejects the resource without it).
  properties: {}
}

output id string = sandboxGroup.id
output name string = sandboxGroup.name

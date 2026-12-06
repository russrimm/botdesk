// Playwright Workspaces workspace (hosted browsers, remote MCP) = the optional `foundry-browser` backend.
// Entra-only (service access tokens disabled). The workspace gets a system-assigned identity that reads credentials from
// Key Vault when a secret store is used (role granted in modules/rbac.bicep).
// Requires the Microsoft.LoadTestService resource provider to be registered in the subscription.
// API 2026-02-01-preview is the first version that exposes `identity` (GA 2025-09-01 does not).
targetScope = 'resourceGroup'

@minLength(3)
@maxLength(24)
param name string
param location string
param tags object = {}

resource workspace 'Microsoft.LoadTestService/playwrightWorkspaces@2026-02-01-preview' = {
  name: name
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    localAuth: 'Disabled'
    regionalAffinity: 'Disabled'
  }
}

output id string = workspace.id
output name string = workspace.name
output workspaceId string = workspace.properties.workspaceId
output principalId string = workspace.identity.principalId

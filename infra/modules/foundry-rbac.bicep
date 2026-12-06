// Adds the hub identity to the EXISTING Foundry (Azure AI Services) account that BotDesk reuses. Nothing else on the account
// is created or changed. Deployed to the Foundry resource group, which can differ from the BotDesk resource group.
// Role: Cognitive Services OpenAI User. Its data actions include
// Microsoft.CognitiveServices/accounts/OpenAI/responses/* and .../deployments/chat/completions/action, which cover the
// Responses API (POST {endpoint}openai/v1/responses) with the `computer` tool.
targetScope = 'resourceGroup'

@description('Name of the existing Foundry / Azure AI Services account.')
param foundryAccountName string
@description('Resource ID of the hub identity. Used only to derive a deterministic role-assignment name that is known when the deployment starts.')
param identityId string
@description('Object (principal) ID of the hub identity (id-hub).')
param principalId string

var cognitiveServicesOpenAiUserRoleId = '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'

resource foundryAccount 'Microsoft.CognitiveServices/accounts@2025-06-01' existing = {
  name: foundryAccountName
}

resource hubOpenAiUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryAccount.id, identityId, cognitiveServicesOpenAiUserRoleId)
  scope: foundryAccount
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      cognitiveServicesOpenAiUserRoleId
    )
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}

output endpoint string = foundryAccount.properties.endpoint
output accountId string = foundryAccount.id

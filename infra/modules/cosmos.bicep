// Cosmos DB for NoSQL, serverless, Entra-only (local/key auth disabled).
// The hub's CosmosDocStore uses ONE generic container `docs` partitioned by /userId (per-item `ttl` honored because
// container TTL is enabled with no default expiry). `events` is a short-lived (TTL) container reserved for event/audit streams.
// Databases and containers are created here because data-plane RBAC cannot create them.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
param logAnalyticsId string
@description('Object (principal) ID of the hub identity; granted the built-in Cosmos DB Data Contributor SQL role on the database only.')
param hubPrincipalId string
@description('Resource ID of the hub identity. Used only to derive a deterministic role-assignment name that is known when the deployment starts.')
param hubIdentityId string
param databaseName string = 'botdesk'
@description('Default time-to-live for the events container, in seconds (default 30 days).')
param eventsTtlSeconds int = 2592000
@allowed([
  'Enabled'
  'Disabled'
])
@description('Disabled in private networking mode: the account is then reached through its private endpoint. ARM (control plane) calls, including database and container creation, are not affected.')
param publicNetworkAccess string = 'Enabled'

// Built-in data-plane role "Cosmos DB Built-in Data Contributor" (a Cosmos SQL role, not an Azure RBAC role).
var dataContributorRoleId = '00000000-0000-0000-0000-000000000002'

resource account 'Microsoft.DocumentDB/databaseAccounts@2026-03-15' = {
  name: name
  location: location
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    capabilities: [
      {
        name: 'EnableServerless'
      }
    ]
    consistencyPolicy: {
      defaultConsistencyLevel: 'Session'
    }
    locations: [
      {
        locationName: location
        failoverPriority: 0
        isZoneRedundant: false
      }
    ]
    disableLocalAuth: true
    publicNetworkAccess: publicNetworkAccess
    minimalTlsVersion: 'Tls12'
    enableFreeTier: false
  }
}

resource database 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2026-03-15' = {
  parent: account
  name: databaseName
  properties: {
    resource: {
      id: databaseName
    }
  }
}

resource docs 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2026-03-15' = {
  parent: database
  name: 'docs'
  properties: {
    resource: {
      id: 'docs'
      partitionKey: {
        paths: [
          '/userId'
        ]
        kind: 'Hash'
        version: 2
      }
      defaultTtl: -1
    }
  }
}

resource events 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2026-03-15' = {
  parent: database
  name: 'events'
  properties: {
    resource: {
      id: 'events'
      partitionKey: {
        paths: [
          '/userId'
        ]
        kind: 'Hash'
        version: 2
      }
      defaultTtl: eventsTtlSeconds
    }
  }
}

resource hubDataContributor 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2026-03-15' = {
  parent: account
  name: guid(account.id, hubIdentityId, dataContributorRoleId, database.name)
  properties: {
    roleDefinitionId: resourceId(
      'Microsoft.DocumentDB/databaseAccounts/sqlRoleDefinitions',
      account.name,
      dataContributorRoleId
    )
    principalId: hubPrincipalId
    scope: '${account.id}/dbs/${database.name}'
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'send-to-log-analytics'
  scope: account
  properties: {
    workspaceId: logAnalyticsId
    logs: [
      {
        category: 'ControlPlaneRequests'
        enabled: true
      }
    ]
  }
}

output id string = account.id
output name string = account.name
output endpoint string = account.properties.documentEndpoint
output databaseName string = database.name

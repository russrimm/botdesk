// Storage account for artifacts, the sandbox volume and sealed session state. Entra-only by default
// (shared-key access disabled), no public blob access, TLS 1.2.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
@description('Set true only if a consumer (for example a sandbox Azure Blob BYO volume mount) is verified to need account keys or SAS.')
param allowSharedKeyAccess bool = false
@minValue(1)
@maxValue(365)
param softDeleteDays int = 7
param containerNames array = [
  'botdesk-artifacts'
  'computer-state'
  'session-state'
]
@allowed([
  'Enabled'
  'Disabled'
])
@description('Disabled in private networking mode: blobs are then reached through the private endpoint. ARM (control plane) calls, including container creation, are not affected.')
param publicNetworkAccess string = 'Enabled'

resource storage 'Microsoft.Storage/storageAccounts@2025-08-01' = {
  name: name
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: allowSharedKeyAccess
    defaultToOAuthAuthentication: true
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    publicNetworkAccess: publicNetworkAccess
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: publicNetworkAccess == 'Disabled' ? 'Deny' : 'Allow'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2025-08-01' = {
  parent: storage
  name: 'default'
  properties: {
    deleteRetentionPolicy: {
      enabled: true
      days: softDeleteDays
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: softDeleteDays
    }
  }
}

resource containers 'Microsoft.Storage/storageAccounts/blobServices/containers@2025-08-01' = [
  for containerName in containerNames: {
    parent: blobService
    name: containerName
    properties: {
      publicAccess: 'None'
    }
  }
]

output id string = storage.id
output name string = storage.name
output blobEndpoint string = storage.properties.primaryEndpoints.blob

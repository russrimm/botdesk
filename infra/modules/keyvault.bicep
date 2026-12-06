// Key Vault (RBAC authorization, soft delete, purge protection) holding:
//   - the RSA key `vault-kek` used to wrap/unwrap per-item data keys (envelope encryption of the BotDesk Vault)
//   - app secrets written by the postprovision hook (Entra client secret, VAPID private key)
// The key is created through ARM (control plane, idempotent create-if-not-exists), so no data-plane role is needed to deploy.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
param logAnalyticsId string
@minValue(7)
@maxValue(90)
@description('Soft-delete retention. With purge protection on, a deleted vault name stays reserved for this many days.')
param softDeleteRetentionInDays int = 7
param keyName string = 'vault-kek'
@allowed([
  2048
  3072
  4096
])
param keySize int = 3072
@allowed([
  'Enabled'
  'Disabled'
])
@description('Disabled in private networking mode: the vault is then reached through its private endpoint. ARM (control plane) calls, including key and secret creation, are not affected.')
param publicNetworkAccess string = 'Enabled'

resource vault 'Microsoft.KeyVault/vaults@2026-02-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: softDeleteRetentionInDays
    enablePurgeProtection: true
    publicNetworkAccess: publicNetworkAccess
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: publicNetworkAccess == 'Disabled' ? 'Deny' : 'Allow'
    }
  }
}

resource keyEncryptionKey 'Microsoft.KeyVault/vaults/keys@2026-02-01' = {
  parent: vault
  name: keyName
  properties: {
    kty: 'RSA'
    keySize: keySize
    keyOps: [
      'wrapKey'
      'unwrapKey'
    ]
    attributes: {
      enabled: true
    }
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'send-to-log-analytics'
  scope: vault
  properties: {
    workspaceId: logAnalyticsId
    logs: [
      {
        categoryGroup: 'audit'
        enabled: true
      }
    ]
  }
}

output id string = vault.id
output name string = vault.name
output vaultUri string = vault.properties.vaultUri
output keyName string = keyEncryptionKey.name

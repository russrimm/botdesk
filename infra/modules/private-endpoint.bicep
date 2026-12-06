// One private endpoint for one sub-resource of a data store, registered in the matching private DNS zone so the service's
// normal hostname resolves to the private address inside the virtual network.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
param subnetId string
param targetResourceId string
@description('Sub-resource (group ID) to expose: vault (Key Vault), blob (Storage) or Sql (Cosmos DB for NoSQL).')
param groupId string
param privateDnsZoneId string

resource endpoint 'Microsoft.Network/privateEndpoints@2025-05-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    subnet: {
      id: subnetId
    }
    privateLinkServiceConnections: [
      {
        name: name
        properties: {
          privateLinkServiceId: targetResourceId
          groupIds: [
            groupId
          ]
        }
      }
    ]
  }
}

resource dnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2025-05-01' = {
  parent: endpoint
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'zone'
        properties: {
          privateDnsZoneId: privateDnsZoneId
        }
      }
    ]
  }
}

output id string = endpoint.id

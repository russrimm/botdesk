// Virtual network for private networking mode (ENABLE_PRIVATE_NETWORKING). One subnet is delegated to the Container Apps
// environment, one holds the private endpoints, and the private DNS zones that resolve the data-store endpoints to those
// private addresses are linked to the network. Zone names are the Azure public-cloud private link zones.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
param addressPrefix string = '10.40.0.0/16'
@description('Delegated to Microsoft.App/environments. A workload-profiles environment needs at least a /27; a /26 leaves room for replicas.')
param environmentSubnetPrefix string = '10.40.0.0/26'
param privateEndpointSubnetPrefix string = '10.40.1.0/27'

var dnsZoneNames = [
  'privatelink.vaultcore.azure.net'
  'privatelink.blob.${environment().suffixes.storage}'
  'privatelink.documents.azure.com'
]

resource vnet 'Microsoft.Network/virtualNetworks@2025-05-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    addressSpace: {
      addressPrefixes: [
        addressPrefix
      ]
    }
    subnets: [
      {
        name: 'snet-environment'
        properties: {
          addressPrefix: environmentSubnetPrefix
          delegations: [
            {
              name: 'Microsoft.App.environments'
              properties: {
                serviceName: 'Microsoft.App/environments'
              }
            }
          ]
        }
      }
      {
        name: 'snet-private-endpoints'
        properties: {
          addressPrefix: privateEndpointSubnetPrefix
        }
      }
    ]
  }
}

resource zones 'Microsoft.Network/privateDnsZones@2024-06-01' = [
  for zone in dnsZoneNames: {
    name: zone
    location: 'global'
    tags: tags
  }
]

resource links 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [
  for (zone, index) in dnsZoneNames: {
    parent: zones[index]
    name: 'link-${name}'
    location: 'global'
    tags: tags
    properties: {
      registrationEnabled: false
      virtualNetwork: {
        id: vnet.id
      }
    }
  }
]

output environmentSubnetId string = vnet.properties.subnets[0].id
output privateEndpointSubnetId string = vnet.properties.subnets[1].id
output keyVaultZoneId string = zones[0].id
output blobZoneId string = zones[1].id
output cosmosZoneId string = zones[2].id

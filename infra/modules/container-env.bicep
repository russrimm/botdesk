// Container Apps environment (workload-profiles environment with the Consumption profile). Custom-container session
// pools require a workload-profiles-enabled environment. Logs go to Log Analytics.
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
param logAnalyticsName string
@description('Subnet delegated to Microsoft.App/environments. When set, the environment is created inside that virtual network (ingress stays external). It cannot be added to or removed from an existing environment.')
param infrastructureSubnetId string = ''

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2025-07-01' existing = {
  name: logAnalyticsName
}

resource environment 'Microsoft.App/managedEnvironments@2026-01-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
    vnetConfiguration: empty(infrastructureSubnetId)
      ? null
      : {
          infrastructureSubnetId: infrastructureSubnetId
          internal: false
        }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
    zoneRedundant: false
  }
}

output id string = environment.id
output name string = environment.name
output defaultDomain string = environment.properties.defaultDomain

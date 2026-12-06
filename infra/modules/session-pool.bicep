// ACA dynamic session pool (custom container) = the ephemeral computer backend `aca-session`.
// Each session runs the computer image in its own Hyper-V sandbox. The API refuses 0 ready instances, and a custom-container
// pool runs on dedicated 16-vCPU compute that is billed while any session is ready or active, so this pool costs money even
// when nobody uses it: main.bicep deploys it only when `enableSessionPool` is true. The pool identity is used by the
// platform to pull from ACR and is not exposed to the session container (managedIdentitySettings lifecycle None).
targetScope = 'resourceGroup'

param name string
param location string
param tags object = {}
param environmentId string
@description('Resource ID of the user-assigned identity (id-sandboxes). It needs AcrPull on the registry.')
param identityId string
param acrLoginServer string
@description('Computer image (for example myacr.azurecr.io/computer:abc123). Empty keeps a public placeholder until the postprovision hook builds and wires the real image.')
param image string = ''
@description('Port the computer-server listens on inside the session container. Ignored while the placeholder image is used.')
@minValue(1)
@maxValue(65535)
param targetPort int = 8080
@minValue(2)
param maxConcurrentSessions int = 10
@minValue(300)
@maxValue(3600)
@description('Idle time before a session is destroyed (service range 300-3600 s).')
param cooldownPeriodInSeconds int = 1800
@minValue(1)
@description('Sessions kept ready. The service requires at least 1 and fewer than maxConcurrentSessions.')
param readySessionInstances int = 1

var usePlaceholder = empty(image)
var placeholderImage = 'mcr.microsoft.com/k8se/quickstart:latest'
var placeholderPort = 80

var registryCredentials = usePlaceholder
  ? {}
  : {
      registryCredentials: {
        server: acrLoginServer
        identity: identityId
      }
    }

resource sessionPool 'Microsoft.App/sessionPools@2026-01-01' = {
  name: name
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    poolManagementType: 'Dynamic'
    containerType: 'CustomContainer'
    customContainerTemplate: union(
      {
        containers: [
          {
            name: 'computer'
            image: usePlaceholder ? placeholderImage : image
            resources: {
              cpu: 2
              memory: '4Gi'
            }
            env: [
              {
                name: 'PORT'
                value: string(usePlaceholder ? placeholderPort : targetPort)
              }
            ]
          }
        ]
        ingress: {
          targetPort: usePlaceholder ? placeholderPort : targetPort
        }
      },
      registryCredentials
    )
    dynamicPoolConfiguration: {
      lifecycleConfiguration: {
        lifecycleType: 'Timed'
        cooldownPeriodInSeconds: cooldownPeriodInSeconds
      }
    }
    scaleConfiguration: {
      maxConcurrentSessions: maxConcurrentSessions
      readySessionInstances: readySessionInstances
    }
    sessionNetworkConfiguration: {
      status: 'EgressEnabled'
    }
    managedIdentitySettings: [
      {
        identity: identityId
        lifecycle: 'None'
      }
    ]
  }
}

output id string = sessionPool.id
output name string = sessionPool.name
output managementEndpoint string = sessionPool.properties.poolManagementEndpoint

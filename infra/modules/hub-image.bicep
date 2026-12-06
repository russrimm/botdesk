// Reads the image the hub container app currently runs, so re-provisioning keeps what `azd deploy` shipped instead of
// resetting it to the placeholder. Lives in its own module so the app resource never references itself.
// azd sets SERVICE_HUB_RESOURCE_EXISTS; the postprovision hook also sets it after the first successful provision.
targetScope = 'resourceGroup'

param name string
@description('True when the container app already exists.')
param exists bool
@description('Image used when the app does not exist yet (public placeholder).')
param fallbackImage string

resource existingApp 'Microsoft.App/containerApps@2026-01-01' existing = if (exists) {
  name: name
}

output image string = exists ? (existingApp.?properties.?template.?containers[?0].?image ?? fallbackImage) : fallbackImage

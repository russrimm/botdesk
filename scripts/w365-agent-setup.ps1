#Requires -Version 7.0
<#
.SYNOPSIS
  Creates the Microsoft Entra Agent ID objects that the BotDesk Windows 365 for Agents gateway route signs in as (idempotent).

.DESCRIPTION
  Each object is found by name first and reused when it already exists, so the script is safe to run again.
  1. An agent identity blueprint (multi-instance), with the signed-in administrator as sponsor and owner.
  2. A federated identity credential on the blueprint for the hub's managed identity (only with -HubIdentityPrincipalId), so the
     hub signs in as the blueprint without a stored secret.
  3. The blueprint's service principal, with the Microsoft Graph application permission AgentIdUser.ReadWrite.IdentityParentedBy.
  4. An agent identity and its agent user (a user object that is one to one with the identity; no license, mailbox or Teams).
  5. A delegated permission grant that lets the agent identity act as the agent user on one Agent 365 MCP server (by default
     mcp_W365ComputerUse). Its audience and scope come from the Agent 365 discovery endpoint, the same source the Agent 365 CLI uses.
  Creating the identity and the user needs the blueprint's own token, so the script adds a client secret to the blueprint for two
  hours, uses it, and removes it again (also when a step fails). The secret is never printed or stored.
  It does NOT create a Cloud PC pool, a provisioning policy or a spending policy: those cost money (docs/INFRA.md, section 10).
  Microsoft Graph is called over REST with the Azure CLI token of the signed-in administrator. Run `az login` as a Global
  Administrator first. Tokens and secrets are never printed.

.PARAMETER TenantId
  Directory (tenant) ID. Default: the tenant of the Azure CLI session.

.PARAMETER SponsorUserId
  Object ID of the user that sponsors and owns the objects. Default: the signed-in user.

.PARAMETER AgentUserDomain
  Domain of the agent user's user principal name. Default: the tenant's default domain.

.PARAMETER Name
  Prefix of the display names: "<Name> Agent Blueprint", "<Name> Computer Agent". Default: BotDesk.

.PARAMETER AgentUserAlias
  Local part of the agent user's user principal name. Default: botdesk-agent.

.PARAMETER HubIdentityPrincipalId
  Principal ID of the hub's user-assigned managed identity (output SERVICE_HUB_IDENTITY_PRINCIPAL_ID of the azd environment).
  Adds it as a federated identity credential on the blueprint.

.PARAMETER McpServer
  Agent 365 MCP server the agent identity may use. Default: mcp_W365ComputerUse.
#>
[CmdletBinding()]
param(
    [string]$TenantId,
    [string]$SponsorUserId,
    [string]$AgentUserDomain,
    [string]$Name = 'BotDesk',
    [string]$AgentUserAlias = 'botdesk-agent',
    [string]$HubIdentityPrincipalId,
    [string]$McpServer = 'mcp_W365ComputerUse'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$GraphAppId = '00000003-0000-0000-c000-000000000000'
$AgentUserRole = 'AgentIdUser.ReadWrite.IdentityParentedBy'
# The shared Agent 365 Tools application: the audience of the token that calls the discovery endpoint.
$ToolsAppId = 'ea9ffc3e-8a23-4a7d-836d-234d7c7565c1'
$DiscoveryUrl = 'https://agent365.svc.cloud.microsoft/agents/v2/discoverMCPServers'
$FederatedCredentialName = 'botdesk-hub'

function Write-Step([string]$Message) {
    Write-Host "  $Message"
}

function Get-CliToken([string]$Resource) {
    $token = az account get-access-token --resource $Resource --query accessToken --output tsv 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($token -join ''))) {
        throw "Could not get a token for $Resource. Sign in with 'az login' as a Global Administrator first."
    }
    return ($token -join '').Trim()
}

function Get-Prop($Object, [string]$PropertyName) {
    $property = $Object.PSObject.Properties[$PropertyName]
    if ($property) { return $property.Value }
    return $null
}

# Microsoft Graph over REST. -RetryOn lists HTTP statuses worth repeating while a new object replicates (Entra is eventually
# consistent: a service principal or user created a moment ago can answer 404 for several seconds).
function Invoke-Graph {
    param(
        [Parameter(Mandatory)][string]$Method,
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Token,
        $Body,
        [int[]]$RetryOn = @(),
        [int]$Attempts = 1,
        [switch]$NullOn404
    )
    $uri = if ($Path -match '^https://') { $Path } else { "https://graph.microsoft.com$Path" }
    $request = @{
        Method      = $Method
        Uri         = $uri
        Headers     = @{ Authorization = "Bearer $Token"; 'OData-Version' = '4.0' }
        ContentType = 'application/json'
    }
    if ($null -ne $Body) { $request.Body = $Body | ConvertTo-Json -Depth 8 -Compress }
    for ($attempt = 1; ; $attempt++) {
        try {
            return Invoke-RestMethod @request
        } catch {
            $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
            if ($status -eq 404 -and $NullOn404) { return $null }
            if ($attempt -lt $Attempts -and $RetryOn -contains $status) {
                Start-Sleep -Seconds 6
                continue
            }
            $detail = if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { $_.Exception.Message }
            throw "Microsoft Graph $Method $Path failed (HTTP $status): $detail"
        }
    }
}

function Get-TokenRoles([string]$Jwt) {
    $payload = $Jwt.Split('.')[1].Replace('-', '+').Replace('_', '/')
    $payload += '=' * ((4 - $payload.Length % 4) % 4)
    $claims = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
    $roles = Get-Prop $claims 'roles'
    if ($null -eq $roles) { return @() }
    return @($roles)
}

# The blueprint's own Microsoft Graph token. A new secret and a new role assignment take a short while to become effective, so
# this repeats until the token works and carries the role.
function Get-BlueprintToken([string]$Tenant, [string]$ClientId, [string]$Secret, [string]$RequiredRole) {
    $deadline = (Get-Date).AddMinutes(4)
    while ($true) {
        try {
            $response = Invoke-RestMethod -Method Post -Uri "https://login.microsoftonline.com/$Tenant/oauth2/v2.0/token" -Body @{
                client_id     = $ClientId
                client_secret = $Secret
                scope         = 'https://graph.microsoft.com/.default'
                grant_type    = 'client_credentials'
            }
            if ((Get-TokenRoles $response.access_token) -contains $RequiredRole) { return $response.access_token }
            $why = "the token does not carry $RequiredRole yet"
        } catch {
            $code = [regex]::Match([string]$_.ErrorDetails.Message, 'AADSTS\d+').Value
            $why = if ($code) { "Microsoft Entra ID answered $code" } else { 'Microsoft Entra ID did not answer' }
        }
        if ((Get-Date) -gt $deadline) { throw "Could not get a usable blueprint token: $why." }
        Start-Sleep -Seconds 8
    }
}

Write-Host 'BotDesk: Entra agent identity setup for Windows 365 for Agents'

$adminToken = Get-CliToken 'https://graph.microsoft.com'
if (-not $TenantId) { $TenantId = (az account show --query tenantId --output tsv) -join '' }
$TenantId = $TenantId.Trim()
if (-not $SponsorUserId) { $SponsorUserId = (Invoke-Graph GET '/v1.0/me?$select=id' $adminToken).id }
if (-not $AgentUserDomain) {
    $domains = Invoke-Graph GET '/v1.0/domains?$select=id,isDefault' $adminToken
    $AgentUserDomain = (@($domains.value) | Where-Object { $_.isDefault } | Select-Object -First 1).id
}
$sponsor = "https://graph.microsoft.com/v1.0/users/$SponsorUserId"
$blueprintName = "$Name Agent Blueprint"
$identityName = "$Name Computer Agent"
$upn = "$AgentUserAlias@$AgentUserDomain"
Write-Host "Tenant $TenantId, sponsor $SponsorUserId, agent user $upn"

Write-Host '[1/5] Agent identity blueprint'
$filter = [uri]::EscapeDataString("displayName eq '$blueprintName'")
$found = Invoke-Graph GET "/v1.0/applications/microsoft.graph.agentIdentityBlueprint?`$filter=$filter&`$select=id,appId,displayName" $adminToken
$blueprint = @($found.value) | Select-Object -First 1
if ($blueprint) {
    Write-Step "found $($blueprint.displayName)"
} else {
    $blueprint = Invoke-Graph POST '/v1.0/applications/microsoft.graph.agentIdentityBlueprint' $adminToken @{
        '@odata.type'         = 'Microsoft.Graph.AgentIdentityBlueprint'
        displayName           = $blueprintName
        'sponsors@odata.bind' = @($sponsor)
        'owners@odata.bind'   = @($sponsor)
    }
    Write-Step "created $blueprintName"
}

Write-Host '[2/5] Federated identity credential for the hub'
if ($HubIdentityPrincipalId) {
    $issuer = "https://login.microsoftonline.com/$TenantId/v2.0"
    $credentials = Invoke-Graph GET "/v1.0/applications/$($blueprint.id)/federatedIdentityCredentials" $adminToken -RetryOn 404 -Attempts 8
    $existing = @($credentials.value) | Where-Object { $_.issuer -eq $issuer -and $_.subject -eq $HubIdentityPrincipalId }
    if ($existing) {
        Write-Step "found $(@($existing)[0].name)"
    } else {
        $null = Invoke-Graph POST "/v1.0/applications/$($blueprint.id)/federatedIdentityCredentials" $adminToken @{
            name      = $FederatedCredentialName
            issuer    = $issuer
            subject   = $HubIdentityPrincipalId
            audiences = @('api://AzureADTokenExchange')
        }
        Write-Step "created $FederatedCredentialName"
    }
} else {
    Write-Step 'skipped (no -HubIdentityPrincipalId): add the hub identity as a federated credential later, see docs/INFRA.md'
}

Write-Host '[3/5] Blueprint service principal and permission to create agent users'
$principals = Invoke-Graph GET "/v1.0/servicePrincipals?`$filter=appId eq '$($blueprint.appId)'&`$select=id,appId" $adminToken
$blueprintSp = @($principals.value) | Select-Object -First 1
if (-not $blueprintSp) {
    $blueprintSp = Invoke-Graph POST '/v1.0/servicePrincipals/microsoft.graph.agentIdentityBlueprintPrincipal' $adminToken @{ appId = $blueprint.appId } -RetryOn 400, 404 -Attempts 8
    Write-Step 'created the service principal'
} else {
    Write-Step 'found the service principal'
}
$graphSps = Invoke-Graph GET "/v1.0/servicePrincipals?`$filter=appId eq '$GraphAppId'&`$select=id,appRoles" $adminToken
$graphSp = @($graphSps.value)[0]
$role = @($graphSp.appRoles) | Where-Object { $_.value -eq $AgentUserRole -and $_.allowedMemberTypes -contains 'Application' } | Select-Object -First 1
if (-not $role) { throw "Microsoft Graph in this tenant has no application permission $AgentUserRole." }
$assignments = Invoke-Graph GET "/v1.0/servicePrincipals/$($blueprintSp.id)/appRoleAssignments" $adminToken -RetryOn 404 -Attempts 8
if (@($assignments.value) | Where-Object { $_.appRoleId -eq $role.id -and $_.resourceId -eq $graphSp.id }) {
    Write-Step "$AgentUserRole already granted"
} else {
    $null = Invoke-Graph POST "/v1.0/servicePrincipals/$($blueprintSp.id)/appRoleAssignments" $adminToken @{
        principalId = $blueprintSp.id
        resourceId  = $graphSp.id
        appRoleId   = $role.id
    } -RetryOn 400, 404 -Attempts 8
    Write-Step "granted $AgentUserRole (admin consent)"
}

Write-Host '[4/5] Agent identity and agent user'
$secretKeyId = $null
try {
    $identity = $null
    $filter = [uri]::EscapeDataString("displayName eq '$identityName'")
    $candidates = Invoke-Graph GET "/beta/servicePrincipals/microsoft.graph.agentIdentity?`$filter=$filter&`$select=id,appId,displayName,agentIdentityBlueprintId" $adminToken
    $identity = @($candidates.value) | Where-Object { (Get-Prop $_ 'agentIdentityBlueprintId') -in @($null, $blueprint.appId) } | Select-Object -First 1
    $user = Invoke-Graph GET "/v1.0/users/$([uri]::EscapeDataString($upn))?`$select=id,userPrincipalName" $adminToken -NullOn404

    if (-not $identity -or -not $user) {
        # The blueprint creates its own children, so it needs its own token: a secret that lives for two hours and is removed below.
        $secret = Invoke-Graph POST "/v1.0/applications/$($blueprint.id)/addPassword" $adminToken @{
            passwordCredential = @{
                displayName   = 'botdesk-setup (temporary)'
                endDateTime   = (Get-Date).ToUniversalTime().AddHours(2).ToString('o')
            }
        } -RetryOn 404 -Attempts 8
        $secretKeyId = $secret.keyId
        $blueprintToken = Get-BlueprintToken $TenantId $blueprint.appId $secret.secretText $AgentUserRole
        $secret = $null

        if (-not $identity) {
            $identity = Invoke-Graph POST '/beta/servicePrincipals/microsoft.graph.agentIdentity' $blueprintToken @{
                displayName              = $identityName
                agentIdentityBlueprintId = $blueprint.appId
                'sponsors@odata.bind'    = @($sponsor)
                'owners@odata.bind'      = @($sponsor)
            }
            Write-Step "created agent identity $identityName"
        }
        if (-not $user) {
            $user = Invoke-Graph POST '/v1.0/users/microsoft.graph.agentUser' $blueprintToken @{
                accountEnabled    = $true
                displayName       = $identityName
                mailNickname      = $AgentUserAlias
                userPrincipalName = $upn
                identityParentId  = $identity.id
            } -RetryOn 400, 403, 404 -Attempts 10
            Write-Step "created agent user $upn"
        }
    }
    if (-not $identity) { throw 'The agent identity does not exist.' }
    Write-Step "agent identity $($identity.id), agent user $($user.id)"
} finally {
    if ($secretKeyId) {
        try {
            $null = Invoke-Graph POST "/v1.0/applications/$($blueprint.id)/removePassword" $adminToken @{ keyId = $secretKeyId }
            Write-Step 'removed the temporary blueprint secret'
        } catch {
            Write-Warning "Could not remove the temporary secret (key $secretKeyId) from the blueprint. Remove it in the Entra admin center."
        }
    }
}

Write-Host "[5/5] Let the agent identity use $McpServer"
$toolsToken = Get-CliToken $ToolsAppId
$listing = Invoke-RestMethod -Method Get -Uri $DiscoveryUrl -Headers @{ Authorization = "Bearer $toolsToken" }
$servers = if ($listing -is [array]) { $listing } else { $listing.mcpServers }
$server = @($servers) | Where-Object { $_.mcpServerName -eq $McpServer } | Select-Object -First 1
if (-not $server) { throw "The Agent 365 discovery endpoint does not list $McpServer." }
$resourceApps = Invoke-Graph GET "/v1.0/servicePrincipals?`$filter=appId eq '$($server.audience)'&`$select=id,displayName,oauth2PermissionScopes" $adminToken
$resource = @($resourceApps.value) | Select-Object -First 1
if (-not $resource) {
    $resource = Invoke-Graph POST '/v1.0/servicePrincipals' $adminToken @{ appId = $server.audience }
    Write-Step "created the service principal of application $($server.audience)"
}
if (-not (@($resource.oauth2PermissionScopes) | Where-Object { $_.value -eq $server.scope })) {
    throw "$($resource.displayName) does not expose the scope $($server.scope)."
}
$grants = Invoke-Graph GET "/v1.0/oauth2PermissionGrants?`$filter=clientId eq '$($identity.id)' and resourceId eq '$($resource.id)'" $adminToken
$grant = @($grants.value) | Select-Object -First 1
if ($grant) {
    if (@($grant.scope -split ' ') -contains $server.scope) {
        Write-Step "$($server.scope) on $($resource.displayName) already granted"
    } else {
        $null = Invoke-Graph PATCH "/v1.0/oauth2PermissionGrants/$($grant.id)" $adminToken @{ scope = ("$($grant.scope) $($server.scope)").Trim() }
        Write-Step "added $($server.scope) to the grant on $($resource.displayName)"
    }
} else {
    $null = Invoke-Graph POST '/v1.0/oauth2PermissionGrants' $adminToken @{
        clientId    = $identity.id
        consentType = 'AllPrincipals'
        resourceId  = $resource.id
        scope       = $server.scope
    } -RetryOn 400, 404 -Attempts 8
    Write-Step "granted $($server.scope) on $($resource.displayName)"
}

$tokenScope = "$($server.audience)/$($server.scope)"
$agentIdentityClientId = if (Get-Prop $identity 'appId') { $identity.appId } else { $identity.id }
Write-Host ''
Write-Host 'Done. Settings for the hub (azd env set ...):'
Write-Host "  W365_ROUTE             gateway"
Write-Host "  W365_BLUEPRINT_ID      $($blueprint.appId)"
Write-Host "  W365_AGENT_IDENTITY_ID $agentIdentityClientId"
Write-Host "  W365_AGENT_USER        $upn"
Write-Host "  W365_TOKEN_SCOPE       $tokenScope   (optional: the hub's default for $McpServer)"
Write-Host ''
Write-Host 'Still to do by hand (costs money, so the script does not do it): a Cloud PC agent pool that includes the agent user, and a'
Write-Host 'Copilot Credits spending policy that covers it. See docs/INFRA.md, section 10.'

[pscustomobject]@{
    tenantId          = $TenantId
    blueprintObjectId = $blueprint.id
    blueprintAppId    = $blueprint.appId
    agentIdentityId   = $agentIdentityClientId
    agentUserObjectId = $user.id
    agentUserUpn      = $upn
    tokenScope        = $tokenScope
}

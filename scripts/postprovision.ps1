#Requires -Version 7.0
<#
.SYNOPSIS
  BotDesk azd postprovision hook (idempotent): everything Bicep cannot do.

.DESCRIPTION
  1. Entra app registration for Container Apps authentication (single tenant), service principal, redirect URI. Microsoft Graph
     is called over REST with the token of the identity running azd (fallback: the Azure CLI token), not through `az ad`, whose
     Graph token Continuous Access Evaluation can challenge (TokenCreatedWithOutdatedPolicies) until `az login` is repeated.
  2. Client secret -> Key Vault (created once; BOTDESK_ROTATE_ENTRA_SECRET=true rotates), wired into the container app as a
     Key Vault secret reference and into the auth configuration (az containerapp auth microsoft update).
  3. Web-push VAPID key pair -> Key Vault, wired into the hub environment.
  Key Vault secrets are written through ARM (control plane), never the vault's data plane: with public network access disabled
  (private networking mode, or forced by policy) the machine running azd cannot reach the data plane.
  4. Linux desktop image: az acr build from src/computer-server/Dockerfile (skipped when the Dockerfile does not exist yet).
  5. Session pool image/port update and hub environment variables (SANDBOX_IMAGE, VAPID_*).
  6. Writes ENTRA_CLIENT_ID, VAPID_PUBLIC_KEY, SANDBOX_IMAGE, COMPUTER_SERVER_PORT and SERVICE_HUB_RESOURCE_EXISTS to the azd
     environment so the next `azd provision` (Bicep) declares the same state.
  Secret values are never printed or logged.

  Switches (environment variables):
    BOTDESK_SKIP_HOOKS=true              skip every BotDesk hook
    BOTDESK_HOOK_DRY_RUN=true            print the mutating commands instead of running them (reads still run)
    BOTDESK_SKIP_ENTRA=true              skip steps 1-2 (the hub stays fail-closed: AUTH_MODE=entra without Easy Auth rejects requests)
    BOTDESK_SKIP_VAPID=true              skip step 3
    BOTDESK_SKIP_IMAGE_BUILD=true        skip steps 4-5 image work
    BOTDESK_FORCE_IMAGE_BUILD=true       rebuild the computer image even if its content tag already exists
    BOTDESK_ROTATE_ENTRA_SECRET=true     add a new client secret and store it as the new Key Vault version
    BOTDESK_ENTRA_SECRET_YEARS=1         lifetime of a new client secret
    ENTRA_CLIENT_ID                      adopt this app registration instead of looking it up by display name
    AUTH_EXCLUDED_PATHS / AUTH_UNAUTHENTICATED_ACTION   same values as infra/main.parameters.json
    COMPUTER_DOCKERFILE / COMPUTER_BUILD_CONTEXT / COMPUTER_SERVER_PORT   computer image inputs
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# `az acr build` streams the remote build log and crashes with UnicodeEncodeError ('charmap' codec) on Windows when a log line
# has a character outside the console code page and stdout is redirected (the remote build itself keeps running). UTF-8 end to
# end avoids it.
$env:PYTHONIOENCODING = 'utf-8'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { $null = $_ }

function Test-Flag([string]$Name) {
    return ([Environment]::GetEnvironmentVariable($Name) -match '^(1|true|yes|y|on)$')
}

function Get-Setting([string]$Name, [string]$Default = '') {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) { return $Default }
    return $value.Trim()
}

function Get-RequiredSetting([string]$Name) {
    $value = Get-Setting $Name
    if (-not $value) {
        throw "$Name is not set. Run this hook through azd (azd provision / azd up) so provisioning outputs are loaded into the environment."
    }
    return $value
}

function Write-Step([string]$Message) { Write-Host "postprovision: $Message" }

if (Test-Flag 'BOTDESK_SKIP_HOOKS') {
    Write-Host 'postprovision: skipped (BOTDESK_SKIP_HOOKS)'
    exit 0
}

$script:DryRun = Test-Flag 'BOTDESK_HOOK_DRY_RUN'
$script:SubscriptionId = Get-RequiredSetting 'AZURE_SUBSCRIPTION_ID'
Set-Location (Resolve-Path (Join-Path $PSScriptRoot '..'))

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    throw 'Azure CLI (az) is required by the BotDesk hooks. Install it from https://aka.ms/installazurecli or set BOTDESK_SKIP_HOOKS=true.'
}

# Runs az and returns trimmed stdout. Mutating calls are only printed in dry-run mode. Never pass secrets in -Display.
# -Stream shows long-running output (for example `az acr build` logs) live instead of capturing it.
function Invoke-Az {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][AllowEmptyString()][string[]]$Arguments,
        [switch]$Mutating,
        [switch]$AllowFailure,
        [switch]$Quiet,
        [switch]$Stream,
        [string]$Display
    )
    if ($Mutating -and $script:DryRun) {
        $shown = if ($Display) { $Display } else { $Arguments -join ' ' }
        Write-Host "  [dry-run] az $shown"
        return ''
    }
    $full = $Arguments + @('--subscription', $script:SubscriptionId)
    $out = $null
    if ($Stream) { & az @full | Out-Host }
    elseif ($Quiet) { $out = & az @full 2>$null }
    else { $out = & az @full }
    if ($LASTEXITCODE -ne 0) {
        if ($AllowFailure) { return $null }
        throw "az $($Arguments[0]) $($Arguments[1]) failed (exit code $LASTEXITCODE)."
    }
    return ($out | Out-String).Trim()
}

function Invoke-WithRetry {
    param([Parameter(Mandatory)][scriptblock]$Action, [Parameter(Mandatory)][string]$What, [int]$Attempts = 24, [int]$DelaySeconds = 20)
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        try { return & $Action }
        catch {
            if ($attempt -eq $Attempts) { throw }
            Write-Host "  $What not ready (attempt $attempt/$Attempts): $($_.Exception.Message) Retrying in ${DelaySeconds}s; new role assignments can take a few minutes to propagate."
            Start-Sleep -Seconds $DelaySeconds
        }
    }
}

# Access tokens for REST calls. The identity running azd is the one that provisioned, so its token comes first; the Azure CLI
# token is the fallback. Tokens are cached for ten minutes.
$script:Tokens = @{}
function Get-AccessToken {
    param([Parameter(Mandatory)][string]$Resource)
    $cached = $script:Tokens[$Resource]
    if ($cached -and $cached.At -gt [DateTime]::UtcNow.AddMinutes(-10)) { return $cached.Token }
    $token = ''
    if (Get-Command azd -ErrorAction SilentlyContinue) {
        $json = & azd auth token --scope "$Resource/.default" --tenant-id $script:TenantId --output json 2>$null
        if ($LASTEXITCODE -eq 0 -and $json) { $token = [string](($json | Out-String | ConvertFrom-Json).token) }
    }
    if (-not $token) {
        $token = [string](& az account get-access-token --resource $Resource --tenant $script:TenantId --query accessToken -o tsv 2>$null)
        if ($LASTEXITCODE -ne 0) { $token = '' }
    }
    $token = $token.Trim()
    if (-not $token) {
        throw "Could not get an access token for $Resource. Sign in again with 'azd auth login' (and 'az login --scope $Resource//.default' if the Azure CLI reports a Continuous Access Evaluation challenge), then re-run."
    }
    $script:Tokens[$Resource] = @{ Token = $token; At = [DateTime]::UtcNow }
    return $token
}

# REST call with a bearer token. Errors carry the service's own code and message; -AllowNotFound turns a 404 into $null.
function Invoke-Rest {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateSet('GET', 'POST', 'PUT', 'PATCH')][string]$Method,
        [Parameter(Mandatory, Position = 1)][string]$Uri,
        [Parameter(Mandatory)][string]$Resource,
        [object]$Body,
        [switch]$AllowNotFound
    )
    $request = @{
        Method = $Method; Uri = $Uri; ContentType = 'application/json'; ErrorAction = 'Stop'
        Headers = @{ Authorization = "Bearer $(Get-AccessToken -Resource $Resource)" }
    }
    if ($null -ne $Body) { $request.Body = ConvertTo-Json -InputObject $Body -Depth 10 -Compress }
    try { return Invoke-RestMethod @request }
    catch {
        $failure = $_
        $status = 0
        $response = $failure.Exception.PSObject.Properties['Response']
        if ($response -and $response.Value) { $status = [int]$response.Value.StatusCode }
        if ($AllowNotFound -and $status -eq 404) { return $null }
        $detail = $failure.Exception.Message
        if ($failure.ErrorDetails -and $failure.ErrorDetails.Message) {
            $detail = $failure.ErrorDetails.Message
            try {
                $parsed = $failure.ErrorDetails.Message | ConvertFrom-Json
                if ($parsed.PSObject.Properties['error'] -and $parsed.error) { $detail = "$($parsed.error.code): $($parsed.error.message)" }
            }
            catch { $null = $_ }
        }
        throw "$Method $Uri failed (HTTP $status): $detail"
    }
}

function Invoke-Graph {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Method,
        [Parameter(Mandatory, Position = 1)][string]$Path,
        [object]$Body,
        [switch]$AllowNotFound
    )
    Invoke-Rest $Method "https://graph.microsoft.com/v1.0/$Path" -Resource 'https://graph.microsoft.com' -Body $Body -AllowNotFound:$AllowNotFound
}

# Key Vault secrets through ARM. ARM never returns a secret's value, so this can only check existence and write.
function Get-KeyVaultSecretArmUri([string]$Vault, [string]$Name) {
    return "https://management.azure.com/subscriptions/$($script:SubscriptionId)/resourceGroups/$resourceGroup/providers/Microsoft.KeyVault/vaults/$Vault/secrets/${Name}?api-version=2024-11-01"
}

# Returns the secret's data-plane URI, or $null when it does not exist.
function Get-KeyVaultSecretUri([string]$Vault, [string]$Name) {
    $secret = Invoke-Rest GET (Get-KeyVaultSecretArmUri $Vault $Name) -Resource 'https://management.azure.com' -AllowNotFound
    if (-not $secret) { return $null }
    return [string]$secret.properties.secretUri
}

function Set-KeyVaultSecret([string]$Vault, [string]$Name, [string]$Value, $ExpiresUtc = $null, [string]$DisplayValue = '<hidden>') {
    if ($script:DryRun) { Write-Host "  [dry-run] key vault secret set $Vault/$Name (ARM; value $DisplayValue)"; return }
    $attributes = @{ enabled = $true }
    if ($ExpiresUtc) { $attributes.exp = [DateTimeOffset]::new([DateTime]$ExpiresUtc).ToUnixTimeSeconds() }
    [void](Invoke-Rest PUT (Get-KeyVaultSecretArmUri $Vault $Name) -Resource 'https://management.azure.com' `
        -Body @{ properties = @{ value = $Value; contentType = 'text/plain'; attributes = $attributes } })
}

function Set-AzdEnv([string]$Name, [string]$Value) {
    if ($script:DryRun) { Write-Host "  [dry-run] azd env set $Name <value>"; return }
    & azd env set $Name $Value -e $script:EnvName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "azd env set $Name failed." }
}

# ---- Inputs from provisioning outputs -------------------------------------------------------------------------------
$script:EnvName = Get-RequiredSetting 'AZURE_ENV_NAME'
$resourceGroup = Get-RequiredSetting 'AZURE_RESOURCE_GROUP'
$appName = Get-RequiredSetting 'SERVICE_HUB_NAME'
$fqdn = Get-RequiredSetting 'SERVICE_HUB_FQDN'
$keyVault = Get-RequiredSetting 'AZURE_KEY_VAULT_NAME'
$keyVaultEndpoint = Get-RequiredSetting 'AZURE_KEY_VAULT_ENDPOINT'
$registryName = Get-RequiredSetting 'AZURE_CONTAINER_REGISTRY_NAME'
$registryServer = Get-RequiredSetting 'AZURE_CONTAINER_REGISTRY_ENDPOINT'
$poolName = Get-Setting 'SESSION_POOL_NAME'   # empty unless ENABLE_SESSION_POOL=true
$hubIdentityId = Get-RequiredSetting 'AZURE_USER_ASSIGNED_IDENTITY_HUB_ID'
$sandboxIdentityId = Get-RequiredSetting 'AZURE_USER_ASSIGNED_IDENTITY_SANDBOXES_ID'
$tenantId = Get-RequiredSetting 'AZURE_TENANT_ID'
$script:TenantId = $tenantId
if (-not $keyVaultEndpoint.EndsWith('/')) { $keyVaultEndpoint += '/' }

$entraSecretName = 'entra-client-secret'
$vapidSecretName = 'vapid-private-key'
$vapidPublicSecretName = 'vapid-public-key'

if ($script:DryRun) { Write-Step 'DRY RUN: mutating commands are printed, not executed' }

# ---- 1-2. Entra app registration, client secret in Key Vault, Easy Auth ------------------------------------------------
$entraClientId = ''
if (Test-Flag 'BOTDESK_SKIP_ENTRA') {
    Write-Step 'skipping Entra app registration (BOTDESK_SKIP_ENTRA). The hub rejects requests until Container Apps authentication is configured.'
}
else {
    $displayName = "BotDesk ($($script:EnvName))"
    $redirectUri = "https://$fqdn/.auth/login/aad/callback"
    $issuer = "https://login.microsoftonline.com/$tenantId/v2.0"
    $authAction = Get-Setting 'AUTH_UNAUTHENTICATED_ACTION' 'RedirectToLoginPage'
    $excludedPaths = Get-Setting 'AUTH_EXCLUDED_PATHS' '/api/health,/hooks/*'

    Write-Step "Entra app registration '$displayName'"
    $entraClientId = Get-Setting 'ENTRA_CLIENT_ID'
    $appSelect = '$select=id,appId,displayName,web'
    $app = $null
    if ($entraClientId) {
        $app = Invoke-Graph GET "applications(appId='$entraClientId')?$appSelect" -AllowNotFound
        if (-not $app) {
            throw "App registration $entraClientId was not found (ENTRA_CLIENT_ID is stale?). Remove it with: azd env set ENTRA_CLIENT_ID '' and re-run."
        }
    }
    else {
        $nameFilter = [uri]::EscapeDataString("displayName eq '$($displayName.Replace("'", "''"))'")
        $found = @((Invoke-Graph GET "applications?`$filter=$nameFilter&$appSelect").value | Where-Object { $_ })
        if ($found.Count -gt 1) {
            throw "Found $($found.Count) app registrations named '$displayName'. Choose one: azd env set ENTRA_CLIENT_ID <appId>"
        }
        if ($found.Count -eq 1) {
            $app = $found[0]
            Write-Host "  adopting existing app registration $($app.appId)"
        }
    }

    if (-not $app) {
        Write-Host '  creating app registration (single tenant, ID token issuance on)'
        if ($script:DryRun) {
            Write-Host "  [dry-run] graph POST applications (displayName '$displayName', AzureADMyOrg, redirect URI $redirectUri, ID tokens on)"
            $app = [pscustomobject]@{ id = '<new-object-id>'; appId = '<new-app-id>'; web = $null }
        }
        else {
            $app = Invoke-Graph POST 'applications' -Body @{
                displayName    = $displayName
                signInAudience = 'AzureADMyOrg'
                web            = @{ redirectUris = @($redirectUri); implicitGrantSettings = @{ enableIdTokenIssuance = $true } }
            }
            $ownerId = Get-Setting 'AZURE_PRINCIPAL_ID'
            if (-not $ownerId) {
                try { $ownerId = [string](Invoke-Graph GET 'me?$select=id').id } catch { $ownerId = '' }
            }
            if ($ownerId) {
                try {
                    [void](Invoke-Graph POST "applications/$($app.id)/owners/`$ref" `
                        -Body @{ '@odata.id' = "https://graph.microsoft.com/v1.0/directoryObjects/$ownerId" })
                }
                catch { Write-Warning "Could not add $ownerId as an owner of the app registration: $($_.Exception.Message)" }
            }
        }
    }
    else {
        $web = $app.web
        $uris = @(if ($web -and $web.PSObject.Properties['redirectUris']) { $web.redirectUris })
        $idToken = $false
        if ($web -and $web.PSObject.Properties['implicitGrantSettings'] -and $web.implicitGrantSettings) {
            $idToken = [bool]$web.implicitGrantSettings.enableIdTokenIssuance
        }
        if (($uris -notcontains $redirectUri) -or (-not $idToken)) {
            Write-Host '  updating redirect URI / ID token issuance'
            $merged = @($uris + $redirectUri | Select-Object -Unique)
            if ($script:DryRun) {
                Write-Host "  [dry-run] graph PATCH applications/$($app.id) (redirect URIs: $($merged -join ' '), ID tokens on)"
            }
            else {
                [void](Invoke-Graph PATCH "applications/$($app.id)" `
                    -Body @{ web = @{ redirectUris = $merged; implicitGrantSettings = @{ enableIdTokenIssuance = $true } } })
            }
        }
    }
    $entraClientId = [string]$app.appId
    Write-Host "  client id: $entraClientId"

    $servicePrincipals = @(
        if ($script:DryRun -and $entraClientId.StartsWith('<')) { }
        else {
            $spFilter = [uri]::EscapeDataString("appId eq '$entraClientId'")
            (Invoke-Graph GET "servicePrincipals?`$filter=$spFilter&`$select=id").value | Where-Object { $_ }
        }
    )
    if ($servicePrincipals.Count -eq 0) {
        Write-Host '  creating the service principal (enterprise application)'
        if ($script:DryRun) { Write-Host "  [dry-run] graph POST servicePrincipals (appId $entraClientId)" }
        else {
            # A new app registration can take a few seconds to replicate before its service principal can be created.
            Invoke-WithRetry -What 'Service principal creation' -Attempts 8 -DelaySeconds 5 -Action {
                [void](Invoke-Graph POST 'servicePrincipals' -Body @{ appId = $entraClientId })
            }
        }
    }

    Write-Step 'client secret in Key Vault'
    $secretExists = Get-KeyVaultSecretUri $keyVault $entraSecretName
    if ((-not $secretExists) -or (Test-Flag 'BOTDESK_ROTATE_ENTRA_SECRET')) {
        $years = [int](Get-Setting 'BOTDESK_ENTRA_SECRET_YEARS' '1')
        $expires = (Get-Date).ToUniversalTime().AddYears($years)
        $secretValue = ''
        if ($script:DryRun) {
            Write-Host "  [dry-run] graph POST applications/$($app.id)/addPassword ($years year(s); the secret is captured, never printed)"
        }
        else {
            $credential = Invoke-WithRetry -What 'Client secret creation' -Attempts 6 -DelaySeconds 5 -Action {
                Invoke-Graph POST "applications/$($app.id)/addPassword" -Body @{
                    passwordCredential = @{
                        displayName = "botdesk-$($script:EnvName)"
                        endDateTime = $expires.ToString('yyyy-MM-ddTHH:mm:ssZ')
                    }
                }
            }
            $secretValue = [string]$credential.secretText
            $credential = $null
            if (-not $secretValue) { throw 'Creating the client secret returned no value.' }
        }
        Invoke-WithRetry -What 'Key Vault write' -Attempts 4 -DelaySeconds 5 -Action {
            Set-KeyVaultSecret $keyVault $entraSecretName $secretValue $expires
        }
        $secretValue = $null
        Write-Host "  stored $entraSecretName in $keyVault (value hidden)"
    }
    else {
        Write-Host "  $entraSecretName already exists in $keyVault (use BOTDESK_ROTATE_ENTRA_SECRET=true to rotate)"
    }

    Write-Step "wiring Container Apps authentication on $appName"
    $secretUri = "${keyVaultEndpoint}secrets/$entraSecretName"
    Invoke-WithRetry -What 'Container App Key Vault reference' -Action {
        [void](Invoke-Az @('containerapp', 'secret', 'set', '-g', $resourceGroup, '-n', $appName,
            '--secrets', "$entraSecretName=keyvaultref:$secretUri,identityref:$hubIdentityId", '-o', 'none') -Mutating)
    }
    [void](Invoke-Az @('containerapp', 'auth', 'microsoft', 'update', '-g', $resourceGroup, '-n', $appName,
        '--client-id', $entraClientId, '--client-secret-name', $entraSecretName, '--issuer', $issuer, '--yes', '-o', 'none') -Mutating)
    [void](Invoke-Az @('containerapp', 'auth', 'update', '-g', $resourceGroup, '-n', $appName, '--enabled', 'true',
        '--unauthenticated-client-action', $authAction, '--excluded-paths', $excludedPaths, '--require-https', 'true', '--yes', '-o', 'none') -Mutating)

    if (-not $script:DryRun) {
        $auth = Invoke-Az @('containerapp', 'auth', 'show', '-g', $resourceGroup, '-n', $appName, '-o', 'json') | ConvertFrom-Json
        $authProperties = if ($auth.PSObject.Properties['properties']) { $auth.properties } else { $auth }
        $authEnabled = [bool]$authProperties.platform.enabled
        $authClient = [string]$authProperties.identityProviders.azureActiveDirectory.registration.clientId
        if ((-not $authEnabled) -or ($authClient -ne $entraClientId)) {
            throw "Container Apps authentication is not enabled with client $entraClientId on $appName. Fix it before deploying the hub."
        }
        Write-Host "  authentication enabled (action: $authAction; excluded paths: $excludedPaths)"
    }
    Set-AzdEnv 'ENTRA_CLIENT_ID' $entraClientId
}

# ---- 3. Web-push VAPID key pair ------------------------------------------------------------------------------------------
$vapidPublicKey = ''
if (Test-Flag 'BOTDESK_SKIP_VAPID') {
    Write-Step 'skipping VAPID keys (BOTDESK_SKIP_VAPID). Web push stays disabled until VAPID_* are configured.'
}
elseif (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Warning 'Node.js was not found; skipping VAPID key generation. Install Node 22+ and re-run, or set BOTDESK_SKIP_VAPID=true.'
}
else {
    Write-Step 'web-push VAPID keys'
    $privateExists = Get-KeyVaultSecretUri $keyVault $vapidSecretName
    # ARM cannot read a secret's value, so the public key comes from the azd environment (written below on the first run).
    # The vault's data plane is only a fallback: it is unreachable when public network access is disabled.
    $vapidPublicKey = Get-Setting 'VAPID_PUBLIC_KEY'
    if ($privateExists -and -not $vapidPublicKey) {
        $vapidPublicKey = [string](Invoke-Az @('keyvault', 'secret', 'show', '--vault-name', $keyVault, '--name', $vapidPublicSecretName, '--query', 'value', '-o', 'tsv') -AllowFailure -Quiet)
        if (-not $vapidPublicKey) {
            Write-Warning 'The VAPID private key exists but its public key is unknown here (no VAPID_PUBLIC_KEY in the azd environment and the vault data plane is unreachable). Generating a new pair; existing push subscriptions must subscribe again.'
        }
    }
    if ((-not $privateExists) -or (-not $vapidPublicKey)) {
        $generator = @'
const { generateKeyPairSync } = require('node:crypto');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = privateKey.export({ format: 'jwk' });
const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
process.stdout.write(JSON.stringify({ publicKey: pub.toString('base64url'), privateKey: jwk.d }));
'@
        $generated = $generator | & node -
        if ($LASTEXITCODE -ne 0) { throw 'Generating the VAPID key pair failed (node exited with an error).' }
        $pair = ($generated | Out-String) | ConvertFrom-Json
        if ((-not $pair.publicKey) -or (-not $pair.privateKey)) { throw 'Generating the VAPID key pair returned no keys.' }
        Invoke-WithRetry -What 'Key Vault write' -Attempts 4 -DelaySeconds 5 -Action {
            Set-KeyVaultSecret $keyVault $vapidSecretName ([string]$pair.privateKey)
            Set-KeyVaultSecret $keyVault $vapidPublicSecretName ([string]$pair.publicKey) -DisplayValue '<public key>'
        }
        $vapidPublicKey = [string]$pair.publicKey
        $pair = $null
        Write-Host "  stored $vapidSecretName and $vapidPublicSecretName in $keyVault (private value hidden)"
    }
    else {
        Write-Host '  VAPID keys already exist in Key Vault'
    }
    $vapidUri = "${keyVaultEndpoint}secrets/$vapidSecretName"
    Invoke-WithRetry -What 'Container App Key Vault reference' -Action {
        [void](Invoke-Az @('containerapp', 'secret', 'set', '-g', $resourceGroup, '-n', $appName,
            '--secrets', "$vapidSecretName=keyvaultref:$vapidUri,identityref:$hubIdentityId", '-o', 'none') -Mutating)
    }
    Set-AzdEnv 'VAPID_PUBLIC_KEY' $vapidPublicKey
}

# ---- 4-5. Computer image, session pool, hub environment ----------------------------------------------------------------
$computerImage = ''
$computerPort = [int](Get-Setting 'COMPUTER_SERVER_PORT' '8080')
if (Test-Flag 'BOTDESK_SKIP_IMAGE_BUILD') {
    Write-Step 'skipping the computer image build (BOTDESK_SKIP_IMAGE_BUILD)'
}
else {
    $dockerfile = Get-Setting 'COMPUTER_DOCKERFILE' 'src/computer-server/Dockerfile'
    if (-not (Test-Path -LiteralPath $dockerfile)) {
        Write-Warning "$dockerfile does not exist yet; skipping the computer image build. Re-run 'azd provision' after the Dockerfile lands."
    }
    else {
        Write-Step "computer image from $dockerfile"
        $dockerfileFull = (Resolve-Path -LiteralPath $dockerfile).Path
        $repoRoot = (Get-Location).Path

        # Build context. Precedence: COMPUTER_BUILD_CONTEXT, a "# botdesk:context=<path>" comment in the Dockerfile, then a
        # heuristic: the repo root when the Dockerfile copies workspace paths (src/..., tsconfig.base.json), else its own folder.
        $context = Get-Setting 'COMPUTER_BUILD_CONTEXT'
        if (-not $context) {
            $marker = Select-String -LiteralPath $dockerfileFull -Pattern '^\s*#\s*botdesk:context=(\S+)' | Select-Object -First 1
            if ($marker) { $context = $marker.Matches[0].Groups[1].Value }
        }
        if (-not $context) {
            $needsRoot = $false
            foreach ($line in Get-Content -LiteralPath $dockerfileFull) {
                if ($line -match '^\s*(COPY|ADD)\s+(.+)$' -and $line -notmatch '--from=') {
                    $tokens = @($Matches[2] -split '\s+' | Where-Object { $_ -and $_ -notmatch '^--' })
                    if ($tokens.Count -ge 2) {
                        foreach ($source in $tokens[0..($tokens.Count - 2)]) {
                            if ($source -match '^(\./)?(src/|tsconfig\.base\.json$)') { $needsRoot = $true }
                        }
                    }
                }
            }
            $context = if ($needsRoot) { '.' } else { Split-Path -Parent $dockerfile }
        }
        $contextFull = (Resolve-Path -LiteralPath $context).Path
        $dockerfileInContext = [IO.Path]::GetRelativePath($contextFull, $dockerfileFull).Replace('\', '/')
        Write-Host "  build context: $context (Dockerfile: $dockerfileInContext)"

        # Port: EXPOSE from the Dockerfile, unless COMPUTER_SERVER_PORT is set.
        if (-not (Get-Setting 'COMPUTER_SERVER_PORT')) {
            $expose = Select-String -LiteralPath $dockerfileFull -Pattern '^\s*EXPOSE\s+(\d+)' | Select-Object -First 1
            if ($expose) { $computerPort = [int]$expose.Matches[0].Groups[1].Value }
        }
        Write-Host "  session target port: $computerPort"

        # Content tag: unchanged sources keep the same tag, so unchanged images are not rebuilt.
        $hashInputs = if ($context -eq '.') {
            @('src/computer-server', 'src/computer-core', 'src/shared', 'package.json', 'package-lock.json', 'tsconfig.base.json', 'scripts/build-computer-server.mjs', 'scripts/install-desktop.sh')
        } else { @($context) }
        $files = foreach ($item in $hashInputs) {
            if (Test-Path -LiteralPath $item -PathType Container) {
                Get-ChildItem -LiteralPath $item -Recurse -File | Where-Object { $_.FullName -notmatch '[\\/](node_modules|dist|coverage|test-results|\.scratch)[\\/]' }
            }
            elseif (Test-Path -LiteralPath $item) { Get-Item -LiteralPath $item }
        }
        $manifest = ($files | Sort-Object FullName | ForEach-Object {
            $relative = [IO.Path]::GetRelativePath($repoRoot, $_.FullName).Replace('\', '/')
            "$relative`t$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
        }) -join "`n"
        $tag = ([BitConverter]::ToString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($manifest))).Replace('-', '').ToLowerInvariant()).Substring(0, 12)
        $computerImage = "$registryServer/computer:$tag"

        $tags = Invoke-Az @('acr', 'repository', 'show-tags', '-n', $registryName, '--repository', 'computer', '-o', 'tsv') -AllowFailure -Quiet
        $tagExists = (@(([string]$tags) -split "\r?\n") -contains $tag)
        if ($tagExists -and -not (Test-Flag 'BOTDESK_FORCE_IMAGE_BUILD')) {
            Write-Host "  image computer:$tag already in $registryName (BOTDESK_FORCE_IMAGE_BUILD=true rebuilds)"
        }
        else {
            Write-Host "  building computer:$tag with ACR Tasks (no local Docker needed)"
            [void](Invoke-Az @('acr', 'build', '-r', $registryName, '-t', "computer:$tag", '-f', $dockerfileInContext, $context) -Mutating -Stream)
        }

        if ($poolName) {
            $currentImage = Invoke-Az @('containerapp', 'sessionpool', 'show', '-n', $poolName, '-g', $resourceGroup,
                '--query', 'properties.customContainerTemplate.containers[0].image', '-o', 'tsv') -AllowFailure -Quiet
            $currentPort = Invoke-Az @('containerapp', 'sessionpool', 'show', '-n', $poolName, '-g', $resourceGroup,
                '--query', 'properties.customContainerTemplate.ingress.targetPort', '-o', 'tsv') -AllowFailure -Quiet
            if (($currentImage -ne $computerImage) -or ($currentPort -ne "$computerPort")) {
                Write-Host "  updating session pool $poolName"
                [void](Invoke-Az @('containerapp', 'sessionpool', 'update', '-n', $poolName, '-g', $resourceGroup, '--image', $computerImage,
                    '--target-port', "$computerPort", '--registry-server', $registryServer, '--registry-identity', $sandboxIdentityId, '-o', 'none') -Mutating)
            }
            else {
                Write-Host "  session pool already uses $computerImage"
            }
        }
        else {
            Write-Host '  no session pool is deployed (ENABLE_SESSION_POOL is not true): nothing to update'
        }
        Set-AzdEnv 'SANDBOX_IMAGE' $computerImage
        Set-AzdEnv 'COMPUTER_SERVER_PORT' "$computerPort"
    }
}

$envPairs = @()
if ($computerImage) { $envPairs += "SANDBOX_IMAGE=$computerImage" }
if ($vapidPublicKey) {
    $envPairs += "VAPID_PUBLIC_KEY=$vapidPublicKey", "VAPID_PRIVATE_KEY=secretref:$vapidSecretName"
    $envPairs += "VAPID_SUBJECT=$(Get-Setting 'VAPID_SUBJECT' "https://$fqdn")"
}
if ($envPairs.Count -gt 0) {
    Write-Step "updating hub environment variables on $appName"
    [void](Invoke-Az (@('containerapp', 'update', '-g', $resourceGroup, '-n', $appName, '--set-env-vars') + $envPairs + @('-o', 'none')) -Mutating)
}

# Subsequent `azd provision` runs keep the image azd deploys instead of resetting it to the placeholder.
Set-AzdEnv 'SERVICE_HUB_RESOURCE_EXISTS' 'true'

Write-Step 'summary'
Write-Host "  hub url:              https://$fqdn"
Write-Host "  entra client id:      $(if ($entraClientId) { $entraClientId } else { '(skipped)' })"
Write-Host "  computer image:       $(if ($computerImage) { $computerImage } else { '(not built)' })"
Write-Host "  sandbox group/region: $(Get-Setting 'SANDBOX_GROUP' '?') / $(Get-Setting 'SANDBOX_REGION' '?')"
Write-Host "  session pool:         $(if ($poolName) { "$poolName ($(Get-Setting 'SESSION_POOL_ENDPOINT' '?'))" } else { '(not deployed)' })"
Write-Host 'postprovision: OK. Next: azd deploy (azd up runs it for you).'

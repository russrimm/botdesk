#Requires -Version 7.0
<#
.SYNOPSIS
  BotDesk azd preprovision hook: read-only prerequisite checks before anything is deployed.

.DESCRIPTION
  Checks the Azure CLI session, the subscription, resource provider registration and the existing Foundry account.
  It changes nothing unless BOTDESK_REGISTER_PROVIDERS=true, which registers missing resource providers.

  Switches (environment variables):
    BOTDESK_SKIP_HOOKS=true             skip every BotDesk hook (CI, dry runs)
    BOTDESK_REGISTER_PROVIDERS=true     register required resource providers that are not registered
    ENABLE_PLAYWRIGHT_WORKSPACE=false   do not require Microsoft.LoadTestService
    ENABLE_PRIVATE_NETWORKING=false     do not require Microsoft.Network (virtual network, private endpoints, private DNS)
    FOUNDRY_RESOURCE_GROUP / FOUNDRY_ACCOUNT_NAME / FOUNDRY_DEPLOYMENT   the reused Foundry account (defaults match main.parameters.json)
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-Flag([string]$Name) {
    return ([Environment]::GetEnvironmentVariable($Name) -match '^(1|true|yes|y|on)$')
}

function Get-Setting([string]$Name, [string]$Default = '') {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) { return $Default }
    return $value.Trim()
}

if (Test-Flag 'BOTDESK_SKIP_HOOKS') {
    Write-Host 'preprovision: skipped (BOTDESK_SKIP_HOOKS)'
    exit 0
}

Write-Host 'preprovision: checking prerequisites'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    throw 'Azure CLI (az) is required by the BotDesk hooks. Install it from https://aka.ms/installazurecli or set BOTDESK_SKIP_HOOKS=true.'
}

$subscriptionId = Get-Setting 'AZURE_SUBSCRIPTION_ID'
if (-not $subscriptionId) {
    throw 'AZURE_SUBSCRIPTION_ID is not set. Run: azd env set AZURE_SUBSCRIPTION_ID <subscription id>'
}

$signedIn = & az account show --subscription $subscriptionId --query id -o tsv 2>$null
if ($LASTEXITCODE -ne 0 -or -not $signedIn) {
    throw "The Azure CLI cannot see subscription $subscriptionId. Run 'az login' (use the same tenant azd uses) and retry."
}
Write-Host "  subscription: $subscriptionId"

# Resource providers ----------------------------------------------------------------------------------------------
$providers = @(
    'Microsoft.App', 'Microsoft.ContainerRegistry', 'Microsoft.DocumentDB', 'Microsoft.KeyVault', 'Microsoft.Storage',
    'Microsoft.OperationalInsights', 'Microsoft.Insights', 'Microsoft.ManagedIdentity', 'Microsoft.CognitiveServices'
)
$playwrightEnabled = (Get-Setting 'ENABLE_PLAYWRIGHT_WORKSPACE' 'true') -notmatch '^(0|false|no|n|off)$'
if ($playwrightEnabled) { $providers += 'Microsoft.LoadTestService' }
$privateNetworkingEnabled = (Get-Setting 'ENABLE_PRIVATE_NETWORKING' 'true') -notmatch '^(0|false|no|n|off)$'
if ($privateNetworkingEnabled) { $providers += 'Microsoft.Network' }

$missing = @()
foreach ($provider in $providers) {
    $state = & az provider show --subscription $subscriptionId -n $provider --query registrationState -o tsv 2>$null
    if ($LASTEXITCODE -ne 0) { $state = 'Unknown' }
    if ($state -ne 'Registered') { $missing += $provider }
}

if ($missing.Count -gt 0) {
    if (Test-Flag 'BOTDESK_REGISTER_PROVIDERS') {
        foreach ($provider in $missing) {
            Write-Host "  registering resource provider $provider (this can take a few minutes)"
            & az provider register --subscription $subscriptionId -n $provider --wait
            if ($LASTEXITCODE -ne 0) { throw "Registering $provider failed." }
        }
    }
    else {
        $list = ($missing -join ', ')
        $commands = ($missing | ForEach-Object { "az provider register -n $_ --wait" }) -join [Environment]::NewLine + '  '
        $hint = "Resource providers not registered in subscription ${subscriptionId}: $list`n" +
            "  Register them once:`n  $commands`n" +
            "  or set BOTDESK_REGISTER_PROVIDERS=true to let this hook register them."
        if ($missing -contains 'Microsoft.LoadTestService') {
            $hint += "`n  Or skip the optional Playwright workspace: azd env set ENABLE_PLAYWRIGHT_WORKSPACE false"
        }
        throw $hint
    }
}
Write-Host "  resource providers: OK ($($providers.Count) checked)"

# Existing Foundry account (reused; the template only adds RBAC) -------------------------------------------------------
$foundryGroup = Get-Setting 'FOUNDRY_RESOURCE_GROUP' 'rg-bropilot-harness'
$foundryAccount = Get-Setting 'FOUNDRY_ACCOUNT_NAME' 'cog-jsiqy33thzkaa'
$foundryDeployment = Get-Setting 'FOUNDRY_DEPLOYMENT' 'gpt-6-luna'

$foundryId = & az cognitiveservices account show --subscription $subscriptionId -g $foundryGroup -n $foundryAccount --query id -o tsv 2>$null
if ($LASTEXITCODE -ne 0 -or -not $foundryId) {
    throw "Foundry account '$foundryAccount' was not found in resource group '$foundryGroup' (subscription $subscriptionId). " +
        'Set FOUNDRY_RESOURCE_GROUP / FOUNDRY_ACCOUNT_NAME with azd env set, or see docs/INFRA.md for a new-account parameter set.'
}
Write-Host "  foundry account: $foundryAccount ($foundryGroup)"

$deploymentName = & az cognitiveservices account deployment show --subscription $subscriptionId -g $foundryGroup -n $foundryAccount --deployment-name $foundryDeployment --query name -o tsv 2>$null
if ($LASTEXITCODE -ne 0 -or -not $deploymentName) {
    Write-Warning "Model deployment '$foundryDeployment' was not found on $foundryAccount. The hub will start but model calls will fail until it exists."
}
else {
    Write-Host "  model deployment: $foundryDeployment"
}

Write-Host 'preprovision: OK'

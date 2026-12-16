#requires -Version 7
<#
  Stores the Twilio Auth Token in the BotDesk Key Vault as the secret "twilio-auth-token".

  - The token is typed at a hidden prompt. It is never printed, never written to a file and never put in a command line.
  - It goes straight to Azure Resource Manager over HTTPS. With ENABLE_PRIVATE_NETWORKING=true the vault's data plane is not
    reachable from your machine, so ARM is the only route (docs/VOICE-CALLS.md section 6.5).
  - Running it again stores a new version of the same secret. That is how you rotate the token; do it when no call is live.
  - It needs Owner or Contributor on the resource group. No Key Vault data role is needed.

  Run it from the repository root, where azure.yaml and the .azure folder live:
      pwsh -File scripts/store-twilio-token.ps1
  Check the plan first. This only reads from Azure; it asks nothing and stores nothing:
      pwsh -File scripts/store-twilio-token.ps1 -DryRun

  The subscription, resource group and vault name come from the azd environment (AZURE_SUBSCRIPTION_ID, AZURE_RESOURCE_GROUP,
  AZURE_KEY_VAULT_NAME). Use -Environment to pick another azd environment, or pass any of the three values to override them.
#>
param(
    [string]$Environment,
    [string]$SubscriptionId,
    [string]$ResourceGroup,
    [string]$VaultName,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$secretName = 'twilio-auth-token'
$armVersion = '2024-11-01'

function Resolve-Setting([string]$Given, [string]$AzdName, [string]$ParamName) {
    if ($Given) { return $Given.Trim() }
    $azdArgs = @('env', 'get-value', $AzdName, '--no-prompt')
    if ($Environment) { $azdArgs += @('-e', $Environment) }
    $value = & azd @azdArgs 2>$null
    if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($value)) { return ([string]$value).Trim() }
    throw "Could not read $AzdName from the azd environment. Run this from the repository root, pick the environment with -Environment, or pass -$ParamName."
}

$sub = Resolve-Setting $SubscriptionId 'AZURE_SUBSCRIPTION_ID' 'SubscriptionId'
$rg  = Resolve-Setting $ResourceGroup  'AZURE_RESOURCE_GROUP'  'ResourceGroup'
$kv  = Resolve-Setting $VaultName      'AZURE_KEY_VAULT_NAME'  'VaultName'
$vaultUrl  = "https://management.azure.com/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.KeyVault/vaults/$kv"
$secretUrl = "$vaultUrl/secrets/${secretName}?api-version=$armVersion"

$account = az account show --query '{name:name,id:id,user:user.name}' -o json 2>$null | ConvertFrom-Json
if (-not $account) { throw 'The Azure CLI is not signed in. Run: az login' }
if ($account.id -ne $sub) { throw "az is signed in to subscription $($account.id), but the vault is in $sub. Run: az account set --subscription $sub" }
Write-Host "Signed in as $($account.user) on $($account.name)."
Write-Host "Target: vault $kv in $rg, secret $secretName."

if ($DryRun) {
    $names = az rest --method get --url "$vaultUrl/secrets?api-version=$armVersion" --query 'value[].name' -o tsv
    if ($LASTEXITCODE -ne 0) { throw 'Could not reach the vault through Azure Resource Manager. Check your role on the resource group.' }
    Write-Host "Dry run: the vault is reachable through ARM. Secrets there now: $($names -join ', ')"
    Write-Host 'Dry run: nothing was asked and nothing was stored.'
    return
}

$secure = Read-Host 'Paste the Twilio Auth Token (it is hidden), then press Enter' -AsSecureString
$value = ConvertFrom-SecureString $secure -AsPlainText
try {
    if ([string]::IsNullOrWhiteSpace($value)) { throw 'No token was entered. Nothing was stored.' }
    $value = $value.Trim()
    if ($value -notmatch '^[0-9a-fA-F]{32}$') {
        $answer = Read-Host 'That does not look like a Twilio Auth Token (32 hex characters). Store it anyway? (y/N)'
        if ($answer -notmatch '^[yY]') { throw 'Cancelled. Nothing was stored.' }
    }
    $arm   = az account get-access-token --resource https://management.azure.com --subscription $sub --query accessToken -o tsv
    $body  = @{ properties = @{ value = $value; contentType = 'text/plain' } } | ConvertTo-Json -Compress
    $saved = Invoke-RestMethod -Method Put -Uri $secretUrl -Headers @{ Authorization = "Bearer $arm" } -ContentType 'application/json' -Body $body
    Write-Host "Stored: $($saved.name)"
}
finally {
    $value = $null; $body = $null; $secure = $null; $arm = $null
}

# ARM never returns the value, only whether the secret exists.
$check = az rest --method get --url $secretUrl --query name -o tsv
if ($check -eq $secretName) { Write-Host "Verified: $secretName exists in Key Vault. The token itself is not shown anywhere." }
else { Write-Host 'Could not confirm the secret. Check it in the Azure portal before provisioning.' }

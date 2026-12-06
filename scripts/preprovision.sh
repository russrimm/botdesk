#!/usr/bin/env bash
# BotDesk azd preprovision hook (bash twin of preprovision.ps1): read-only prerequisite checks.
# Changes nothing unless BOTDESK_REGISTER_PROVIDERS=true, which registers missing resource providers.
#
# Switches (environment variables):
#   BOTDESK_SKIP_HOOKS=true             skip every BotDesk hook (CI, dry runs)
#   BOTDESK_REGISTER_PROVIDERS=true     register required resource providers that are not registered
#   ENABLE_PLAYWRIGHT_WORKSPACE=false   do not require Microsoft.LoadTestService
#   ENABLE_PRIVATE_NETWORKING=false     do not require Microsoft.Network (virtual network, private endpoints, private DNS)
#   FOUNDRY_RESOURCE_GROUP / FOUNDRY_ACCOUNT_NAME / FOUNDRY_DEPLOYMENT   the reused Foundry account
set -euo pipefail

is_true() { case "${1:-}" in 1 | true | TRUE | True | yes | YES | y | Y | on | ON) return 0 ;; *) return 1 ;; esac; }
is_false() { case "${1:-}" in 0 | false | FALSE | False | no | NO | n | N | off | OFF) return 0 ;; *) return 1 ;; esac; }
setting() {
  local value="${!1:-}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  if [[ -n "$value" ]]; then printf '%s' "$value"; else printf '%s' "${2:-}"; fi
}
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

if is_true "$(setting BOTDESK_SKIP_HOOKS)"; then
  echo 'preprovision: skipped (BOTDESK_SKIP_HOOKS)'
  exit 0
fi

echo 'preprovision: checking prerequisites'

command -v az > /dev/null 2>&1 || die 'Azure CLI (az) is required by the BotDesk hooks. Install it from https://aka.ms/installazurecli or set BOTDESK_SKIP_HOOKS=true.'

SUBSCRIPTION_ID="$(setting AZURE_SUBSCRIPTION_ID)"
[[ -n "$SUBSCRIPTION_ID" ]] || die 'AZURE_SUBSCRIPTION_ID is not set. Run: azd env set AZURE_SUBSCRIPTION_ID <subscription id>'

if ! az account show --subscription "$SUBSCRIPTION_ID" --query id -o tsv > /dev/null 2>&1; then
  die "The Azure CLI cannot see subscription $SUBSCRIPTION_ID. Run 'az login' (use the same tenant azd uses) and retry."
fi
echo "  subscription: $SUBSCRIPTION_ID"

# Resource providers ----------------------------------------------------------------------------------------------
providers=(Microsoft.App Microsoft.ContainerRegistry Microsoft.DocumentDB Microsoft.KeyVault Microsoft.Storage
  Microsoft.OperationalInsights Microsoft.Insights Microsoft.ManagedIdentity Microsoft.CognitiveServices)
if ! is_false "$(setting ENABLE_PLAYWRIGHT_WORKSPACE true)"; then providers+=(Microsoft.LoadTestService); fi
if ! is_false "$(setting ENABLE_PRIVATE_NETWORKING true)"; then providers+=(Microsoft.Network); fi

missing=()
for provider in "${providers[@]}"; do
  state="$(az provider show --subscription "$SUBSCRIPTION_ID" -n "$provider" --query registrationState -o tsv 2> /dev/null || true)"
  if [[ "$state" != "Registered" ]]; then missing+=("$provider"); fi
done

if ((${#missing[@]} > 0)); then
  if is_true "$(setting BOTDESK_REGISTER_PROVIDERS)"; then
    for provider in "${missing[@]}"; do
      echo "  registering resource provider $provider (this can take a few minutes)"
      az provider register --subscription "$SUBSCRIPTION_ID" -n "$provider" --wait || die "Registering $provider failed."
    done
  else
    {
      echo "ERROR: Resource providers not registered in subscription $SUBSCRIPTION_ID: ${missing[*]}"
      echo '  Register them once:'
      for provider in "${missing[@]}"; do echo "    az provider register -n $provider --wait"; done
      echo '  or set BOTDESK_REGISTER_PROVIDERS=true to let this hook register them.'
      for provider in "${missing[@]}"; do
        if [[ "$provider" == "Microsoft.LoadTestService" ]]; then
          echo '  Or skip the optional Playwright workspace: azd env set ENABLE_PLAYWRIGHT_WORKSPACE false'
        fi
      done
    } >&2
    exit 1
  fi
fi
echo "  resource providers: OK (${#providers[@]} checked)"

# Existing Foundry account (reused; the template only adds RBAC) -------------------------------------------------------
foundry_group="$(setting FOUNDRY_RESOURCE_GROUP rg-bropilot-harness)"
foundry_account="$(setting FOUNDRY_ACCOUNT_NAME cog-jsiqy33thzkaa)"
foundry_deployment="$(setting FOUNDRY_DEPLOYMENT gpt-6-luna)"

if ! az cognitiveservices account show --subscription "$SUBSCRIPTION_ID" -g "$foundry_group" -n "$foundry_account" --query id -o tsv > /dev/null 2>&1; then
  die "Foundry account '$foundry_account' was not found in resource group '$foundry_group' (subscription $SUBSCRIPTION_ID). Set FOUNDRY_RESOURCE_GROUP / FOUNDRY_ACCOUNT_NAME with azd env set, or see docs/INFRA.md for a new-account parameter set."
fi
echo "  foundry account: $foundry_account ($foundry_group)"

if az cognitiveservices account deployment show --subscription "$SUBSCRIPTION_ID" -g "$foundry_group" -n "$foundry_account" --deployment-name "$foundry_deployment" --query name -o tsv > /dev/null 2>&1; then
  echo "  model deployment: $foundry_deployment"
else
  echo "WARNING: Model deployment '$foundry_deployment' was not found on $foundry_account. The hub will start but model calls will fail until it exists." >&2
fi

echo 'preprovision: OK'

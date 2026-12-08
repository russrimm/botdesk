#!/usr/bin/env bash
# BotDesk azd postprovision hook (idempotent; bash twin of postprovision.ps1): everything Bicep cannot do.
#
#   1. Entra app registration for Container Apps authentication (single tenant), service principal, redirect URI. Microsoft Graph
#      is called over REST with the token of the identity running azd (fallback: the Azure CLI token), not through `az ad`, whose
#      Graph token Continuous Access Evaluation can challenge (TokenCreatedWithOutdatedPolicies) until `az login` is repeated.
#   2. Client secret -> Key Vault (created once; BOTDESK_ROTATE_ENTRA_SECRET=true rotates), wired into the container app as a
#      Key Vault secret reference and into the auth configuration (az containerapp auth microsoft update).
#   3. Web-push VAPID key pair -> Key Vault, wired into the hub environment.
#   Key Vault secrets are written through ARM (control plane), never the vault's data plane: with public network access disabled
#   (private networking mode, or forced by policy) the machine running azd cannot reach the data plane.
#   Needs curl and Node.js 22+ (JSON handling) for steps 1-2.
#   4. Linux desktop image: az acr build from src/computer-server/Dockerfile (skipped when the Dockerfile does not exist yet).
#   5. Session pool image/port update and hub environment variables (SANDBOX_IMAGE, VAPID_*).
#   6. Writes ENTRA_CLIENT_ID, VAPID_PUBLIC_KEY, SANDBOX_IMAGE, COMPUTER_SERVER_PORT and SERVICE_HUB_RESOURCE_EXISTS to the azd
#      environment so the next `azd provision` (Bicep) declares the same state.
# Secret values are never printed or logged.
#
# Switches (environment variables):
#   BOTDESK_SKIP_HOOKS=true              skip every BotDesk hook
#   BOTDESK_HOOK_DRY_RUN=true            print the mutating commands instead of running them (reads still run)
#   BOTDESK_SKIP_ENTRA=true              skip steps 1-2 (the hub stays fail-closed: AUTH_MODE=entra without Easy Auth rejects requests)
#   BOTDESK_SKIP_VAPID=true              skip step 3
#   BOTDESK_SKIP_IMAGE_BUILD=true        skip steps 4-5 image work
#   BOTDESK_FORCE_IMAGE_BUILD=true       rebuild the computer image even if its content tag already exists
#   BOTDESK_ROTATE_ENTRA_SECRET=true     add a new client secret and store it as the new Key Vault version
#   BOTDESK_ENTRA_SECRET_YEARS=1         lifetime of a new client secret
#   ENTRA_CLIENT_ID                      adopt this app registration instead of looking it up by display name
#   AUTH_EXCLUDED_PATHS / AUTH_UNAUTHENTICATED_ACTION   same values as infra/main.parameters.json
#   COMPUTER_DOCKERFILE / COMPUTER_BUILD_CONTEXT / COMPUTER_SERVER_PORT   computer image inputs
set -euo pipefail

# `az acr build` streams the remote build log and can crash with UnicodeEncodeError when a log line has a character outside the
# terminal's encoding (the remote build itself keeps running). UTF-8 end to end avoids it.
export PYTHONIOENCODING=utf-8

is_true() { case "${1:-}" in 1 | true | TRUE | True | yes | YES | y | Y | on | ON) return 0 ;; *) return 1 ;; esac; }
setting() {
  local value="${!1:-}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  if [[ -n "$value" ]]; then printf '%s' "$value"; else printf '%s' "${2:-}"; fi
}
say() { printf 'postprovision: %s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
require_setting() {
  local value
  value="$(setting "$1")"
  [[ -n "$value" ]] || die "$1 is not set. Run this hook through azd (azd provision / azd up) so provisioning outputs are loaded into the environment."
  printf '%s' "$value"
}

if is_true "$(setting BOTDESK_SKIP_HOOKS)"; then
  echo 'postprovision: skipped (BOTDESK_SKIP_HOOKS)'
  exit 0
fi

DRY_RUN=false
if is_true "$(setting BOTDESK_HOOK_DRY_RUN)"; then DRY_RUN=true; fi
SUBSCRIPTION_ID="$(require_setting AZURE_SUBSCRIPTION_ID)"
cd "$(dirname "${BASH_SOURCE[0]}")/.."

command -v az > /dev/null 2>&1 || die 'Azure CLI (az) is required by the BotDesk hooks. Install it from https://aka.ms/installazurecli or set BOTDESK_SKIP_HOOKS=true.'

# az with the azd subscription.
az_sub() { az "$@" --subscription "$SUBSCRIPTION_ID"; }

# mutate "<display>" <az args...>: runs the command, or only prints it in dry-run mode. Never put secrets in <display>.
mutate() {
  local display="$1"
  shift
  if $DRY_RUN; then
    printf '  [dry-run] az %s\n' "$display" >&2
    return 0
  fi
  az_sub "$@"
}

# retry "<what>" <command...>: new role assignments can take a few minutes to propagate. RETRY_ATTEMPTS / RETRY_DELAY override
# the 24 attempts, 20 seconds apart.
retry() {
  local what="$1" attempt attempts="${RETRY_ATTEMPTS:-24}" delay="${RETRY_DELAY:-20}"
  shift
  for attempt in $(seq 1 "$attempts"); do
    if "$@"; then return 0; fi
    if ((attempt == attempts)); then return 1; fi
    note "$what not ready (attempt $attempt/$attempts); retrying in ${delay}s. New role assignments can take a few minutes to propagate."
    sleep "$delay"
  done
}

azd_env_set() {
  if $DRY_RUN; then
    echo "  [dry-run] azd env set $1 <value>"
    return 0
  fi
  azd env set "$1" "$2" -e "$ENV_NAME" > /dev/null || die "azd env set $1 failed."
}

# ---- REST helpers (Microsoft Graph and ARM) ----------------------------------------------------------------------------
# json_get <dotted path>: reads JSON on stdin; prints the value ("" when missing; objects and arrays as JSON).
json_get() {
  node -e 'let v = JSON.parse(require("fs").readFileSync(0, "utf8")); for (const k of process.argv[1].split(".")) { if (k !== "") v = v === null || v === undefined ? undefined : v[k]; } if (v !== undefined && v !== null) process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));' "$1"
}

urlencode() { node -p 'encodeURIComponent(process.argv[1])' "$1"; }

# Access token for a resource: the identity running azd (it provisioned), then the Azure CLI. Tokens never appear on a command line.
get_token() {
  local resource="$1" token='' json
  if command -v azd > /dev/null 2>&1; then
    json="$(azd auth token --scope "$resource/.default" --tenant-id "$TENANT_ID" --output json 2> /dev/null || true)"
    if [[ -n "$json" ]]; then token="$(printf '%s' "$json" | json_get token 2> /dev/null || true)"; fi
  fi
  if [[ -z "$token" ]]; then
    token="$(az account get-access-token --resource "$resource" --tenant "$TENANT_ID" --query accessToken -o tsv 2> /dev/null || true)"
  fi
  [[ -n "$token" ]] || die "Could not get an access token for $resource. Sign in again with 'azd auth login' (and 'az login --scope $resource//.default' if the Azure CLI reports a Continuous Access Evaluation challenge), then re-run."
  printf '%s' "$token"
}

# rest <method> <url> <resource> [json body]: prints the response body. Returns 44 on HTTP 404 (nothing printed); on any other
# failure prints the service's code and message to stderr and returns 1. The body goes on stdin and the token in a private
# header file (mktemp is mode 0600), so neither is visible in the process list.
rest() {
  local method="$1" url="$2" resource="$3" body="${4:-}" token headers out status
  token="$(get_token "$resource")" || return 1
  headers="$(mktemp)" || return 1
  printf 'Authorization: Bearer %s\n' "$token" > "$headers"
  local curl_args=(-sS -X "$method" -H 'Content-Type: application/json' -H "@$headers" -w $'\n%{http_code}')
  if [[ -n "$body" ]]; then curl_args+=(--data-binary @-); fi
  if ! out="$(printf '%s' "$body" | curl "${curl_args[@]}" "$url")"; then
    rm -f "$headers"
    printf 'ERROR: %s %s failed (curl could not complete the request).\n' "$method" "$url" >&2
    return 1
  fi
  rm -f "$headers"
  status="${out##*$'\n'}"
  out="${out%$'\n'*}"
  case "$status" in
    2??)
      printf '%s' "$out"
      return 0
      ;;
    404) return 44 ;;
    *)
      printf 'ERROR: %s %s failed (HTTP %s): %s: %s\n' "$method" "$url" "$status" \
        "$(printf '%s' "$out" | json_get error.code 2> /dev/null || true)" "$(printf '%s' "$out" | json_get error.message 2> /dev/null || true)" >&2
      return 1
      ;;
  esac
}

graph() { rest "$1" "https://graph.microsoft.com/v1.0/$2" 'https://graph.microsoft.com' "${3:-}"; }
arm() { rest "$1" "$2" 'https://management.azure.com' "${3:-}"; }

# Key Vault secrets through ARM. ARM never returns a secret's value, so this can only check existence and write.
kv_arm_uri() {
  printf 'https://management.azure.com/subscriptions/%s/resourceGroups/%s/providers/Microsoft.KeyVault/vaults/%s/secrets/%s?api-version=2024-11-01' \
    "$SUBSCRIPTION_ID" "$RESOURCE_GROUP" "$KEY_VAULT" "$1"
}

# Prints the secret's data-plane URI, or nothing when it does not exist.
kv_secret_uri() {
  local out rc
  set +e
  out="$(arm GET "$(kv_arm_uri "$1")")"
  rc=$?
  set -e
  if ((rc == 44)); then return 0; fi
  if ((rc != 0)); then die "Key Vault lookup for '$1' failed (see the error above)."; fi
  printf '%s' "$out" | json_get properties.secretUri
}

kv_set() { # kv_set <name> <value> [expiry as epoch seconds] [label shown in dry-run]
  local name="$1" value="$2" expiry="${3:-}" label="${4:-<hidden>}" body
  if $DRY_RUN; then
    printf '  [dry-run] key vault secret set %s/%s (ARM; value %s)\n' "$KEY_VAULT" "$name" "$label"
    return 0
  fi
  body="$(KV_VALUE="$value" KV_EXPIRY="$expiry" node -e 'const attributes = { enabled: true }; if (process.env.KV_EXPIRY) attributes.exp = Number(process.env.KV_EXPIRY); process.stdout.write(JSON.stringify({ properties: { value: process.env.KV_VALUE, contentType: "text/plain", attributes } }));')"
  arm PUT "$(kv_arm_uri "$name")" "$body" > /dev/null
}

# ---- Inputs from provisioning outputs -------------------------------------------------------------------------------
ENV_NAME="$(require_setting AZURE_ENV_NAME)"
RESOURCE_GROUP="$(require_setting AZURE_RESOURCE_GROUP)"
APP_NAME="$(require_setting SERVICE_HUB_NAME)"
FQDN="$(require_setting SERVICE_HUB_FQDN)"
KEY_VAULT="$(require_setting AZURE_KEY_VAULT_NAME)"
KEY_VAULT_ENDPOINT="$(require_setting AZURE_KEY_VAULT_ENDPOINT)"
REGISTRY_NAME="$(require_setting AZURE_CONTAINER_REGISTRY_NAME)"
REGISTRY_SERVER="$(require_setting AZURE_CONTAINER_REGISTRY_ENDPOINT)"
POOL_NAME="$(setting SESSION_POOL_NAME)"   # empty unless ENABLE_SESSION_POOL=true
HUB_IDENTITY_ID="$(require_setting AZURE_USER_ASSIGNED_IDENTITY_HUB_ID)"
SANDBOX_IDENTITY_ID="$(require_setting AZURE_USER_ASSIGNED_IDENTITY_SANDBOXES_ID)"
TENANT_ID="$(require_setting AZURE_TENANT_ID)"
[[ "$KEY_VAULT_ENDPOINT" == */ ]] || KEY_VAULT_ENDPOINT="$KEY_VAULT_ENDPOINT/"

ENTRA_SECRET_NAME='entra-client-secret'
VAPID_SECRET_NAME='vapid-private-key'
VAPID_PUBLIC_SECRET_NAME='vapid-public-key'

if $DRY_RUN; then say 'DRY RUN: mutating commands are printed, not executed'; fi

# ---- 1-2. Entra app registration, client secret in Key Vault, Easy Auth ------------------------------------------------
entra_client_id=''
if is_true "$(setting BOTDESK_SKIP_ENTRA)"; then
  say 'skipping Entra app registration (BOTDESK_SKIP_ENTRA). The hub rejects requests until Container Apps authentication is configured.'
else
  display_name="BotDesk ($ENV_NAME)"
  redirect_uri="https://$FQDN/.auth/login/aad/callback"
  issuer="https://login.microsoftonline.com/$TENANT_ID/v2.0"
  auth_action="$(setting AUTH_UNAUTHENTICATED_ACTION RedirectToLoginPage)"
  excluded_paths="$(setting AUTH_EXCLUDED_PATHS '/api/health,/hooks/*')"

  say "Entra app registration '$display_name'"
  command -v node > /dev/null 2>&1 || die 'Node.js 22+ is required for the Entra step (JSON handling). Install it or set BOTDESK_SKIP_ENTRA=true.'
  command -v curl > /dev/null 2>&1 || die 'curl is required for the Entra step. Install it or set BOTDESK_SKIP_ENTRA=true.'
  app_select='$select=id,appId,displayName,web'
  app_json=''
  entra_client_id="$(setting ENTRA_CLIENT_ID)"
  if [[ -n "$entra_client_id" ]]; then
    set +e
    app_json="$(graph GET "applications(appId='$entra_client_id')?$app_select")"
    rc=$?
    set -e
    if ((rc == 44)); then die "App registration $entra_client_id was not found (ENTRA_CLIENT_ID is stale?). Remove it with: azd env set ENTRA_CLIENT_ID '' and re-run."; fi
    if ((rc != 0)); then die 'Looking up the app registration in Microsoft Graph failed (see the error above).'; fi
  else
    name_filter="$(urlencode "displayName eq '${display_name//\'/\'\'}'")"
    apps="$(graph GET "applications?\$filter=$name_filter&$app_select")" || die 'Looking up app registrations in Microsoft Graph failed (see the error above).'
    count="$(printf '%s' "$apps" | json_get value.length)"
    if ((count > 1)); then die "Found $count app registrations named '$display_name'. Choose one: azd env set ENTRA_CLIENT_ID <appId>"; fi
    if ((count == 1)); then
      app_json="$(printf '%s' "$apps" | json_get value.0)"
      note "adopting existing app registration $(printf '%s' "$app_json" | json_get appId)"
    fi
  fi

  if [[ -z "$app_json" ]]; then
    note 'creating app registration (single tenant, ID token issuance on)'
    if $DRY_RUN; then
      printf "  [dry-run] graph POST applications (displayName '%s', AzureADMyOrg, redirect URI %s, ID tokens on)\n" "$display_name" "$redirect_uri"
      app_object_id='<new-object-id>'
      entra_client_id='<new-app-id>'
    else
      body="$(node -e 'process.stdout.write(JSON.stringify({ displayName: process.argv[1], signInAudience: "AzureADMyOrg", web: { redirectUris: [process.argv[2]], implicitGrantSettings: { enableIdTokenIssuance: true } } }))' "$display_name" "$redirect_uri")"
      app_json="$(graph POST applications "$body")" || die 'Creating the app registration failed (see the error above).'
      app_object_id="$(printf '%s' "$app_json" | json_get id)"
      entra_client_id="$(printf '%s' "$app_json" | json_get appId)"
      owner_id="$(setting AZURE_PRINCIPAL_ID)"
      if [[ -z "$owner_id" ]]; then owner_id="$(graph GET 'me?$select=id' 2> /dev/null | json_get id 2> /dev/null || true)"; fi
      if [[ -n "$owner_id" ]]; then
        graph POST "applications/$app_object_id/owners/\$ref" "{\"@odata.id\":\"https://graph.microsoft.com/v1.0/directoryObjects/$owner_id\"}" > /dev/null 2>&1 \
          || warn "Could not add $owner_id as an owner of the app registration."
      fi
    fi
  else
    app_object_id="$(printf '%s' "$app_json" | json_get id)"
    entra_client_id="$(printf '%s' "$app_json" | json_get appId)"
    uris="$(printf '%s' "$app_json" | json_get web.redirectUris | node -e 'const text = require("fs").readFileSync(0, "utf8"); for (const uri of text ? JSON.parse(text) : []) console.log(uri);')"
    id_token="$(printf '%s' "$app_json" | json_get web.implicitGrantSettings.enableIdTokenIssuance)"
    if ! grep -qxF "$redirect_uri" <<< "$uris" || [[ "$id_token" != "true" ]]; then
      note 'updating redirect URI / ID token issuance'
      if $DRY_RUN; then
        printf '  [dry-run] graph PATCH applications/%s (add redirect URI %s, ID tokens on)\n' "$app_object_id" "$redirect_uri"
      else
        body="$(printf '%s\n%s\n' "$uris" "$redirect_uri" | node -e 'const uris = [...new Set(require("fs").readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean))]; process.stdout.write(JSON.stringify({ web: { redirectUris: uris, implicitGrantSettings: { enableIdTokenIssuance: true } } }))')"
        graph PATCH "applications/$app_object_id" "$body" > /dev/null || die 'Updating the app registration failed (see the error above).'
      fi
    fi
  fi
  note "client id: $entra_client_id"

  if $DRY_RUN && [[ "$entra_client_id" == '<'* ]]; then
    sp_count=0
  else
    sp_filter="$(urlencode "appId eq '$entra_client_id'")"
    sp_json="$(graph GET "servicePrincipals?\$filter=$sp_filter&\$select=id")" || die 'Looking up the service principal in Microsoft Graph failed (see the error above).'
    sp_count="$(printf '%s' "$sp_json" | json_get value.length)"
  fi
  if ((sp_count == 0)); then
    note 'creating the service principal (enterprise application)'
    if $DRY_RUN; then
      printf '  [dry-run] graph POST servicePrincipals (appId %s)\n' "$entra_client_id"
    else
      # A new app registration can take a few seconds to replicate before its service principal can be created.
      RETRY_ATTEMPTS=8 RETRY_DELAY=5 retry 'Service principal creation' graph POST servicePrincipals "{\"appId\":\"$entra_client_id\"}" > /dev/null \
        || die 'Creating the service principal failed (see the error above).'
    fi
  fi

  say 'client secret in Key Vault'
  existing_secret_uri="$(kv_secret_uri "$ENTRA_SECRET_NAME")"
  if [[ -z "$existing_secret_uri" ]] || is_true "$(setting BOTDESK_ROTATE_ENTRA_SECRET)"; then
    years="$(setting BOTDESK_ENTRA_SECRET_YEARS 1)"
    expires="$(date -u -d "+${years} year" '+%Y-%m-%dT%H:%M:%SZ' 2> /dev/null || date -u -v+"${years}"y '+%Y-%m-%dT%H:%M:%SZ')"
    expiry_epoch="$(node -p 'Math.floor(new Date(process.argv[1]).getTime() / 1000)' "$expires")"
    secret_value=''
    if $DRY_RUN; then
      printf '  [dry-run] graph POST applications/%s/addPassword (%s year(s); the secret is captured, never printed)\n' "$app_object_id" "$years"
    else
      body="$(node -e 'process.stdout.write(JSON.stringify({ passwordCredential: { displayName: process.argv[1], endDateTime: process.argv[2] } }))' "botdesk-$ENV_NAME" "$expires")"
      secret_json=''
      for attempt in 1 2 3 4 5 6; do
        if secret_json="$(graph POST "applications/$app_object_id/addPassword" "$body")"; then break; fi
        if ((attempt == 6)); then die 'Creating the client secret failed (see the error above).'; fi
        note "client secret creation not ready (attempt $attempt/6); retrying in 5s"
        sleep 5
      done
      secret_value="$(printf '%s' "$secret_json" | json_get secretText)"
      secret_json=''
      [[ -n "$secret_value" ]] || die 'Creating the client secret returned no value.'
    fi
    RETRY_ATTEMPTS=4 RETRY_DELAY=5 retry 'Key Vault write' kv_set "$ENTRA_SECRET_NAME" "$secret_value" "$expiry_epoch" || die 'Could not store the client secret in Key Vault (see the error above).'
    secret_value=''
    note "stored $ENTRA_SECRET_NAME in $KEY_VAULT (value hidden)"
  else
    note "$ENTRA_SECRET_NAME already exists in $KEY_VAULT (use BOTDESK_ROTATE_ENTRA_SECRET=true to rotate)"
  fi

  say "wiring Container Apps authentication on $APP_NAME"
  secret_uri="${KEY_VAULT_ENDPOINT}secrets/$ENTRA_SECRET_NAME"
  retry 'Container App Key Vault reference' mutate \
    "containerapp secret set -g $RESOURCE_GROUP -n $APP_NAME --secrets $ENTRA_SECRET_NAME=keyvaultref:$secret_uri,identityref:$HUB_IDENTITY_ID -o none" \
    containerapp secret set -g "$RESOURCE_GROUP" -n "$APP_NAME" \
    --secrets "$ENTRA_SECRET_NAME=keyvaultref:$secret_uri,identityref:$HUB_IDENTITY_ID" -o none > /dev/null \
    || die 'Could not create the Key Vault secret reference on the container app.'
  mutate "containerapp auth microsoft update -g $RESOURCE_GROUP -n $APP_NAME --client-id $entra_client_id --client-secret-name $ENTRA_SECRET_NAME --issuer $issuer --yes -o none" \
    containerapp auth microsoft update -g "$RESOURCE_GROUP" -n "$APP_NAME" --client-id "$entra_client_id" \
    --client-secret-name "$ENTRA_SECRET_NAME" --issuer "$issuer" --yes -o none > /dev/null
  mutate "containerapp auth update -g $RESOURCE_GROUP -n $APP_NAME --enabled true --unauthenticated-client-action $auth_action --excluded-paths $excluded_paths --require-https true --yes -o none" \
    containerapp auth update -g "$RESOURCE_GROUP" -n "$APP_NAME" --enabled true --unauthenticated-client-action "$auth_action" \
    --excluded-paths "$excluded_paths" --require-https true --yes -o none > /dev/null

  if ! $DRY_RUN; then
    auth_enabled="$(az_sub containerapp auth show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query 'platform.enabled || properties.platform.enabled' -o tsv)"
    auth_client="$(az_sub containerapp auth show -g "$RESOURCE_GROUP" -n "$APP_NAME" --query 'identityProviders.azureActiveDirectory.registration.clientId || properties.identityProviders.azureActiveDirectory.registration.clientId' -o tsv)"
    if [[ "$auth_enabled" != "true" || "$auth_client" != "$entra_client_id" ]]; then
      die "Container Apps authentication is not enabled with client $entra_client_id on $APP_NAME. Fix it before deploying the hub."
    fi
    note "authentication enabled (action: $auth_action; excluded paths: $excluded_paths)"
  fi
  azd_env_set ENTRA_CLIENT_ID "$entra_client_id"
fi

# ---- 3. Web-push VAPID key pair ------------------------------------------------------------------------------------------
vapid_public_key=''
if is_true "$(setting BOTDESK_SKIP_VAPID)"; then
  say 'skipping VAPID keys (BOTDESK_SKIP_VAPID). Web push stays disabled until VAPID_* are configured.'
elif ! command -v node > /dev/null 2>&1; then
  warn 'Node.js was not found; skipping VAPID key generation. Install Node 22+ and re-run, or set BOTDESK_SKIP_VAPID=true.'
else
  say 'web-push VAPID keys'
  private_exists="$(kv_secret_uri "$VAPID_SECRET_NAME")"
  # ARM cannot read a secret's value, so the public key comes from the azd environment (written below on the first run).
  # The vault's data plane is only a fallback: it is unreachable when public network access is disabled.
  vapid_public_key="$(setting VAPID_PUBLIC_KEY)"
  if [[ -n "$private_exists" && -z "$vapid_public_key" ]]; then
    vapid_public_key="$(az_sub keyvault secret show --vault-name "$KEY_VAULT" --name "$VAPID_PUBLIC_SECRET_NAME" --query value -o tsv 2> /dev/null || true)"
    if [[ -z "$vapid_public_key" ]]; then
      warn 'The VAPID private key exists but its public key is unknown here (no VAPID_PUBLIC_KEY in the azd environment and the vault data plane is unreachable). Generating a new pair; existing push subscriptions must subscribe again.'
    fi
  fi
  if [[ -z "$private_exists" || -z "$vapid_public_key" ]]; then
    if ! generated="$(node - << 'JS'
const { generateKeyPairSync } = require('node:crypto');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = privateKey.export({ format: 'jwk' });
const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
process.stdout.write(pub.toString('base64url') + '\n' + jwk.d);
JS
    )"; then
      die 'Generating the VAPID key pair failed (node exited with an error).'
    fi
    vapid_public="$(printf '%s\n' "$generated" | sed -n '1p')"
    vapid_private="$(printf '%s\n' "$generated" | sed -n '2p')"
    [[ -n "$vapid_public" && -n "$vapid_private" ]] || die 'Generating the VAPID key pair returned no keys.'
    RETRY_ATTEMPTS=4 RETRY_DELAY=5 retry 'Key Vault write' kv_set "$VAPID_SECRET_NAME" "$vapid_private" '' '<hidden>' || die 'Could not store the VAPID private key in Key Vault (see the error above).'
    RETRY_ATTEMPTS=4 RETRY_DELAY=5 retry 'Key Vault write' kv_set "$VAPID_PUBLIC_SECRET_NAME" "$vapid_public" '' '<public key>' || die 'Could not store the VAPID public key in Key Vault (see the error above).'
    vapid_public_key="$vapid_public"
    vapid_private=''
    generated=''
    note "stored $VAPID_SECRET_NAME and $VAPID_PUBLIC_SECRET_NAME in $KEY_VAULT (private value hidden)"
  else
    note 'VAPID keys already exist in Key Vault'
  fi
  vapid_uri="${KEY_VAULT_ENDPOINT}secrets/$VAPID_SECRET_NAME"
  retry 'Container App Key Vault reference' mutate \
    "containerapp secret set -g $RESOURCE_GROUP -n $APP_NAME --secrets $VAPID_SECRET_NAME=keyvaultref:$vapid_uri,identityref:$HUB_IDENTITY_ID -o none" \
    containerapp secret set -g "$RESOURCE_GROUP" -n "$APP_NAME" \
    --secrets "$VAPID_SECRET_NAME=keyvaultref:$vapid_uri,identityref:$HUB_IDENTITY_ID" -o none > /dev/null \
    || die 'Could not create the Key Vault secret reference on the container app.'
  azd_env_set VAPID_PUBLIC_KEY "$vapid_public_key"
fi

# ---- 4-5. Computer image, session pool, hub environment ----------------------------------------------------------------
computer_image=''
computer_port="$(setting COMPUTER_SERVER_PORT 8080)"
if is_true "$(setting BOTDESK_SKIP_IMAGE_BUILD)"; then
  say 'skipping the computer image build (BOTDESK_SKIP_IMAGE_BUILD)'
else
  dockerfile="$(setting COMPUTER_DOCKERFILE src/computer-server/Dockerfile)"
  dockerfile="${dockerfile#./}"
  if [[ ! -f "$dockerfile" ]]; then
    warn "$dockerfile does not exist yet; skipping the computer image build. Re-run 'azd provision' after the Dockerfile lands."
  else
    say "computer image from $dockerfile"

    # Build context. Precedence: COMPUTER_BUILD_CONTEXT, a "# botdesk:context=<path>" comment in the Dockerfile, then a
    # heuristic: the repo root when the Dockerfile copies workspace paths (src/..., tsconfig.base.json), else its own folder.
    context="$(setting COMPUTER_BUILD_CONTEXT)"
    if [[ -z "$context" ]]; then
      context="$(grep -m1 -E '^[[:space:]]*#[[:space:]]*botdesk:context=' "$dockerfile" | sed -E 's/.*botdesk:context=([^[:space:]]+).*/\1/' || true)"
    fi
    if [[ -z "$context" ]]; then
      needs_root=false
      while IFS= read -r line; do
        if [[ "$line" =~ ^[[:space:]]*([Cc][Oo][Pp][Yy]|[Aa][Dd][Dd])[[:space:]]+(.+)$ && "$line" != *--from=* ]]; then
          read -ra tokens <<< "${BASH_REMATCH[2]}"
          sources=()
          for token in "${tokens[@]}"; do
            if [[ "$token" != --* ]]; then sources+=("$token"); fi
          done
          count=${#sources[@]}
          if ((count >= 2)); then
            for ((i = 0; i < count - 1; i++)); do
              if [[ "${sources[i]}" =~ ^(\./)?(src/|tsconfig\.base\.json$) ]]; then needs_root=true; fi
            done
          fi
        fi
      done < "$dockerfile"
      if $needs_root; then context='.'; else context="$(dirname "$dockerfile")"; fi
    fi
    context="${context#./}"
    context="${context%/}"
    context="${context:-.}"
    if [[ "$context" == "." ]]; then
      dockerfile_in_context="$dockerfile"
    elif [[ "$dockerfile" == "$context/"* ]]; then
      dockerfile_in_context="${dockerfile#"$context"/}"
    else
      die "Dockerfile $dockerfile is outside the build context $context."
    fi
    note "build context: $context (Dockerfile: $dockerfile_in_context)"

    # Port: EXPOSE from the Dockerfile, unless COMPUTER_SERVER_PORT is set.
    if [[ -z "$(setting COMPUTER_SERVER_PORT)" ]]; then
      exposed="$(grep -m1 -iE '^[[:space:]]*EXPOSE[[:space:]]+[0-9]+' "$dockerfile" | sed -E 's/^[[:space:]]*[Ee][Xx][Pp][Oo][Ss][Ee][[:space:]]+([0-9]+).*/\1/' || true)"
      if [[ -n "$exposed" ]]; then computer_port="$exposed"; fi
    fi
    note "session target port: $computer_port"

    # Content tag: unchanged sources keep the same tag, so unchanged images are not rebuilt.
    if command -v sha256sum > /dev/null 2>&1; then SHA256=(sha256sum); else SHA256=(shasum -a 256); fi
    if [[ "$context" == "." ]]; then
      hash_inputs=(src/computer-server src/computer-core src/shared package.json package-lock.json tsconfig.base.json scripts/build-computer-server.mjs scripts/install-desktop.sh)
    else
      hash_inputs=("$context")
    fi
    existing_inputs=()
    for path in "${hash_inputs[@]}"; do
      if [[ -e "$path" ]]; then existing_inputs+=("$path"); fi
    done
    manifest="$(find "${existing_inputs[@]}" -type f ! -path '*/node_modules/*' ! -path '*/dist/*' ! -path '*/coverage/*' ! -path '*/test-results/*' ! -path '*/.scratch/*' \
      | LC_ALL=C sort | while IFS= read -r file; do "${SHA256[@]}" "$file"; done)"
    tag="$(printf '%s' "$manifest" | "${SHA256[@]}" | cut -c1-12)"
    computer_image="$REGISTRY_SERVER/computer:$tag"

    tags="$(az_sub acr repository show-tags -n "$REGISTRY_NAME" --repository computer -o tsv 2> /dev/null || true)"
    if grep -qxF "$tag" <<< "$tags" && ! is_true "$(setting BOTDESK_FORCE_IMAGE_BUILD)"; then
      note "image computer:$tag already in $REGISTRY_NAME (BOTDESK_FORCE_IMAGE_BUILD=true rebuilds)"
    else
      note "building computer:$tag with ACR Tasks (no local Docker needed)"
      mutate "acr build -r $REGISTRY_NAME -t computer:$tag -f $dockerfile_in_context $context" \
        acr build -r "$REGISTRY_NAME" -t "computer:$tag" -f "$dockerfile_in_context" "$context"
    fi

    if [[ -n "$POOL_NAME" ]]; then
      current_image="$(az_sub containerapp sessionpool show -n "$POOL_NAME" -g "$RESOURCE_GROUP" --query 'properties.customContainerTemplate.containers[0].image' -o tsv 2> /dev/null || true)"
      current_port="$(az_sub containerapp sessionpool show -n "$POOL_NAME" -g "$RESOURCE_GROUP" --query 'properties.customContainerTemplate.ingress.targetPort' -o tsv 2> /dev/null || true)"
      if [[ "$current_image" != "$computer_image" || "$current_port" != "$computer_port" ]]; then
        note "updating session pool $POOL_NAME"
        mutate "containerapp sessionpool update -n $POOL_NAME -g $RESOURCE_GROUP --image $computer_image --target-port $computer_port --registry-server $REGISTRY_SERVER --registry-identity $SANDBOX_IDENTITY_ID -o none" \
          containerapp sessionpool update -n "$POOL_NAME" -g "$RESOURCE_GROUP" --image "$computer_image" --target-port "$computer_port" \
          --registry-server "$REGISTRY_SERVER" --registry-identity "$SANDBOX_IDENTITY_ID" -o none > /dev/null
      else
        note "session pool already uses $computer_image"
      fi
    else
      note 'no session pool is deployed (ENABLE_SESSION_POOL is not true): nothing to update'
    fi
    azd_env_set SANDBOX_IMAGE "$computer_image"
    azd_env_set COMPUTER_SERVER_PORT "$computer_port"
  fi
fi

env_pairs=()
if [[ -n "$computer_image" ]]; then env_pairs+=("SANDBOX_IMAGE=$computer_image"); fi
if [[ -n "$vapid_public_key" ]]; then
  env_pairs+=("VAPID_PUBLIC_KEY=$vapid_public_key" "VAPID_PRIVATE_KEY=secretref:$VAPID_SECRET_NAME" "VAPID_SUBJECT=$(setting VAPID_SUBJECT "https://$FQDN")")
fi
if ((${#env_pairs[@]} > 0)); then
  say "updating hub environment variables on $APP_NAME"
  mutate "containerapp update -g $RESOURCE_GROUP -n $APP_NAME --set-env-vars ${env_pairs[*]} -o none" \
    containerapp update -g "$RESOURCE_GROUP" -n "$APP_NAME" --set-env-vars "${env_pairs[@]}" -o none > /dev/null
fi

# Subsequent `azd provision` runs keep the image azd deploys instead of resetting it to the placeholder.
azd_env_set SERVICE_HUB_RESOURCE_EXISTS true

say 'summary'
echo "  hub url:              https://$FQDN"
echo "  entra client id:      ${entra_client_id:-(skipped)}"
echo "  computer image:       ${computer_image:-(not built)}"
echo "  sandbox group/region: $(setting SANDBOX_GROUP '?') / $(setting SANDBOX_REGION '?')"
if [[ -n "$POOL_NAME" ]]; then
  echo "  session pool:         $POOL_NAME ($(setting SESSION_POOL_ENDPOINT '?'))"
else
  echo '  session pool:         (not deployed)'
fi
echo 'postprovision: OK. Next: azd deploy (azd up runs it for you).'

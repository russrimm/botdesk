<#
.SYNOPSIS
  Creates (or updates) the DEDICATED WSL2 distro "botdesk-computer" that hosts the BotDesk Linux computer.

.DESCRIPTION
  Thin wrapper around src/computer-core/src/provisioners/wsl/cli.ts. Idempotent and safe to re-run:
    1. installs Ubuntu 24.04 under the new name (`wsl --install --no-launch -d Ubuntu-24.04 --name botdesk-computer`),
       or imports the official Ubuntu 24.04 WSL rootfs when this WSL cannot name installs
    2. hardens it (no Windows drive mounts, no Windows interop; systemd off)
    3. runs scripts/install-desktop.sh inside it as root (Xvfb, openbox, xdotool, Chromium, Node 24, the `bot` user)
    4. deploys the computer-server bundle (dist/computer-server, built with `npm run build:computer`)
  It never touches your other distros (Ubuntu-24.04, PCMClawUbuntu, ...): only names starting with "botdesk-" are managed.
  The first run downloads several hundred MB and takes 10-20 minutes.

.PARAMETER ForceImport   Skip `wsl --install` and import the official rootfs.
.PARAMETER Reinstall     Run install-desktop.sh again even though the desktop is installed.
.PARAMETER LibreOffice   Also install LibreOffice (large).
.PARAMETER TestTools     Also install tesseract-ocr (used by the opt-in live tests to read screenshots).
.PARAMETER SkipBuild     Do not build the server bundle when dist/computer-server is missing.
#>
[CmdletBinding()]
param(
  [string]$Distro = 'botdesk-computer',
  [string]$InstallDir,
  [string]$StateDir,
  [switch]$ForceImport,
  [switch]$Reinstall,
  [switch]$LibreOffice,
  [switch]$TestTools,
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $SkipBuild -and -not (Test-Path (Join-Path $root 'dist\computer-server\main.mjs'))) {
  Write-Host 'Building the computer-server bundle (npm run build:computer)...'
  & npm run build:computer
  if ($LASTEXITCODE -ne 0) { throw 'npm run build:computer failed' }
}

$cliArgs = @('setup', '--distro', $Distro)
if ($InstallDir) { $cliArgs += @('--install-dir', $InstallDir) }
if ($StateDir) { $cliArgs += @('--state-dir', $StateDir) }
if ($ForceImport) { $cliArgs += '--force-import' }
if ($Reinstall) { $cliArgs += '--reinstall' }
if ($LibreOffice) { $cliArgs += '--libreoffice' }
if ($TestTools) { $cliArgs += '--test-tools' }

& node (Join-Path $root 'node_modules\tsx\dist\cli.mjs') (Join-Path $root 'src\computer-core\src\provisioners\wsl\cli.ts') @cliArgs
exit $LASTEXITCODE

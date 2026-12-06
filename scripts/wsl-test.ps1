<#
.SYNOPSIS
  Runs the opt-in live validation of the Linux desktop computer in the dedicated WSL2 distro "botdesk-computer".

.DESCRIPTION
  Builds the server bundle, deploys it into the distro, starts the supervisor, checks everything from Windows
  (desktop screenshots, xdotool typing into xterm, a headed-Chromium login through fillSecret, exec, files, state, SSE frames)
  and stops the supervisor again. The distro stays installed. Needs scripts\wsl-setup.ps1 to have run once (with -TestTools
  for the OCR check). Not part of `npm test`.
#>
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
& npm run test:wsl -w '@botdesk/computer-server'
exit $LASTEXITCODE

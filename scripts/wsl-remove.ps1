<#
.SYNOPSIS
  Removes the dedicated WSL2 distro "botdesk-computer" (unregisters it and DELETES its virtual disk).

.DESCRIPTION
  Only distros named "botdesk-*" can be removed; Ubuntu-24.04, PCMClawUbuntu and every other distro are never touched.
  Pass -Yes to confirm; without it the script only explains what it would do.
#>
[CmdletBinding()]
param(
  [string]$Distro = 'botdesk-computer',
  [string]$StateDir,
  [switch]$Yes
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliArgs = @('remove', '--distro', $Distro)
if ($StateDir) { $cliArgs += @('--state-dir', $StateDir) }
if ($Yes) { $cliArgs += '--yes' }
& node (Join-Path $root 'node_modules\tsx\dist\cli.mjs') (Join-Path $root 'src\computer-core\src\provisioners\wsl\cli.ts') @cliArgs
exit $LASTEXITCODE

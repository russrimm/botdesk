<#
.SYNOPSIS
  Shows the state of the dedicated WSL2 distro "botdesk-computer" and of the computer-server inside it.
#>
[CmdletBinding()]
param(
  [string]$Distro = 'botdesk-computer',
  [int]$Port = 18080,
  [string]$StateDir
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliArgs = @('status', '--distro', $Distro, '--port', $Port)
if ($StateDir) { $cliArgs += @('--state-dir', $StateDir) }
& node (Join-Path $root 'node_modules\tsx\dist\cli.mjs') (Join-Path $root 'src\computer-core\src\provisioners\wsl\cli.ts') @cliArgs
exit $LASTEXITCODE

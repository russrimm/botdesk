<#
.SYNOPSIS
  Stops the computer-server in the dedicated WSL2 distro "botdesk-computer" (the distro stays installed).
  -Terminate also shuts the distro down to free its memory.
#>
[CmdletBinding()]
param(
  [string]$Distro = 'botdesk-computer',
  [int]$Port = 18080,
  [string]$StateDir,
  [switch]$Terminate
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliArgs = @('stop', '--distro', $Distro, '--port', $Port)
if ($StateDir) { $cliArgs += @('--state-dir', $StateDir) }
if ($Terminate) { $cliArgs += '--terminate' }
& node (Join-Path $root 'node_modules\tsx\dist\cli.mjs') (Join-Path $root 'src\computer-core\src\provisioners\wsl\cli.ts') @cliArgs
exit $LASTEXITCODE

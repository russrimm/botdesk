<#
.SYNOPSIS
  Starts the computer-server in the dedicated WSL2 distro and keeps it running until Ctrl+C.

.DESCRIPTION
  Useful for manual checks. The BotDesk Hub starts and stops the same server itself through the
  `local-linux-desktop` backend. -Vnc also starts x11vnc + noVNC (loopback only) to watch the desktop.
#>
[CmdletBinding()]
param(
  [string]$Distro = 'botdesk-computer',
  [int]$Port = 18080,
  [string]$StateDir,
  [switch]$Vnc,
  [switch]$Headless
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliArgs = @('start', '--distro', $Distro, '--port', $Port)
if ($StateDir) { $cliArgs += @('--state-dir', $StateDir) }
if ($Vnc) { $cliArgs += '--vnc' }
if ($Headless) { $cliArgs += '--headless' }
& node (Join-Path $root 'node_modules\tsx\dist\cli.mjs') (Join-Path $root 'src\computer-core\src\provisioners\wsl\cli.ts') @cliArgs
exit $LASTEXITCODE

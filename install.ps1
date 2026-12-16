$ErrorActionPreference = "Stop"

$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DestRoot = if ($env:ANTIGRAVITY_PLUGINS_DIR) { $env:ANTIGRAVITY_PLUGINS_DIR } else { Join-Path $HOME ".gemini\config\plugins" }
$DestDir = Join-Path $DestRoot "agent-history-bridge"

New-Item -ItemType Directory -Force -Path $DestDir | Out-Null

$Items = @("plugin.json", "mcp_config.json", "README.md", "LICENSE", "assets", "bin", "dist", "skills")
foreach ($Item in $Items) {
  $From = Join-Path $SrcDir $Item
  $To = Join-Path $DestDir $Item
  if (Test-Path $From) {
    if (Test-Path $To) { Remove-Item -Recurse -Force $To }
    Copy-Item -Recurse -Force $From $To
  }
}

Write-Host "✅ Installed Agent History Bridge to: $DestDir"
Write-Host "   Antigravity discovers plugins automatically. Open 'Agent 历史接续' from the left sidebar or '+' side pane menu."

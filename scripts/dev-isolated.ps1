# Run `pnpm tauri dev` beside an installed ymux without sharing its data:
# config/state go to YMUX_DEV_CONFIG_DIR (debug builds only) and WebView2 data
# to a separate identifier (tauri.devbuild.conf.json).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$base = Join-Path $env:LOCALAPPDATA 'ymux-devbuild\config'
$env:YMUX_DEV_CONFIG_DIR = $base
$data = Join-Path $base 'ymux'
New-Item -ItemType Directory -Force -Path $data | Out-Null

$target = Join-Path $data 'config.toml'
$live = Join-Path $env:APPDATA 'ymux\config.toml'
if (Test-Path $target) {
    Write-Host "Dev config exists, left as is: $target"
} elseif (Test-Path $live) {
    Copy-Item $live $target
    Write-Host "Copied $live -> $target (first run; nothing else is copied)"
} else {
    Write-Host "No live config.toml to copy; the dev build starts fresh in $data"
}

# Don't hand a launching tool's environment down to the panes: an agent shell
# (e.g. Claude Code) exports NO_COLOR, CLAUDECODE, AI_AGENT and session tokens,
# which turn every pane's output monochrome and make nested agents misbehave.
foreach ($name in @('NO_COLOR', 'FORCE_COLOR', 'CLAUDECODE', 'AI_AGENT', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_PLUGIN_DATA', 'CODEX_COMPANION_TRANSCRIPT_PATH')) {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}
Get-ChildItem Env: | Where-Object { $_.Name -like 'CLAUDE_CODE_*' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }

Set-Location $root
pnpm tauri dev -c src-tauri/tauri.devbuild.conf.json

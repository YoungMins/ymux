# Run `pnpm tauri dev` beside an installed ymux without sharing its data:
# config/state go to YMUX_DEV_CONFIG_DIR (debug builds only) and WebView2 data
# to a separate identifier (tauri.devbuild.conf.json).
param([switch]$CopyLive)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$base = Join-Path $env:LOCALAPPDATA 'ymux-devbuild\config'
$env:YMUX_DEV_CONFIG_DIR = $base
$data = Join-Path $base 'ymux'
New-Item -ItemType Directory -Force -Path $data | Out-Null

# The dev build starts with its own, empty profile (its own workspaces,
# shells detected afresh). Pass -CopyLive to start from a copy of the
# installed ymux's config.toml instead (only if the dev profile has none).
$target = Join-Path $data 'config.toml'
$live = Join-Path $env:APPDATA 'ymux\config.toml'
if (Test-Path $target) {
    Write-Host "Dev config: $target"
} elseif ($CopyLive -and (Test-Path $live)) {
    Copy-Item $live $target
    Write-Host "Copied $live -> $target"
} else {
    Write-Host "Fresh dev profile in $data"
}

# Don't hand a launching tool's environment down to the panes: an agent shell
# (e.g. Claude Code) exports NO_COLOR, CLAUDECODE, AI_AGENT and session tokens,
# which turn every pane's output monochrome and make nested agents misbehave.
foreach ($name in @('NO_COLOR', 'FORCE_COLOR', 'CLAUDECODE', 'AI_AGENT', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_PLUGIN_DATA', 'CODEX_COMPANION_TRANSCRIPT_PATH')) {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}
Get-ChildItem Env: | Where-Object { $_.Name -like 'CLAUDE_CODE_*' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
# A ymux pane's own identity (YMUX_PANE_ID, YMUX_HOOK_TOKEN, ...) must not leak into
# the dev build's panes either: their hooks would reach the installed ymux with its token.
Get-ChildItem Env: | Where-Object { $_.Name -like 'YMUX_*' -and $_.Name -notlike 'YMUX_DEV_*' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }

Set-Location $root
pnpm tauri dev -c src-tauri/tauri.devbuild.conf.json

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

Set-Location $root
pnpm tauri dev -c src-tauri/tauri.devbuild.conf.json

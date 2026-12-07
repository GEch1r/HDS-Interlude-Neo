$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$DevTools = if ($env:HDSI_DEV_TOOLS) { $env:HDSI_DEV_TOOLS } else { Join-Path $root '.dev-tools' }
$DevTools = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DevTools)
$env:TEMP = Join-Path $DevTools 'temp'
$env:TMP = $env:TEMP
$env:NPM_CONFIG_CACHE = Join-Path $DevTools 'npm-cache'
$env:npm_config_store_dir = Join-Path $DevTools 'pnpm-store'
$env:CARGO_TARGET_DIR = Join-Path $DevTools 'cargo-target'
$env:GRADLE_USER_HOME = Join-Path $DevTools 'gradle-home'
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null

if ($args.Count) {
    $command = [string]$args[0]
    $arguments = $args | Select-Object -Skip 1
    & $command @arguments
    exit $LASTEXITCODE
}

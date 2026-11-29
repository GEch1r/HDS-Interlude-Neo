$ErrorActionPreference = 'Stop'

Push-Location -LiteralPath $PSScriptRoot
try {
    New-Item -ItemType Directory -Force -Path 'data' | Out-Null
    $env:TEMP = Join-Path $PSScriptRoot 'data\temp'
    $env:TMP = $env:TEMP
    $env:npm_config_cache = Join-Path $PSScriptRoot 'data\npm-cache'
    $env:npm_config_prefix = Join-Path $PSScriptRoot 'data\npm-global'
    New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
    $env:PATH = (Join-Path $PSScriptRoot 'runtime') + ';' + $env:PATH

    Write-Host 'Koishi Console: http://127.0.0.1:5140'
    Write-Host 'HDSI Client Gateway: http://127.0.0.1:5140/hdsi-gateway'
    & .\node_modules\.bin\koishi.cmd start koishi.yml
    exit $LASTEXITCODE
} finally {
    Pop-Location
}

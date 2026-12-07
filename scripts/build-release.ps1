[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [string]$AndroidApk,
    [string]$NodeLicense,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$templates = Join-Path $PSScriptRoot 'release'
. "$PSScriptRoot\dev-env.ps1"
$env:PUPPETEER_SKIP_DOWNLOAD = 'true'
if ($Offline) { $env:CARGO_NET_OFFLINE = 'true' }
$offlineFlag = if ($Offline) { @('--offline') } else { @() }
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $root 'release' }
if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT }
if (-not $env:ANDROID_HOME) { throw 'Set ANDROID_HOME to the Android SDK directory.' }
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$target = 'x86_64-pc-windows-msvc'
$buildTools = Join-Path $env:ANDROID_HOME 'build-tools\36.0.0'
$signer = Join-Path $buildTools 'apksigner.bat'
$zipalign = Join-Path $buildTools 'zipalign.exe'
$aapt = Join-Path $buildTools 'aapt.exe'
$pnpm = (Get-Command pnpm.cmd).Source
$node = (Get-Command node.exe).Source
$tar = (Get-Command tar.exe).Source
$utf8 = [System.Text.UTF8Encoding]::new($false)

if (-not $AndroidApk) {
    $AndroidApk = Join-Path $env:CARGO_TARGET_DIR "aarch64-linux-android\release\bundle\apk\HDSI-Interlude-$version-arm64-v8a.apk"
}
$AndroidApk = (Resolve-Path -LiteralPath $AndroidApk).ProviderPath
$OutputDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)

function Invoke-Tool {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program exited with code $LASTEXITCODE ($($Arguments -join ' '))."
    }
}

function Get-Sha256 {
    param([string]$Path)
    $sha256 = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path))
    try {
        [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
        $stream.Dispose()
        $sha256.Dispose()
    }
}

function Assert-Pe {
    param([System.IO.FileInfo]$File, [uint16[]]$Machines)
    $reader = [IO.BinaryReader]::new($File.OpenRead())
    try {
        if ($File.Length -lt 70 -or $reader.ReadUInt16() -ne 0x5a4d) {
            throw "Invalid DOS header in $($File.FullName)."
        }
        $reader.BaseStream.Position = 0x3c
        $offset = $reader.ReadInt32()
        if ($offset -lt 64 -or $offset -gt $File.Length - 6) {
            throw "Invalid PE header offset in $($File.FullName)."
        }
        $reader.BaseStream.Position = $offset
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -notin $Machines) {
            throw "Invalid PE signature or target architecture in $($File.FullName)."
        }
    } finally {
        $reader.Dispose()
    }
}

function Test-Standalone {
    param([string]$Archive, [string]$Stage)
    $extracted = Join-Path $Stage 'smoke'
    New-Item -ItemType Directory -Path $extracted | Out-Null
    Invoke-Tool $tar @('-xf', $Archive, '-C', $extracted)
    $server = Join-Path $extracted 'HDSI-Neo-Server'
    $data = Join-Path $server 'data'
    if (Test-Path -LiteralPath $data) {
        throw 'The server archive contains runtime data.'
    }

    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        $port = $listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }

    $configPath = Join-Path $server 'koishi.yml'
    $config = [IO.File]::ReadAllText($configPath).Replace('port: 5140', "port: $port").Replace('host: 0.0.0.0', 'host: 127.0.0.1')
    [IO.File]::WriteAllText($configPath, $config, $utf8)
    $envScript = (Join-Path $PSScriptRoot 'dev-env.ps1').Replace("'", "''")
    $command = @"
. '$envScript'
& '.\runtime\npm.cmd' --version
if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }
& '.\start-server.ps1'
"@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $stdout = Join-Path $Stage 'server.stdout.log'
    $stderr = Join-Path $Stage 'server.stderr.log'
    $process = Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded `
        -WorkingDirectory $server -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden -PassThru
    $uri = "http://127.0.0.1:$port/hdsi-gateway/status"
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(45)
        do {
            Start-Sleep -Milliseconds 500
            $response = $null
            try {
                $response = Invoke-WebRequest -UseBasicParsing -Uri $uri -TimeoutSec 2
            } catch [Net.WebException] {
                # Koishi and its plugins start asynchronously.
            }
            if ($response -and $response.StatusCode -eq 200 -and $response.Headers['Content-Type'] -like 'application/json*') {
                $body = $response.Content
                if ($body -is [byte[]]) { $body = [Text.Encoding]::UTF8.GetString($body) }
                if (($body | ConvertFrom-Json).ok -ne $true) { throw "Unexpected gateway response: $body" }
                $console = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 5
                if ($console.StatusCode -ne 200 -or -not (Test-Path -LiteralPath (Join-Path $data 'koishi.db'))) {
                    throw 'Standalone Console or SQLite startup verification failed.'
                }
                Write-Host "HTTP 200 OK $uri"
                Write-Host $body
                return
            }
        } while (-not $process.HasExited -and [DateTime]::UtcNow -lt $deadline)
        throw "Standalone smoke test did not return HTTP 200 and ok=true at $uri."
    } catch {
        Get-Content -LiteralPath $stdout, $stderr -Encoding UTF8 | Write-Host
        throw
    } finally {
        $process.Refresh()
        if (-not $process.HasExited) {
            & taskkill.exe /PID $process.Id /T /F | Out-Null
            $process.WaitForExit(5000) | Out-Null
        }
        $process.Dispose()
    }
}

$stageRoot = Join-Path $env:TEMP 'server-stage'
New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null
$lock = [IO.File]::Open((Join-Path $stageRoot 'release.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$stage = Join-Path $stageRoot ([Guid]::NewGuid().ToString('N'))
Push-Location -LiteralPath $root
try {
    $assembly = Join-Path $stage 'release'
    $serverStage = Join-Path $stage 'HDSI-Neo-Server'
    $serverFiles = Join-Path $assembly '1-Server (服务端分发包)'
    $windowsFiles = Join-Path $assembly '2-Windows Client (Windows桌面客户端)'
    $androidFiles = Join-Path $assembly '3-Android Client (安卓客户端)'
    New-Item -ItemType Directory -Path $serverFiles, $windowsFiles, $androidFiles | Out-Null

    Invoke-Tool $pnpm (@('install', '--frozen-lockfile') + $offlineFlag)
    Invoke-Tool $pnpm @('build')
    Invoke-Tool $pnpm @('typecheck')
    $externalProtocol = '(?:require\s*\(|import\s*\(|from\s*)\s*["'']@hdsi/protocol(?:/[^"'']*)?["'']'
    if (Select-String -LiteralPath 'packages/server-plugin/lib/index.js' -Pattern $externalProtocol -Quiet) {
        throw '@hdsi/protocol must be bundled into lib/index.js.'
    }
    Get-ChildItem 'packages/server-plugin/lib' -Recurse -Filter '*.d.ts' |
        Select-String -SimpleMatch '@hdsi/protocol' | ForEach-Object { Write-Host "Protocol declaration reference: $($_.Filename):$($_.LineNumber)" }

    $pluginName = "koishi-plugin-hds-interlude-$version.tgz"
    $protocolName = "hdsi-protocol-$version.tgz"
    Invoke-Tool $pnpm @('--filter', 'koishi-plugin-hds-interlude', 'pack', '--pack-destination', $serverFiles)
    Invoke-Tool $pnpm @('--filter', '@hdsi/protocol', 'pack', '--pack-destination', $serverFiles)
    $packedJson = Invoke-Tool $tar @('-xOf', (Join-Path $serverFiles $pluginName), 'package/package.json')
    $packed = ($packedJson -join "`n") | ConvertFrom-Json
    if ($packed.dependencies.'@hdsi/protocol' -or $packed.devDependencies.'@hdsi/protocol' -ne $version) {
        throw 'Unexpected protocol dependency in the plugin tarball manifest.'
    }
    $protocolIndex = Invoke-Tool $tar @('-xOf', (Join-Path $serverFiles $protocolName), 'package/dist/index.d.ts')
    if (-not $protocolIndex) { throw 'Protocol declarations are missing from the tarball.' }

    Invoke-Tool $pnpm (@('--filter', '@hdsi/koishi-host', 'deploy', '--prod', '--legacy', '--node-linker=hoisted', $serverStage) + $offlineFlag)
    $deployed = Join-Path $serverStage 'node_modules\koishi-plugin-hds-interlude\lib\index.js'
    if ((Get-Sha256 $deployed) -ne (Get-Sha256 'packages/server-plugin/lib/index.js')) {
        throw 'The deployed server plugin differs from the workspace build.'
    }
    # The ZIP must be extractable without symlink privileges or workspace paths.
    if (Get-ChildItem -LiteralPath $serverStage -Force -Recurse -Attributes ReparsePoint | Select-Object -First 1) {
        throw 'The standalone deployment contains a symlink or junction.'
    }
    foreach ($entry in (Get-ChildItem -LiteralPath $serverStage -Force)) {
        if ($entry.Name -notin @('node_modules', 'package.json', 'koishi.yml')) {
            throw "Unexpected file in standalone host deployment: $($entry.Name)"
        }
    }
    $nodeVersion = Invoke-Tool $node @('-p', 'process.version')
    Assert-Pe (Get-Item -LiteralPath $node) @(0x8664)
    $nodeLicense = if ($NodeLicense) { $NodeLicense } else { Join-Path (Split-Path -Parent $node) 'LICENSE' }
    if (-not (Test-Path -LiteralPath $nodeLicense -PathType Leaf)) {
        throw "Pass -NodeLicense with the license from the Node.js $nodeVersion distribution."
    }
    $runtime = Join-Path $serverStage 'runtime'
    $nodeHome = Split-Path -Parent $node
    $npm = Join-Path $nodeHome 'node_modules\npm'
    New-Item -ItemType Directory -Path $runtime | Out-Null
    Copy-Item -LiteralPath $node, $nodeLicense -Destination $runtime
    $npmModules = Join-Path $runtime 'node_modules'
    New-Item -ItemType Directory -Path $npmModules | Out-Null
    Copy-Item -LiteralPath $npm -Destination $npmModules -Recurse
    Copy-Item -LiteralPath (Join-Path $nodeHome 'npm.cmd') -Destination $runtime

    $vendor = Join-Path $serverStage 'vendor'
    New-Item -ItemType Directory -Path $vendor | Out-Null
    Copy-Item -LiteralPath (Join-Path $serverFiles $pluginName) -Destination $vendor
    $hostManifest = Join-Path $serverStage 'package.json'
    $hostPackage = [IO.File]::ReadAllText($hostManifest) | ConvertFrom-Json
    $hostPackage.dependencies.'koishi-plugin-hds-interlude' = "file:vendor/$pluginName"
    [IO.File]::WriteAllText($hostManifest, ($hostPackage | ConvertTo-Json -Depth 10), $utf8)
    foreach ($file in @('koishi.yml', 'start-server.bat', 'start-server.ps1')) {
        Copy-Item -LiteralPath (Join-Path $templates $file) -Destination $serverStage -Force
    }
    $archiveName = "HDSI-Neo-Koishi-Server-v$version-win-x64.zip"
    $archive = Join-Path $stage $archiveName
    Invoke-Tool $tar @('-a', '-cf', $archive, '-C', $stage, 'HDSI-Neo-Server')
    Test-Standalone $archive $stage
    Move-Item -LiteralPath $archive -Destination $serverFiles

    $buildStarted = [DateTime]::UtcNow
    Invoke-Tool $pnpm @('--filter', '@hdsi/client', 'tauri', 'build', '--target', $target, '--ci')
    $winTarget = Join-Path $env:CARGO_TARGET_DIR "$target\release"
    $portable = Get-Item -LiteralPath (Join-Path $winTarget 'hdsi-client.exe')
    $installer = Get-Item -LiteralPath (Join-Path $winTarget "bundle\nsis\HDSI Interlude_${version}_x64-setup.exe")
    foreach ($file in @($portable, $installer)) {
        if ($file.LastWriteTimeUtc -lt $buildStarted) { throw "Stale Windows build: $($file.FullName)" }
    }
    $portableCopy = Join-Path $windowsFiles "HDSI-Interlude-Portable-$version-x64.exe"
    $installerCopy = Join-Path $windowsFiles "HDSI-Interlude-Setup-$version-x64.exe"
    Copy-Item -LiteralPath $portable.FullName -Destination $portableCopy
    Copy-Item -LiteralPath $installer.FullName -Destination $installerCopy
    Assert-Pe (Get-Item -LiteralPath $portableCopy) @(0x8664)
    # NSIS uses an x86 bootstrapper for its x64 installer payload.
    Assert-Pe (Get-Item -LiteralPath $installerCopy) @(0x014c, 0x8664)
    $embeddedAssets = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($portableCopy))
    $clientAssets = Get-ChildItem 'apps/client/dist/assets' -File
    foreach ($asset in $clientAssets) {
        if (-not $embeddedAssets.Contains($asset.Name)) { throw "Windows executable is missing $($asset.Name)." }
    }

    $apk = Join-Path $androidFiles "HDSI-Interlude-$version-arm64-v8a.apk"
    Copy-Item -LiteralPath $AndroidApk -Destination $apk
    $signature = Invoke-Tool $signer @('verify', '--verbose', $apk)
    $signature | Write-Host
    foreach ($scheme in @('v2', 'v3')) {
        if (-not ($signature -match "Verified using $scheme scheme .*: true")) { throw "APK is missing $scheme signing." }
    }
    $alignment = Invoke-Tool $zipalign @('-c', '-P', '16', '-v', '4', $apk)
    $alignment | Select-Object -Last 1 | Write-Host
    # aapt on Windows requires an ASCII argument for the APK path.
    $badgingInput = Join-Path $stage 'android-badging.apk'
    Copy-Item -LiteralPath $apk -Destination $badgingInput
    $badging = Invoke-Tool $aapt @('dump', 'badging', $badgingInput)
    if (-not ($badging -match "^package: name='com.hdsi.interlude.client' .*versionName='$([Regex]::Escape($version))'") -or
        -not ($badging -match "^native-code: 'arm64-v8a'$")) {
        throw 'Unexpected Android application ID, version or ABI.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $apkArchive = [IO.Compression.ZipFile]::OpenRead($apk)
    try {
        $library = $apkArchive.GetEntry('lib/arm64-v8a/libhdsi_client_lib.so')
        if (-not $library) { throw 'The APK is missing its arm64-v8a client library.' }
        $libraryPath = Join-Path $stage 'libhdsi_client_lib.so'
        [IO.Compression.ZipFileExtensions]::ExtractToFile($library, $libraryPath)
        $embeddedAssets = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($libraryPath))
        foreach ($asset in $clientAssets) {
            if (-not $embeddedAssets.Contains($asset.Name)) { throw "Android APK is missing $($asset.Name). Rebuild and sign the APK." }
        }
    } finally {
        $apkArchive.Dispose()
    }

    $readme = Join-Path $templates 'README-部署与使用指南.md'
    Copy-Item -LiteralPath $readme -Destination $assembly
    $artifacts = Get-ChildItem -LiteralPath $assembly -Recurse -File | Sort-Object FullName
    $checksums = foreach ($file in $artifacts) {
        $relative = $file.FullName.Substring($assembly.Length + 1).Replace('\', '/')
        $hash = Get-Sha256 $file.FullName
        "$hash  $($file.Length)  $relative"
    }
    $manifest = Join-Path $assembly 'SHA256SUMS.txt'
    [IO.File]::WriteAllLines($manifest, [string[]]$checksums, $utf8)

    foreach ($file in ($artifacts + (Get-Item -LiteralPath $manifest))) {
        $relative = $file.FullName.Substring($assembly.Length + 1)
        $destination = Join-Path $OutputDirectory $relative
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $destination -Force
        if ((Get-Sha256 $destination) -ne (Get-Sha256 $file.FullName)) {
            throw "Published artifact verification failed: $destination"
        }
    }
    Write-Host "Release directory: $OutputDirectory"
    $checksums | Write-Host
    $manifestHash = Get-Sha256 $manifest
    Write-Host "$manifestHash  $((Get-Item -LiteralPath $manifest).Length)  SHA256SUMS.txt"
} finally {
    Pop-Location
    try {
        $resolvedStage = Resolve-Path -LiteralPath $stage -ErrorAction SilentlyContinue
        if ($resolvedStage -and $resolvedStage.ProviderPath.StartsWith(($stageRoot + '\'), [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $resolvedStage.ProviderPath -Recurse -Force
        }
    } finally {
        $lock.Dispose()
    }
}

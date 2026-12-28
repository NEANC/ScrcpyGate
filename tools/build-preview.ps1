#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$build = Join-Path $project 'build'
$stage = Join-Path $build ('go-preview-' + [Guid]::NewGuid().ToString('N'))
$archive = Join-Path $build 'ScrcpyGate-Go-Windows-amd64.zip'

# Build with a fixed target and fail before packaging on a compiler error.
function Build-PreviewBinary([string]$Module, [string]$Package, [string]$Target, [string]$Arch, [string]$Name) {
    $env:GOOS = $Target
    $env:GOARCH = $Arch
    go -C $Module build -trimpath -mod=readonly -ldflags '-s -w' -o (Join-Path $stage $Name) $Package
    if ($LASTEXITCODE) { throw "Build failed for $Name" }
}

# Include the licenses for modules actually linked into the distributed programs.
function Copy-PreviewLicenses([string]$Module, [string]$Package) {
    $cache = go env GOMODCACHE
    $dirs = go -C $Module list -mod=readonly -deps -f '{{with .Module}}{{if not .Main}}{{.Dir}}{{end}}{{end}}' $Package
    if ($LASTEXITCODE) { throw "Unable to list $Module dependencies" }
    foreach ($dir in ($dirs | Where-Object { $_ } | Sort-Object -Unique)) {
        $label = $dir.Substring($cache.Length + 1).Replace('\','_')
        $licenses = Get-ChildItem -LiteralPath $dir -File -Filter 'LICENSE*'
        if (-not $licenses) { throw "License missing for $label" }
        foreach ($file in $licenses) {
            Copy-Item -Force -LiteralPath $file.FullName -Destination (Join-Path $stage ("licenses\" + $label + '-' + $file.Name))
        }
    }
}

$previous = @($env:GOOS, $env:GOARCH, $env:CGO_ENABLED)
Push-Location $project
try {
    $env:CGO_ENABLED = '0'
    [void][IO.Directory]::CreateDirectory((Join-Path $stage 'licenses'))
    [void][IO.Directory]::CreateDirectory((Join-Path $stage 'bin'))
    npm.cmd --prefix frontend ci --no-fund --no-audit
    if ($LASTEXITCODE) { throw 'Cannot install frontend dependencies' }
    npm.cmd --prefix frontend run build
    if ($LASTEXITCODE) { throw 'Cannot build frontend assets' }
    Copy-Item -LiteralPath 'server\internal\web\dist\licenses.txt' -Destination (Join-Path $stage 'licenses\frontend.txt')
    Build-PreviewBinary server ./cmd/scrcpygate windows amd64 'scrcpygate.exe'
    Copy-PreviewLicenses server ./cmd/scrcpygate
    Build-PreviewBinary rtc . windows amd64 'bin\sg-bridge.exe'
    Copy-PreviewLicenses rtc .
    Build-PreviewBinary rtc . linux arm64 'bin\sg-android'
    Build-PreviewBinary rtc . linux amd64 'bin\sg-android-amd64'
    Copy-PreviewLicenses rtc .
    Copy-Item -LiteralPath (Join-Path (go env GOROOT) 'LICENSE') -Destination (Join-Path $stage 'licenses\Go')
    $files = git -c core.quotepath=false ls-files -- workers/onepush/ app/codec/codec-probe.jar LICENSE THIRD_PARTY.md VERSION scrcpy-server scrcpy-server-auto-5.1
    if ($LASTEXITCODE) { throw 'Cannot read the tracked file list' }
    foreach ($file in $files) {
        $path = Join-Path $stage $file
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
        Copy-Item -LiteralPath $file -Destination $path
    }
    Copy-Item -LiteralPath 'tools\start-preview.bat','server\PREVIEW.md' -Destination $stage
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = $stage + '.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip)
    Move-Item -LiteralPath $zip -Destination $archive -Force
    Get-FileHash -LiteralPath $archive -Algorithm SHA256
} finally {
    Pop-Location
    $env:GOOS, $env:GOARCH, $env:CGO_ENABLED = $previous
    $canonical = [IO.Path]::GetFullPath($stage)
    if ((Split-Path -Parent $canonical) -eq [IO.Path]::GetFullPath($build) -and
        (Split-Path -Leaf $canonical) -match '^go-preview-[0-9a-f]{32}$' -and (Test-Path -LiteralPath $canonical)) {
        Remove-Item -LiteralPath $canonical -Recurse -Force
    }
}

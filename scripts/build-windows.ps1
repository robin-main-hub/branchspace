#!/usr/bin/env pwsh
# Official BranchSpace Windows release build.
#
# Builds the frontend, then the Tauri desktop host with the `custom-protocol`
# feature so `dist/` is embedded, then the relay binary. The resulting
# executables are copied to a per-user install directory and hashed.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$RepoRoot = Split-Path -Parent $PSScriptRoot
$OutputDir = "$env:LOCALAPPDATA\Programs\BranchSpace"
$TargetDir = Join-Path $RepoRoot "target\release"

function Invoke-Step {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][scriptblock]$Action
    )
    Write-Host "==> $Name"
    & $Action
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed with exit code $LASTEXITCODE"
    }
}

Push-Location $RepoRoot
try {
    Invoke-Step "Install frontend dependencies" { npm ci --prefer-offline }
    Invoke-Step "Build frontend" { npm run build }
    Invoke-Step "Build desktop host (custom-protocol)" {
        cargo build --release -p branchspace-desktop --features custom-protocol
    }
    Invoke-Step "Build relay" {
        cargo build --release -p branchspace-relay
    }
}
finally {
    Pop-Location
}

$Artifacts = @(
    @{ Name = "BranchSpace.exe"; Source = Join-Path $TargetDir "branchspace-desktop.exe" },
    @{ Name = "branchspace-relay.exe"; Source = Join-Path $TargetDir "branchspace-relay.exe" }
)

foreach ($Artifact in $Artifacts) {
    if (-not (Test-Path -LiteralPath $Artifact.Source)) {
        throw "Expected build artifact not found: $($Artifact.Source)"
    }
}

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$Hashes = foreach ($Artifact in $Artifacts) {
    $Destination = Join-Path $OutputDir $Artifact.Name
    Copy-Item -LiteralPath $Artifact.Source -Destination $Destination -Force
    $Hash = Get-FileHash -LiteralPath $Destination -Algorithm SHA256
    [PSCustomObject]@{
        File   = $Artifact.Name
        Path   = $Destination
        SHA256 = $Hash.Hash
    }
}

Write-Host ""
Write-Host "Build complete. Output directory: $OutputDir"
$Hashes | Format-Table -AutoSize
$Hashes | ForEach-Object { "{0}  {1}" -f $_.SHA256, $_.File }

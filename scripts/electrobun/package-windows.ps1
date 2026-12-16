#requires -Version 5.1
<#
.SYNOPSIS
  Packages the Electrobun Windows release ZIP into a single-file installer
  (artifacts\win-x64-TapoAdmin-Setup.exe).

.DESCRIPTION
  Electrobun produces artifacts\win-x64-TapoAdmin-Setup.zip, which contains
  "Tapo Admin-Setup.exe" next to a hidden ".installer" payload folder. Users
  would have to extract the ZIP and keep both pieces together, which is easy
  to get wrong. This script embeds the extracted package into an NSIS
  bootstrapper that hands off to Electrobun's own installer, so installing,
  shortcuts, uninstall registration, and auto-updates continue to work as
  before.

  Requires makensis.exe from NSIS 3.x (on GitHub's windows-latest runners:
  `choco install nsis -y`).
#>
[CmdletBinding()]
param(
  [string]$ArtifactsDir,
  [string]$OutputPath
)

$ErrorActionPreference = 'Stop'

$rootDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $ArtifactsDir) {
  $ArtifactsDir = Join-Path $rootDir 'artifacts'
}
$ArtifactsDir = (Resolve-Path -LiteralPath $ArtifactsDir).Path
if (-not $OutputPath) {
  $OutputPath = Join-Path $ArtifactsDir 'win-x64-TapoAdmin-Setup.exe'
}
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)

$setupZip = Join-Path $ArtifactsDir 'win-x64-TapoAdmin-Setup.zip'
$updateArchive = Join-Path $ArtifactsDir 'stable-win-x64-TapoAdmin.tar.zst'
$nsiScript = Join-Path $PSScriptRoot 'windows-installer.nsi'
$iconFile = Join-Path $rootDir 'assets\icon.ico'

foreach ($required in @($setupZip, $updateArchive, $nsiScript, $iconFile)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Missing required file: $required"
  }
}

function Find-Makensis {
  $command = Get-Command makensis.exe -ErrorAction SilentlyContinue
  if ($command) {
    return $command.Source
  }
  $candidates = @()
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe') }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'NSIS\makensis.exe') }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }
  throw 'makensis.exe was not found. Install NSIS 3.x (for example: choco install nsis -y) and re-run.'
}

$packageJson = Get-Content -Raw -LiteralPath (Join-Path $rootDir 'package.json') | ConvertFrom-Json
$versionText = [string]$packageJson.version
if ($versionText -notmatch '^(\d+)\.(\d+)\.(\d+)') {
  throw "Unsupported package version in package.json: $versionText"
}
$versionQuad = "$($Matches[1]).$($Matches[2]).$($Matches[3]).0"

$stageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("tapo-admin-win-package-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stageRoot -Force | Out-Null
try {
  Write-Host "[package-windows] Extracting $setupZip"
  Expand-Archive -LiteralPath $setupZip -DestinationPath $stageRoot -Force

  # Clear hidden/system attributes so NSIS File /r definitely picks up every file.
  Get-ChildItem -LiteralPath $stageRoot -Recurse -Force | ForEach-Object {
    $_.Attributes = [System.IO.FileAttributes]::Normal
  }

  $setupExe = Join-Path $stageRoot 'Tapo Admin-Setup.exe'
  $metadataFile = Join-Path $stageRoot '.installer\Tapo Admin-Setup.metadata.json'
  $payloadFile = Join-Path $stageRoot '.installer\Tapo Admin-Setup.tar.zst'
  foreach ($part in @($setupExe, $metadataFile, $payloadFile)) {
    if (-not (Test-Path -LiteralPath $part -PathType Leaf)) {
      throw "Electrobun Windows package is incomplete; missing: $part"
    }
  }

  # The installer payload must be byte-for-byte the update archive that shipped
  # with this build (same sanity check as scripts/electrobun/package-macos.sh).
  $payloadHash = (Get-FileHash -LiteralPath $payloadFile -Algorithm SHA256).Hash
  $updateHash = (Get-FileHash -LiteralPath $updateArchive -Algorithm SHA256).Hash
  if ($payloadHash -ne $updateHash) {
    throw "Payload hash mismatch: installer payload is $payloadHash but $updateArchive is $updateHash"
  }
  Write-Host "[package-windows] Verified payload matches $updateArchive ($payloadHash)"

  $metadata = Get-Content -Raw -LiteralPath $metadataFile | ConvertFrom-Json
  if ($metadata.identifier -ne 'com.tapoadmin.app' -or $metadata.channel -ne 'stable') {
    throw "Unexpected installer metadata: identifier=$($metadata.identifier) channel=$($metadata.channel)"
  }

  $makensis = Find-Makensis
  $outputDir = Split-Path -Parent $OutputPath
  if (-not (Test-Path -LiteralPath $outputDir)) {
    New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
  }
  if (Test-Path -LiteralPath $OutputPath) {
    Remove-Item -LiteralPath $OutputPath -Force
  }

  Write-Host "[package-windows] Building $OutputPath"
  & $makensis -NOCD "-DSTAGE_DIR=$stageRoot" "-DOUT_FILE=$OutputPath" "-DAPP_ICON=$iconFile" "-DAPP_VERSION=$versionQuad" "-DAPP_VERSION_TEXT=$versionText" $nsiScript
  if ($LASTEXITCODE -ne 0) {
    throw "makensis failed with exit code $LASTEXITCODE"
  }
  if (-not (Test-Path -LiteralPath $OutputPath -PathType Leaf)) {
    throw "makensis did not produce $OutputPath"
  }

  $outputSize = (Get-Item -LiteralPath $OutputPath).Length
  $payloadSize = (Get-Item -LiteralPath $payloadFile).Length
  if ($outputSize -lt $payloadSize) {
    throw "Installer is unexpectedly small ($outputSize bytes, payload alone is $payloadSize bytes)"
  }
  Write-Host ("[package-windows] Wrote {0} ({1:N1} MB)" -f $OutputPath, ($outputSize / 1MB))
}
finally {
  Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
}

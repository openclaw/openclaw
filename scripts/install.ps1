# OpenClaw Installer for Windows
# Usage: powershell -c "irm https://openclaw.ai/install.ps1 | iex"
#        powershell -c "& ([scriptblock]::Create((irm https://openclaw.ai/install.ps1))) -Tag beta -NoOnboard -DryRun"

[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Tag = "latest",
    [ValidateSet("npm", "git")]
    [string]$InstallMethod = "npm",
    [string]$GitDir,
    [switch]$NoOnboard,
    [switch]$NoGitUpdate,
    [switch]$DryRun,
    [switch]$NodeOnly,
    [string]$NodePrefix,
    [ValidatePattern("^(?:\d+\.\d+\.\d+)?$")]
    [string]$NodeVersion,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

# BEGIN GENERATED UPDATE NETWORK BUDGET
# Source: src/infra/update-network-budget.ts; regenerate: node scripts/generate-update-network-budget.mjs
$script:UpdateNetworkTimeoutSeconds = 300
# END GENERATED UPDATE NETWORK BUDGET

if ($Help) {
    @"
Usage:
  powershell -File install.ps1 [options]
  & ([scriptblock]::Create((irm https://openclaw.ai/install.ps1))) [options]

Options:
  -InstallMethod npm|git  Install method (default: npm)
  -Tag <tag|version>      OpenClaw version or dist-tag (default: latest)
  -GitDir <path>          Git checkout directory
  -NoOnboard              Skip onboarding
  -NoGitUpdate            Skip git pull
  -DryRun                 Print actions only
  -NodeOnly               Install only a private Node.js runtime; do not change PATH
  -NodePrefix <path>      Absolute private directory for -NodeOnly (required)
  -NodeVersion <version>  Exact private Node.js version for -NodeOnly
  -Help                   Show this help

Support: https://community.openclaw.ai/
FAQ: https://docs.openclaw.ai/start/faq
"@ | Write-Output
    return
}

$script:InstallExitCode = 0
$script:NodeSecurityWarningPrinted = $false

function Fail-Install {
    param([int]$Code = 1)

    $script:InstallExitCode = $Code
}

function Test-BooleanSuccessResult {
    param([object[]]$Results)

    return ($Results.Count -gt 0 -and $Results[-1] -eq $true)
}

function Remove-MatchingQuotes {
    param([string]$Value)

    if ([string]::IsNullOrEmpty($Value) -or $Value.Length -lt 2) {
        return $Value
    }

    $first = $Value[0]
    $last = $Value[$Value.Length - 1]
    if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
        return $Value.Substring(1, $Value.Length - 2)
    }
    return $Value
}

function Resolve-NodeOptionsWithMinOldSpace {
    param(
        [string]$NodeOptions,
        [int]$MinOldSpaceMb = 8192
    )

    $parts = @($NodeOptions -split '\s+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $resolved = New-Object System.Collections.Generic.List[string]
    $foundOldSpace = $false
    for ($index = 0; $index -lt $parts.Count; $index++) {
        $part = $parts[$index]
        $normalizedPart = Remove-MatchingQuotes -Value $part
        if ($normalizedPart -match '^--max[-_]old[-_]space[-_]size=(?<value>.+)$') {
            $parsed = 0
            $parsedValue = Remove-MatchingQuotes -Value $Matches["value"]
            if (-not [int]::TryParse($parsedValue, [ref]$parsed)) {
                $parsed = $MinOldSpaceMb
            }
            $foundOldSpace = $true
            $value = [Math]::Max($parsed, $MinOldSpaceMb)
            $resolved.Add("--max-old-space-size=$value")
            continue
        }
        if ($normalizedPart -match '^--max[-_]old[-_]space[-_]size$') {
            $foundOldSpace = $true
            $next = if ($index + 1 -lt $parts.Count) { $parts[$index + 1] } else { $null }
            $parsed = 0
            $parsedNext = Remove-MatchingQuotes -Value $next
            if (-not [int]::TryParse($parsedNext, [ref]$parsed)) {
                $parsed = $MinOldSpaceMb
            }
            $value = [Math]::Max($parsed, $MinOldSpaceMb)
            $resolved.Add("--max-old-space-size=$value")
            if ($next) {
                $index += 1
            }
            continue
        }
        $resolved.Add($part)
    }
    if (-not $foundOldSpace) {
        $resolved.Add("--max-old-space-size=$MinOldSpaceMb")
    }
    return ($resolved -join " ")
}

function Complete-Install {
    if ($script:InstallExitCode -eq 0) {
        return
    }

    Write-Host "Support: https://community.openclaw.ai/"
    if ($PSCommandPath) {
        exit $script:InstallExitCode
    }

    throw "OpenClaw installation failed with exit code $($script:InstallExitCode)."
}

function Resolve-InstallerTempDirectory {
    param([scriptblock]$LongPathResolver)

    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($candidate in @($env:TEMP, $env:TMP, [System.IO.Path]::GetTempPath())) {
        if (-not [string]::IsNullOrWhiteSpace($candidate)) {
            $candidates.Add($candidate)
        }
    }

    $localAppData = [Environment]::GetFolderPath("LocalApplicationData")
    if (-not [string]::IsNullOrWhiteSpace($localAppData)) {
        $candidates.Add((Join-Path $localAppData "Temp"))
    }

    $userHome = [Environment]::GetFolderPath("UserProfile")
    if (-not [string]::IsNullOrWhiteSpace($userHome)) {
        $candidates.Add((Join-Path $userHome "AppData\Local\Temp"))
    }

    foreach ($candidate in $candidates) {
        $pathToResolve = $candidate
        $candidateHasShortAlias = $candidate -match '(?i)~\d'
        $requiresCanonicalization = (
            $candidateHasShortAlias -or
            $candidate.StartsWith('\\?\', [System.StringComparison]::OrdinalIgnoreCase)
        )
        if ($pathToResolve.StartsWith('\\?\UNC\', [System.StringComparison]::OrdinalIgnoreCase)) {
            $pathToResolve = "\\" + $pathToResolve.Substring(8)
        } elseif ($pathToResolve.StartsWith('\\?\', [System.StringComparison]::OrdinalIgnoreCase)) {
            $pathToResolve = $pathToResolve.Substring(4)
        }
        try {
            if ($LongPathResolver) {
                $resolvedCandidate = & $LongPathResolver $pathToResolve
            } else {
                # Windows PowerShell 5.1: FSO Folder.Path echoes 8.3 aliases; Get-Item.FullName expands them.
                $resolvedCandidate = (Get-Item -LiteralPath $pathToResolve -ErrorAction Stop).FullName
            }
        } catch {
            if ($requiresCanonicalization) {
                continue
            }
            $resolvedCandidate = $pathToResolve
        }
        if ([string]::IsNullOrWhiteSpace($resolvedCandidate)) {
            continue
        }
        if ($candidateHasShortAlias -and $resolvedCandidate -match '(?i)~\d') {
            continue
        }
        if ($resolvedCandidate.StartsWith('\\?\UNC\', [System.StringComparison]::OrdinalIgnoreCase)) {
            $resolvedCandidate = "\\" + $resolvedCandidate.Substring(8)
        } elseif ($resolvedCandidate.StartsWith('\\?\', [System.StringComparison]::OrdinalIgnoreCase)) {
            $resolvedCandidate = $resolvedCandidate.Substring(4)
        }
        if (
            Test-Path -LiteralPath $resolvedCandidate -PathType Container
        ) {
            return $resolvedCandidate
        }
        # Try the next existing root; archive and extraction children do not exist yet.
    }

    throw "Could not find a usable Windows temporary directory."
}

function Initialize-InstallerTempDirectory {
    param([scriptblock]$LongPathResolver)

    $tempDirectory = Resolve-InstallerTempDirectory -LongPathResolver $LongPathResolver
    $script:InstallerTempDirectory = $tempDirectory
    $env:TEMP = $tempDirectory
    $env:TMP = $tempDirectory
}

# Check if running in PowerShell
if ($PSVersionTable.PSVersion.Major -lt 5) {
    Write-Host "Error: PowerShell 5+ required" -ForegroundColor Red
    Fail-Install
    Complete-Install
    return
}

if (-not $PSBoundParameters.ContainsKey("InstallMethod")) {
    if (-not [string]::IsNullOrWhiteSpace($env:OPENCLAW_INSTALL_METHOD)) {
        $InstallMethod = $env:OPENCLAW_INSTALL_METHOD
    }
}
if (-not $PSBoundParameters.ContainsKey("GitDir")) {
    if (-not [string]::IsNullOrWhiteSpace($env:OPENCLAW_GIT_DIR)) {
        $GitDir = $env:OPENCLAW_GIT_DIR
    }
}
if (-not $PSBoundParameters.ContainsKey("NoOnboard")) {
    if ($env:OPENCLAW_NO_ONBOARD -eq "1") {
        $NoOnboard = $true
    }
}
if (-not $PSBoundParameters.ContainsKey("NoGitUpdate")) {
    if ($env:OPENCLAW_GIT_UPDATE -eq "0") {
        $NoGitUpdate = $true
    }
}
if (-not $PSBoundParameters.ContainsKey("DryRun")) {
    if ($env:OPENCLAW_DRY_RUN -eq "1") {
        $DryRun = $true
    }
}

if ([string]::IsNullOrWhiteSpace($GitDir)) {
    $userHome = [Environment]::GetFolderPath("UserProfile")
    $GitDir = (Join-Path $userHome "openclaw")
}

Initialize-InstallerTempDirectory

Write-Host ""
Write-Host "  OpenClaw Installer" -ForegroundColor Cyan
Write-Host ""
Write-Host "[OK] Windows detected" -ForegroundColor Green

# Check for Node.js
function Test-NodeVersionSupported {
    param([string]$Version)

    if ([string]::IsNullOrWhiteSpace($Version)) {
        return $false
    }
    # This standalone installer runs before OpenClaw exists on disk. Mirror the
    # release grammar in node-version.mjs; parity cases guard this boundary.
    $versionMatch = [regex]::Match(
        $Version,
        '^\s*v?(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<prerelease>(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\s*$'
    )
    if (-not $versionMatch.Success) {
        return $false
    }
    $major = 0L
    $minor = 0L
    $patch = 0L
    $maxSafeInteger = 9007199254740991L
    if (
        -not [long]::TryParse($versionMatch.Groups["major"].Value, [ref]$major) -or
        -not [long]::TryParse($versionMatch.Groups["minor"].Value, [ref]$minor) -or
        -not [long]::TryParse($versionMatch.Groups["patch"].Value, [ref]$patch) -or
        $major -gt $maxSafeInteger -or
        $minor -gt $maxSafeInteger -or
        $patch -gt $maxSafeInteger
    ) {
        return $false
    }
    if ($versionMatch.Groups["prerelease"].Success -and $major -le 26) {
        return $false
    }
    if ($major -eq 24) {
        return ($minor -ge 16)
    }
    if ($major -eq 26) {
        return ($minor -ge 1)
    }
    return ($major -gt 26)
}

function Test-NodeSqliteSupported {
    param([string]$Version)

    if ([string]::IsNullOrWhiteSpace($Version)) {
        return $false
    }
    $versionMatch = [regex]::Match($Version, '^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$')
    if (-not $versionMatch.Success) {
        return $false
    }
    $major = [int]$versionMatch.Groups["major"].Value
    $minor = [int]$versionMatch.Groups["minor"].Value
    $patch = [int]$versionMatch.Groups["patch"].Value
    return (
        $major -gt 3 -or
        (
            $major -eq 3 -and
            (
                $minor -gt 51 -or
                ($minor -eq 51 -and $patch -ge 3) -or
                ($minor -eq 50 -and $patch -ge 7) -or
                ($minor -eq 44 -and $patch -ge 6)
            )
        )
    )
}

function Test-NodePackageEngine {
    param([string]$Version, [string]$Engine = $script:NodePackageEngine)

    # Unknown package metadata must not trigger a download for a recommendation alone.
    if ([string]::IsNullOrWhiteSpace($Engine)) { $Engine = ">=24.16.0 <25 || >=26.1.0" }
    $versionMatch = [regex]::Match($Version, '^v?(\d+\.\d+\.\d+)')
    if (-not $versionMatch.Success) { return $false }
    $current = [version]$versionMatch.Groups[1].Value
    $satisfied = $false
    foreach ($clause in ($Engine -split '\|\|')) {
        # Same >=floor [<ceiling] subset as the package preinstall guard.
        $match = [regex]::Match($clause, '^\s*>=\s*v?(\d+\.\d+\.\d+)(?:\s+<\s*v?(\d+(?:\.\d+\.\d+)?))?\s*$')
        if (-not $match.Success) { return $null }
        $lower = [version]$match.Groups[1].Value
        $upper = $match.Groups[2].Value
        if ($upper -and -not $upper.Contains('.')) { $upper += '.0.0' }
        if ($current -ge $lower -and (-not $upper -or $current -lt [version]$upper)) { $satisfied = $true }
    }
    return $satisfied
}

function Resolve-NodePackageEngine {
    param([string]$RepoDir)
    $script:NodePackageEngine = ">=24.16.0 <25 || >=26.1.0"
    try {
        if ($InstallMethod -eq 'git') {
            $package = Get-Content -LiteralPath (Join-Path $RepoDir 'package.json') -Raw | ConvertFrom-Json
            $output = @($package.engines.node)
            $global:LASTEXITCODE = 0
        } else {
            $target = Resolve-NpmOpenClawInstallSpec -PackageName 'openclaw' -RequestedTag $Tag
            $output = @(Invoke-NpmCommand -Arguments @('view', $target, 'engines.node', '--fetch-timeout=5000', '--fetch-retries=0') 2>$null)
        }
        if ($LASTEXITCODE -eq 0 -and $output.Count -eq 1) {
            $engine = $output[0].ToString().Trim()
            $verdict = Test-NodePackageEngine -Version '0.0.0' -Engine $engine
            if ($engine -and $null -ne $verdict) {
                $script:NodePackageEngine = $engine
                return
            }
        }
    } catch { }
    Write-Host "[!] Could not resolve target Node requirement; using $script:NodePackageEngine" -ForegroundColor Yellow
}

function Ensure-Node {
    if (-not (Check-Node)) {
        if (-not (Install-Node)) {
            return $false
        }

        # npm may only become available during provisioning; admit the actual target.
        if ($InstallMethod -eq 'npm') { Resolve-NodePackageEngine }

        # Verify installation
        if (-not (Check-Node)) {
            Write-Host ""
            Write-Host "Error: Node.js installation may require a terminal restart" -ForegroundColor Red
            Write-Host "Please close this terminal, open a new one, and run this installer again." -ForegroundColor Yellow
            return $false
        }
    }
    return $true
}

function Check-Node {
    param([string]$NodePath)

    try {
        if ([string]::IsNullOrWhiteSpace($NodePath)) {
            $nodeCommand = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
            $NodePath = $nodeCommand.Source
        }
        $nodeVersion = (& $nodePath -v 2>$null)
        $sqliteProbe = @'
const result = { available: false, version: null, text: false, blob: false, json: false };
let db;
try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(":memory:");
    result.available = true;
    result.version = db.prepare("SELECT sqlite_version() AS version").get()?.version ?? null;
    const text = "a\u0000b\u0000";
    const bytes = Buffer.from(text, "utf8");
    const json = JSON.stringify({ value: text });
    db.exec("CREATE TABLE probe (text_value TEXT, blob_value BLOB, json_value TEXT)");
    db.prepare("INSERT INTO probe VALUES (?, ?, ?)").run(text, bytes, json);
    const row = db.prepare("SELECT text_value, blob_value, json_value FROM probe").get();
    result.text = typeof row?.text_value === "string" && row.text_value.length === text.length && Buffer.from(row.text_value, "utf8").equals(bytes);
    result.blob = row?.blob_value instanceof Uint8Array && Buffer.from(row.blob_value).equals(bytes);
    result.json = row?.json_value === json && JSON.parse(row.json_value).value === text;
} catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
} finally {
    db?.close();
}
process.stdout.write(JSON.stringify(result));
'@
        $sqliteOutput = ($sqliteProbe | & $nodePath - 2>$null)
        $sqlite = $null
        if ($LASTEXITCODE -ne 0) {
            $sqliteOutput = $null
        }
        if ($sqliteOutput) {
            $sqlite = $sqliteOutput | ConvertFrom-Json
        }
        $sqliteVersion = $sqlite.version
        if ($nodeVersion) {
            if (
                (Test-NodeVersionSupported -Version $nodeVersion) -and
                (Test-NodePackageEngine -Version $nodeVersion) -and
                (Test-NodeSqliteSupported -Version $sqliteVersion) -and
                $sqlite.text -and $sqlite.blob -and $sqlite.json -and -not $sqlite.error
            ) {
                Write-Host "[OK] Node.js $nodeVersion found" -ForegroundColor Green
                $release = [version]([regex]::Match($nodeVersion, '\d+\.\d+\.\d+').Value)
                if (-not $script:NodeSecurityWarningPrinted -and (
                    ($release.Major -eq 24 -and $release -lt [version]'24.22.1') -or
                    ($release.Major -eq 26 -and $release -lt [version]'26.12.1')
                )) {
                    [Console]::Error.WriteLine("SECURITY WARNING: Node.js $nodeVersion may trust TLS certificates signed with keys compromised in the October 2026 eMudhra incident. Upgrade to Node 24.22.1+ on the 24.x line or Node 26.12.1+. Continuing with this compatible runtime.")
                    $script:NodeSecurityWarningPrinted = $true
                }
                return $true
            } elseif (-not (Test-NodePackageEngine -Version $nodeVersion)) {
                Write-Host "[!] Node.js $nodeVersion does not satisfy the target package; upgrading Node.js" -ForegroundColor Yellow
                return $false
            } elseif ($sqlite.available -and -not $sqlite.text -and -not $sqlite.error) {
                Write-Host "[!] Node $nodeVersion`: node:sqlite truncates TEXT at embedded NUL (nodejs/node#61954); use 24.16+/26.1+ or a build with the fix" -ForegroundColor Yellow
                return $false
            } elseif ($sqlite.error -or -not $sqlite.blob -or -not $sqlite.json) {
                Write-Host "[!] Node $nodeVersion`: node:sqlite NUL round-trip capability check failed; use 24.16+/26.1+ or a build with the fix" -ForegroundColor Yellow
                return $false
            } elseif (Test-NodeVersionSupported -Version $nodeVersion) {
                $sqliteVersionLabel = if ([string]::IsNullOrWhiteSpace($sqliteVersion)) {
                    "unavailable"
                } else {
                    $sqliteVersion
                }
                Write-Host "[!] Node.js $nodeVersion uses SQLite $sqliteVersionLabel; SQLite 3.51.3+, 3.50.7+ within 3.50.x, or 3.44.6+ within 3.44.x is required" -ForegroundColor Yellow
                return $false
            } else {
                Write-Host "[!] Node.js $nodeVersion found, but Node 24.16.0+ or Node 26.1.0+ is required" -ForegroundColor Yellow
                return $false
            }
        }
    } catch {
        Write-Host "[!] Node.js not found" -ForegroundColor Yellow
        return $false
    }
    return $false
}

function Get-WindowsPortableArchitecture {
    # Native ARM64 Windows may run Windows PowerShell under x64 emulation, so
    # process env vars can report AMD64 even when the host CPU is ARM64.
    try {
        $processor = Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | Select-Object -First 1
        if ($processor -and $processor.Architecture -eq 12) {
            return "arm64"
        }
    } catch {}

    try {
        $computerSystem = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop | Select-Object -First 1
        if ($computerSystem -and $computerSystem.SystemType -match "ARM64") {
            return "arm64"
        }
    } catch {}

    foreach ($architecture in @($env:PROCESSOR_ARCHITEW6432, $env:PROCESSOR_ARCHITECTURE)) {
        if ($architecture -match "ARM64") {
            return "arm64"
        }
    }
    return "x64"
}

function Get-OpenClawDepsRoot {
    $localAppData = $env:LOCALAPPDATA
    if ([string]::IsNullOrWhiteSpace($localAppData)) {
        $localAppData = [Environment]::GetFolderPath("LocalApplicationData")
    }
    if ([string]::IsNullOrWhiteSpace($localAppData)) {
        $localAppData = Join-Path ([Environment]::GetFolderPath("UserProfile")) "AppData\Local"
    }
    return (Join-Path $localAppData "OpenClaw\deps")
}

function Get-PortableNodeRoot {
    return (Join-Path (Get-OpenClawDepsRoot) "portable-node")
}

function Get-PortableNodeCommandPath {
    $root = Get-PortableNodeRoot
    $candidate = Join-Path $root "node.exe"
    if (Test-Path $candidate) {
        return $candidate
    }
    return $null
}

function Use-PortableNodeIfPresent {
    $nodeExe = Get-PortableNodeCommandPath
    if (-not $nodeExe) {
        return $false
    }

    Add-ToProcessPath (Split-Path -Parent $nodeExe)
    return (Check-Node)
}

function Ensure-PortableNodeOnUserPath {
    $nodeExe = Get-PortableNodeCommandPath
    if (-not $nodeExe) {
        return
    }

    $nodeDir = Split-Path -Parent $nodeExe
    if (Add-ToUserPath $nodeDir) {
        Write-Host "[!] Added $nodeDir to user PATH (restart terminal if node or openclaw is not found)" -ForegroundColor Yellow
    }
}

function Get-WebRequestTimeoutParameters {
    param(
        [Parameter(Mandatory = $true)]
        [string]$CommandName
    )

    $command = Get-Command $CommandName -ErrorAction Stop
    if ($command.Parameters.ContainsKey("OperationTimeoutSeconds")) {
        $timeouts = @{ OperationTimeoutSeconds = $script:UpdateNetworkTimeoutSeconds }
        if ($command.Parameters.ContainsKey("ConnectionTimeoutSeconds")) {
            $timeouts.ConnectionTimeoutSeconds = $script:UpdateNetworkTimeoutSeconds
        }
        return $timeouts
    }

    return @{ TimeoutSec = $script:UpdateNetworkTimeoutSeconds }
}

function Save-InstallerDownload {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Uri,
        [Parameter(Mandatory = $true)]
        [string]$OutFile
    )

    $command = Get-Command Invoke-WebRequest -ErrorAction Stop
    if ($command.Parameters.ContainsKey("OperationTimeoutSeconds")) {
        $timeouts = Get-WebRequestTimeoutParameters -CommandName "Invoke-WebRequest"
        Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile @timeouts
        return
    }

    # Older PowerShell has only a total deadline. Synchronous stream reads renew
    # ReadWriteTimeout, preserving slow downloads with the system TLS/proxy defaults.
    $request = [System.Net.WebRequest]::CreateHttp($Uri)
    $request.Timeout = $script:UpdateNetworkTimeoutSeconds * 1000
    $request.ReadWriteTimeout = $request.Timeout
    $response = $null
    $responseStream = $null
    $outputStream = $null
    try {
        $response = $request.GetResponse()
        $responseStream = $response.GetResponseStream()
        $outputStream = [System.IO.File]::Create($OutFile)
        $responseStream.CopyTo($outputStream)
    } finally {
        if ($outputStream) { $outputStream.Dispose() }
        if ($responseStream) { $responseStream.Dispose() }
        if ($response) { $response.Dispose() }
        $request.Abort()
    }
}

function Resolve-PortableNodeDownload {
    param([string]$Version)
    $architecture = Get-WindowsPortableArchitecture
    $requestTimeouts = Get-WebRequestTimeoutParameters -CommandName "Invoke-RestMethod"
    $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" @requestTimeouts
    $release = $index |
        Where-Object { if ($Version) { $_.version -eq "v$Version" } else { $_.version -match '^v26\.' } } |
        Select-Object -First 1

    if (-not $release -or -not $release.version) {
        throw "Could not resolve Node.js release metadata for $(if ($Version) { $Version } else { 'latest 26' })."
    }

    $fileKey = "win-$architecture-zip"
    if ($release.files -and -not ($release.files -contains $fileKey)) {
        throw "Node.js $($release.version) does not publish $fileKey."
    }

    $name = "node-$($release.version)-win-$architecture.zip"
    return @{
        Version = $release.version
        Name = $name
        Url = "https://nodejs.org/dist/$($release.version)/$name"
    }
}

function Expand-PortableNodeArchive {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ZipPath,
        [Parameter(Mandatory = $true)]
        [string]$DestinationPath
    )

    $tarCommand = Get-Command tar -ErrorAction SilentlyContinue
    if ($tarCommand -and $tarCommand.Source) {
        New-Item -ItemType Directory -Force -Path $DestinationPath | Out-Null
        Invoke-CommandFromWindowsSafeDirectory -CommandPath $tarCommand.Source -Arguments @("-xf", $ZipPath, "-C", $DestinationPath, "--strip-components", "1")
        if ($LASTEXITCODE -eq 0) {
            return
        }

        $tarExitCode = $LASTEXITCODE
        if (Test-Path $DestinationPath) {
            Remove-Item -Recurse -Force $DestinationPath
        }
        Write-Host "[!] tar extraction failed with exit code $tarExitCode; trying .NET zip extraction." -ForegroundColor Yellow
    }

    $fallbackExtract = Join-Path (Split-Path -Parent $DestinationPath) ("portable-node-extract-" + [guid]::NewGuid().ToString("N"))
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $fallbackExtract)

        $nodeDir = Get-ChildItem -Path $fallbackExtract -Directory |
            Where-Object { Test-Path (Join-Path $_.FullName "node.exe") } |
            Select-Object -First 1
        if (-not $nodeDir) {
            throw "Node.js archive did not contain node.exe."
        }
        Copy-Item -LiteralPath $nodeDir.FullName -Destination $DestinationPath -Recurse -Force
    } finally {
        if (Test-Path $fallbackExtract) {
            Remove-Item -Recurse -Force $fallbackExtract
        }
    }
}

function Install-PortableNode {
    if (Use-PortableNodeIfPresent) {
        Ensure-PortableNodeOnUserPath
        $nodeVersion = (& node -v 2>$null)
        if ($nodeVersion) {
            Write-Host "[OK] User-local Node.js already available: $nodeVersion" -ForegroundColor Green
        }
        return
    }

    Write-Host "  Bootstrapping user-local portable Node.js..." -ForegroundColor Gray

    $download = Resolve-PortableNodeDownload
    $portableRoot = Get-PortableNodeRoot
    $portableParent = Split-Path -Parent $portableRoot
    $tmpZip = Join-Path $script:InstallerTempDirectory $download.Name

    New-Item -ItemType Directory -Force -Path $portableParent | Out-Null
    if (Test-Path $portableRoot) {
        Remove-Item -Recurse -Force $portableRoot
    }

    try {
        Write-Host "  Downloading Node.js $($download.Version)..." -ForegroundColor Gray
        Save-InstallerDownload -Uri $download.Url -OutFile $tmpZip
        Expand-PortableNodeArchive -ZipPath $tmpZip -DestinationPath $portableRoot
    } finally {
        if (Test-Path $tmpZip) {
            Remove-Item -Force $tmpZip
        }
    }

    if (-not (Use-PortableNodeIfPresent)) {
        throw "Portable Node.js bootstrap completed, but node is still unavailable."
    }
    Ensure-PortableNodeOnUserPath

    $nodeVersion = (& node -v 2>$null)
    Write-Host "[OK] User-local Node.js ready: $nodeVersion" -ForegroundColor Green
}

function Invoke-NodePackageManagerInstall {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Name,
        [Parameter(Mandatory = $true)]
        [scriptblock]$InstallCommand,
        [switch]$DiscoverProgramFilesNode
    )

    Write-Host "  Using $Name..." -ForegroundColor Gray
    try {
        & $InstallCommand
    } catch {
        Write-Host "[!] $Name could not install Node.js: $($_.Exception.Message)" -ForegroundColor Yellow
    }

    Refresh-ProcessPath
    if ($DiscoverProgramFilesNode) {
        Add-InstalledNodeToProcessPath | Out-Null
    }
    if (Check-Node) {
        Write-Host "[OK] Node.js installed via $Name" -ForegroundColor Green
        return $true
    }

    Write-Host "[!] $Name did not make a supported Node.js runtime available" -ForegroundColor Yellow
    return $false
}

function Install-PrivateNode {
    param([Parameter(Mandatory = $true)][string]$Prefix, [string]$Version)

    $download = Resolve-PortableNodeDownload -Version $Version
    $temporaryRoot = Join-Path $script:InstallerTempDirectory ("openclaw-private-node-" + [guid]::NewGuid().ToString("N"))
    $archive = Join-Path $temporaryRoot $download.Name
    $checksums = Join-Path $temporaryRoot "SHASUMS256.txt"
    $parent = Split-Path -Parent $Prefix
    $extracted = Join-Path $parent (".openclaw-node-" + [guid]::NewGuid().ToString("N"))
    $backup = $null
    try {
        New-Item -ItemType Directory -Path $temporaryRoot | Out-Null
        Save-InstallerDownload -Uri $download.Url -OutFile $archive
        Save-InstallerDownload -Uri "https://nodejs.org/dist/$($download.Version)/SHASUMS256.txt" -OutFile $checksums
        $checksumPattern = '^(?<hash>[0-9a-fA-F]{64})\s+\*?' + [regex]::Escape($download.Name) + '$'
        $expected = @(Get-Content -LiteralPath $checksums | ForEach-Object {
            if ($_ -match $checksumPattern) { $Matches["hash"] }
        })
        if ($expected.Count -ne 1 -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected[0]) {
            throw "Node.js archive checksum verification failed."
        }

        New-Item -ItemType Directory -Force -Path $parent | Out-Null
        Expand-PortableNodeArchive -ZipPath $archive -DestinationPath $extracted
        $nodeExe = Join-Path $extracted "node.exe"
        if (-not (Check-Node -NodePath $nodeExe)) {
            throw "Downloaded Node.js does not satisfy OpenClaw runtime requirements."
        }

        # Keep the matching npm/npx alongside node.exe, without touching global packages or PATH.
        # Stage on the destination volume and preserve the previous private runtime until publication.
        if (Test-Path -LiteralPath $Prefix) {
            $backup = Join-Path $parent (".openclaw-node-backup-" + [guid]::NewGuid().ToString("N"))
            [System.IO.Directory]::Move($Prefix, $backup)
        }
        try {
            [System.IO.Directory]::Move($extracted, $Prefix)
        } catch {
            if ($backup) {
                [System.IO.Directory]::Move($backup, $Prefix)
                $backup = $null
            }
            throw
        }
        if ($backup) {
            Remove-Item -LiteralPath $backup -Recurse -Force
            $backup = $null
        }
        Write-Host "[OK] Private Node.js ready: $(Join-Path $Prefix 'node.exe')" -ForegroundColor Green
    } finally {
        if (Test-Path -LiteralPath $extracted) {
            Remove-Item -LiteralPath $extracted -Recurse -Force
        }
        if (Test-Path -LiteralPath $temporaryRoot) {
            Remove-Item -LiteralPath $temporaryRoot -Recurse -Force
        }
    }
}

# Install Node.js
function Install-Node {
    Write-Host "[*] Installing Node.js..." -ForegroundColor Yellow

    # Try winget first (Windows 11 / Windows 10 with App Installer)
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        # Share the exit code across the callback scope; Check-Node can overwrite LASTEXITCODE.
        $wingetAttempt = @{ ExitCode = $null }
        $installed = Invoke-NodePackageManagerInstall -Name "winget" -DiscoverProgramFilesNode -InstallCommand {
            winget install OpenJS.NodeJS.LTS --source winget --accept-package-agreements --accept-source-agreements | Out-Host
            $wingetAttempt.ExitCode = $LASTEXITCODE
            if ($LASTEXITCODE -ne 0) {
                throw "winget exited with code $LASTEXITCODE"
            }
        }
        if ($installed) {
            return $true
        }
        if ($wingetAttempt.ExitCode -eq -1978335189) { # 0x8A15002B
            Write-Host "  Repairing the existing winget Node.js registration..." -ForegroundColor Gray
            winget repair --id OpenJS.NodeJS.LTS --exact --source winget --accept-package-agreements --accept-source-agreements | Out-Host
            $wingetRepairExitCode = $LASTEXITCODE
            Refresh-ProcessPath
            Add-InstalledNodeToProcessPath | Out-Null
            $nodeReady = Check-Node
            if ($wingetRepairExitCode -eq 0 -and $nodeReady) {
                Write-Host "[OK] Node.js repaired via winget" -ForegroundColor Green
                return $true
            }
            # Repair failed; an independently validated fallback may still install Node.js.
            Write-Host "[!] winget could not repair a supported Node.js runtime" -ForegroundColor Yellow
        }
    }

    # Try Chocolatey
    if (Get-Command choco -ErrorAction SilentlyContinue) {
        $installed = Invoke-NodePackageManagerInstall -Name "Chocolatey" -InstallCommand {
            choco upgrade nodejs-lts -y --install-if-not-installed | Out-Host
            if ($LASTEXITCODE -ne 0) {
                throw "Chocolatey exited with code $LASTEXITCODE"
            }
        }
        if ($installed) {
            return $true
        }
    }

    # Try Scoop
    if (Get-Command scoop -ErrorAction SilentlyContinue) {
        $installed = Invoke-NodePackageManagerInstall -Name "Scoop" -InstallCommand {
            scoop update | Out-Host
            if ($LASTEXITCODE -ne 0) { throw "Scoop update exited with code $LASTEXITCODE" }
            scoop install nodejs-lts | Out-Host
            if ($LASTEXITCODE -ne 0) { throw "Scoop install exited with code $LASTEXITCODE" }
            scoop update nodejs-lts | Out-Host
            if ($LASTEXITCODE -ne 0) { throw "Scoop Node.js update exited with code $LASTEXITCODE" }
        }
        if ($installed) {
            return $true
        }
    }

    try {
        Install-PortableNode
        if (Check-Node) {
            return $true
        }
    } catch {
        Write-Host "[!] Portable Node.js bootstrap failed: $($_.Exception.Message)" -ForegroundColor Yellow
    }

    # Manual download fallback
    Write-Host ""
    Write-Host "Error: Could not install Node.js automatically." -ForegroundColor Red
    Write-Host ""
    Write-Host "Please install Node.js 26 manually:" -ForegroundColor Yellow
    Write-Host "  https://nodejs.org/en/download/" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "Or install winget (App Installer) from the Microsoft Store." -ForegroundColor Gray
    return $false
}

# Check for existing OpenClaw installation
function Check-ExistingOpenClaw {
    if ((Get-OpenClawCommandPath) -or
        ($InstallMethod -eq "git" -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE ".local/bin/openclaw.cmd")))) {
        Write-Host "[*] Existing OpenClaw installation detected" -ForegroundColor Yellow
        return $true
    }
    return $false
}

function Check-Git {
    try {
        $null = Get-Command git -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Add-ToProcessPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$PathEntry
    )

    if ([string]::IsNullOrWhiteSpace($PathEntry)) {
        return
    }

    $currentEntries = @($env:Path -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($currentEntries | Where-Object { $_ -ieq $PathEntry }) {
        return
    }

    $env:Path = "$PathEntry;$env:Path"
}

function Add-InstalledNodeToProcessPath {
    foreach ($programFilesRoot in @($env:ProgramW6432, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if ([string]::IsNullOrWhiteSpace($programFilesRoot)) {
            continue
        }
        $nodeDir = Join-Path $programFilesRoot "nodejs"
        if (Test-Path (Join-Path $nodeDir "node.exe")) {
            Add-ToProcessPath $nodeDir
            return $true
        }
    }
    return $false
}

function Get-SavedWindowsPath {
    return @(
        [Environment]::GetEnvironmentVariable("Path", "Machine"),
        [Environment]::GetEnvironmentVariable("Path", "User")
    ) -join ";"
}

function Refresh-ProcessPath {
    $entries = New-Object System.Collections.Generic.List[string]
    foreach ($entry in ("$(Get-SavedWindowsPath);$env:Path" -split ";")) {
        if (
            -not [string]::IsNullOrWhiteSpace($entry) -and
            -not ($entries | Where-Object { $_ -ieq $entry })
        ) {
            $entries.Add($entry)
        }
    }
    $env:Path = $entries -join ";"
}

function Add-ToUserPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$PathEntry
    )

    if ([string]::IsNullOrWhiteSpace($PathEntry)) {
        return $false
    }

    Add-ToProcessPath $PathEntry

    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $userEntries = @($userPath -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($userEntries | Where-Object { $_ -ieq $PathEntry }) {
        return $false
    }

    $newUserPath = if ([string]::IsNullOrWhiteSpace($userPath)) {
        $PathEntry
    } else {
        "$userPath;$PathEntry"
    }
    [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    return $true
}

function Get-PortableGitRoot {
    return (Join-Path (Get-OpenClawDepsRoot) "portable-git")
}

function Get-PortableGitCommandPath {
    $root = Get-PortableGitRoot
    foreach ($candidate in @(
        (Join-Path $root "mingw64\bin\git.exe"),
        (Join-Path $root "cmd\git.exe"),
        (Join-Path $root "bin\git.exe"),
        (Join-Path $root "git.exe")
    )) {
        if (Test-Path $candidate) {
            return $candidate
        }
    }
    return $null
}

function Use-PortableGitIfPresent {
    $gitExe = Get-PortableGitCommandPath
    if (-not $gitExe) {
        return $false
    }

    foreach ($pathEntry in (Get-PortableGitPathEntries)) {
        Add-ToProcessPath $pathEntry
    }
    if (Check-Git) {
        return $true
    }
    return $false
}

function Get-PortableGitPathEntries {
    $gitExe = Get-PortableGitCommandPath
    if (-not $gitExe) {
        return @()
    }

    $portableRoot = Get-PortableGitRoot
    $pathEntries = @(
        (Join-Path $portableRoot "mingw64\bin"),
        (Join-Path $portableRoot "usr\bin"),
        (Split-Path -Parent $gitExe)
    )
    return ($pathEntries | Where-Object { Test-Path $_ } | Select-Object -Unique)
}

function Ensure-PortableGitOnUserPath {
    $added = @()
    foreach ($pathEntry in (Get-PortableGitPathEntries)) {
        if (Add-ToUserPath $pathEntry) {
            $added += $pathEntry
        }
    }

    if ($added.Count -gt 0) {
        Write-Host "[!] Added user-local Git to user PATH (restart terminal if git or git-backed updates are not found)" -ForegroundColor Yellow
    }
}

function Resolve-PortableGitDownload {
    $releaseApi = "https://api.github.com/repos/git-for-windows/git/releases/latest"
    $headers = @{
        "User-Agent" = "openclaw-installer"
        "Accept" = "application/vnd.github+json"
    }
    $requestTimeouts = Get-WebRequestTimeoutParameters -CommandName "Invoke-RestMethod"
    $release = Invoke-RestMethod -Uri $releaseApi -Headers $headers @requestTimeouts
    if (-not $release -or -not $release.assets) {
        throw "Could not resolve latest git-for-windows release metadata."
    }

    $architecture = Get-WindowsPortableArchitecture
    $assetPattern = if ($architecture -eq "arm64") { '^MinGit-.*-arm64\.zip$' } else { '^MinGit-.*-64-bit\.zip$' }
    $asset = $release.assets |
        Where-Object { $_.name -match $assetPattern -and $_.name -notmatch 'busybox' } |
        Select-Object -First 1
    if (-not $asset -and $architecture -eq "arm64") {
        $asset = $release.assets |
            Where-Object { $_.name -match '^MinGit-.*-64-bit\.zip$' -and $_.name -notmatch 'busybox' } |
            Select-Object -First 1
    }

    if (-not $asset) {
        throw "Could not find a MinGit zip asset in the latest git-for-windows release."
    }

    return @{
        Tag = $release.tag_name
        Name = $asset.name
        Url = $asset.browser_download_url
    }
}

function Install-PortableGit {
    if (Use-PortableGitIfPresent) {
        Ensure-PortableGitOnUserPath
        $portableVersion = (& git --version 2>$null)
        if ($portableVersion) {
            Write-Host "[OK] User-local Git already available: $portableVersion" -ForegroundColor Green
        }
        return
    }

    Write-Host "[*] Git not found; bootstrapping user-local portable Git..." -ForegroundColor Yellow

    $download = Resolve-PortableGitDownload
    $portableRoot = Get-PortableGitRoot
    $portableParent = Split-Path -Parent $portableRoot
    $tempName = "openclaw-portable-git-" + [guid]::NewGuid().ToString("N")
    $tmpZip = Join-Path $script:InstallerTempDirectory ($tempName + ".zip")
    $tmpExtract = Join-Path $script:InstallerTempDirectory $tempName

    New-Item -ItemType Directory -Force -Path $portableParent | Out-Null
    if (Test-Path $portableRoot) {
        Remove-Item -Recurse -Force $portableRoot
    }
    if (Test-Path $tmpExtract) {
        Remove-Item -Recurse -Force $tmpExtract
    }
    New-Item -ItemType Directory -Force -Path $tmpExtract | Out-Null

    try {
        Write-Host "  Downloading $($download.Tag)..." -ForegroundColor Gray
        Save-InstallerDownload -Uri $download.Url -OutFile $tmpZip
        Expand-Archive -Path $tmpZip -DestinationPath $tmpExtract -Force
        New-Item -ItemType Directory -Force -Path $portableRoot | Out-Null
        Move-Item -Path (Join-Path $tmpExtract "*") -Destination $portableRoot -Force
    } finally {
        if (Test-Path $tmpZip) {
            Remove-Item -Force $tmpZip
        }
        if (Test-Path $tmpExtract) {
            Remove-Item -Recurse -Force $tmpExtract
        }
    }

    if (-not (Use-PortableGitIfPresent)) {
        throw "Portable Git bootstrap completed, but git is still unavailable."
    }
    Ensure-PortableGitOnUserPath

    $portableVersion = (& git --version 2>$null)
    Write-Host "[OK] User-local Git ready: $portableVersion" -ForegroundColor Green
}

function Ensure-Git {
    if (Check-Git) { return $true }
    if (Use-PortableGitIfPresent) {
        Ensure-PortableGitOnUserPath
        return $true
    }
    try {
        Install-PortableGit
        if (Check-Git) {
            return $true
        }
    } catch {
        Write-Host "[!] Portable Git bootstrap failed: $($_.Exception.Message)" -ForegroundColor Yellow
    }

    Write-Host ""
    Write-Host "Error: Git is required to install OpenClaw." -ForegroundColor Red
    Write-Host "Auto-bootstrap of user-local Git did not succeed." -ForegroundColor Yellow
    Write-Host "Install Git for Windows manually, then re-run this installer:" -ForegroundColor Yellow
    Write-Host "  https://git-scm.com/download/win" -ForegroundColor Cyan
    return $false
}

function Test-GitFilterSupport {
    try {
        $help = (& git clone -h 2>&1 | Out-String)
        return $help -match '(?m)\s--(?:\[no-\])?filter(?:[ =]|$)'
    } catch {
        return $false
    }
}

function Get-OpenClawCommandPath {
    return (Resolve-CommandPath -Candidates @("openclaw.cmd", "openclaw"))
}

function Invoke-OpenClawCommand {
    [CmdletBinding(PositionalBinding = $false)]
    param(
        [Parameter(ValueFromRemainingArguments = $true)]
        [string[]]$Arguments,
        [string]$CommandPath = (Get-OpenClawCommandPath)
    )

    if (-not $commandPath) {
        throw "openclaw command not found on PATH."
    }

    & $commandPath @Arguments
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) {
        throw "openclaw $($Arguments -join ' ') failed with exit code $exitCode."
    }
}

function Get-TrustedWindowsCmdExe {
    if ([string]::IsNullOrWhiteSpace($env:SystemRoot)) {
        return $null
    }

    $candidate = Join-Path (Join-Path $env:SystemRoot "System32") "cmd.exe"
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return $candidate
    }
    return $null
}

function Write-OpenClawSetupRecovery {
    param(
        [Parameter(Mandatory = $true)]
        [string]$CommandPath,
        [string[]]$Arguments
    )

    $shownArgs = (@($Arguments) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join " "
    $quotedPath = "'" + ($CommandPath.Replace("'", "''")) + "'"
    $shown = if ([string]::IsNullOrWhiteSpace($shownArgs)) { "& $quotedPath" } else { "& $quotedPath $shownArgs" }
    Write-Host "Setup did not start. Run:" -ForegroundColor Yellow
    Write-Host "  $shown" -ForegroundColor Cyan
}

function Invoke-InteractiveOpenClawCommand {
    param(
        [Parameter(ValueFromRemainingArguments = $true)]
        [string[]]$Arguments
    )

    $commandPath = Get-OpenClawCommandPath
    if (-not $commandPath) {
        throw "openclaw command not found on PATH."
    }

    $isBatch = [System.IO.Path]::GetExtension($commandPath) -match '^\.(cmd|bat)$'
    $previousShimPath = $env:OPENCLAW_INSTALLER_SETUP_SHIM
    try {
        $launchPath = $commandPath
        $launchArguments = $Arguments
        if ($isBatch) {
            $launchPath = Get-TrustedWindowsCmdExe
            if (-not $launchPath) {
                throw "openclaw $($Arguments -join ' ') could not start because cmd.exe was not found."
            }
            # Expand the path once inside quotes, preserving literal %, &, and !.
            # The only caller supplies the fixed onboard command.
            $env:OPENCLAW_INSTALLER_SETUP_SHIM = $commandPath
            $launchArguments = '/d /v:off /s /c ""%OPENCLAW_INSTALLER_SETUP_SHIM%" ' + ($Arguments -join ' ') + '"'
        }
        $process = Start-Process -FilePath $launchPath -ArgumentList $launchArguments -NoNewWindow -Wait -PassThru
    } catch {
        Write-OpenClawSetupRecovery -CommandPath $commandPath -Arguments $Arguments
        throw
    } finally {
        if ($isBatch) {
            $env:OPENCLAW_INSTALLER_SETUP_SHIM = $previousShimPath
        }
    }
    if ($process.ExitCode -ne 0) {
        throw "openclaw $($Arguments -join ' ') failed with exit code $($process.ExitCode)."
    }
}

function Resolve-CommandPath {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$Candidates
    )

    foreach ($candidate in $Candidates) {
        $command = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($command -and $command.Source) {
            return $command.Source
        }
    }

    return $null
}

function Get-NpmCommandPath {
    $path = Resolve-CommandPath -Candidates @("npm.cmd", "npm.exe", "npm")
    if (-not $path) {
        throw "npm not found on PATH."
    }
    return $path
}

function Get-CorepackCommandPath {
    return (Resolve-CommandPath -Candidates @("corepack.cmd", "corepack.exe", "corepack"))
}

function Get-WindowsCommandSafeDirectory {
    $userHome = [Environment]::GetFolderPath("UserProfile")
    if (-not [string]::IsNullOrWhiteSpace($userHome) -and (Test-Path $userHome)) {
        return $userHome
    }
    if (Test-Path -LiteralPath $script:InstallerTempDirectory -PathType Container) {
        return $script:InstallerTempDirectory
    }
    return $null
}

function Invoke-CommandFromWindowsSafeDirectory {
    param(
        [Parameter(Mandatory = $true)]
        [string]$CommandPath,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory
    )

    $safeDir = if ([string]::IsNullOrWhiteSpace($WorkingDirectory)) { Get-WindowsCommandSafeDirectory } else { $WorkingDirectory }
    $pushedLocation = $false
    $previousErrorActionPreference = $ErrorActionPreference
    try {
        if (-not [string]::IsNullOrWhiteSpace($safeDir)) {
            Push-Location -LiteralPath $safeDir
            $pushedLocation = $true
        }
        # Windows PowerShell 5.1 treats native stderr warnings as PowerShell errors.
        $ErrorActionPreference = "Continue"
        & $CommandPath @Arguments
    } finally {
        $ErrorActionPreference = $previousErrorActionPreference
        if ($pushedLocation) {
            Pop-Location
        }
    }
}

function Invoke-NpmCommand {
    param(
        [string[]]$Arguments = @(),
        [string]$CommandPath,
        [string]$WorkingDirectory
    )
    if ([string]::IsNullOrWhiteSpace($CommandPath)) {
        $CommandPath = Get-NpmCommandPath
    }
    Invoke-CommandFromWindowsSafeDirectory -CommandPath $CommandPath -Arguments $Arguments -WorkingDirectory $WorkingDirectory
}

function Get-NpmGlobalBinCandidates {
    param(
        [string]$NpmPrefix
    )

    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($NpmPrefix)) {
        $candidates += $NpmPrefix
        $candidates += (Join-Path $NpmPrefix "bin")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $candidates += (Join-Path $env:APPDATA "npm")
    }

    return $candidates | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
}

function Ensure-OpenClawOnPath {
    if (Get-OpenClawCommandPath) {
        return $true
    }

    $npmPrefix = $null
    try {
        $npmPrefix = (Invoke-NpmCommand -Arguments @("config", "get", "prefix") 2>$null).Trim()
    } catch {
        $npmPrefix = $null
    }

    $npmBins = Get-NpmGlobalBinCandidates -NpmPrefix $npmPrefix
    foreach ($npmBin in $npmBins) {
        if (-not (Test-Path (Join-Path $npmBin "openclaw.cmd"))) {
            continue
        }

        if (Add-ToUserPath $npmBin) {
            Write-Host "[!] Added $npmBin to user PATH (restart terminal if command not found)" -ForegroundColor Yellow
        }
        return $true
    }

    Write-Host "[!] openclaw is not on PATH yet." -ForegroundColor Yellow
    Write-Host "Restart PowerShell or add the npm global install folder to PATH." -ForegroundColor Yellow
    if ($npmBins.Count -gt 0) {
        Write-Host "Expected path (one of):" -ForegroundColor Gray
        foreach ($npmBin in $npmBins) {
            Write-Host "  $npmBin" -ForegroundColor Cyan
        }
    } else {
        Write-Host "Hint: run \"npm config get prefix\" to find your npm global path." -ForegroundColor Gray
    }
    return $false
}

function Get-RepoPnpmVersion {
    param([string]$RepoDir)

    if ([string]::IsNullOrWhiteSpace($RepoDir)) {
        return $null
    }

    $packageJsonPath = Join-Path $RepoDir "package.json"
    if (-not (Test-Path $packageJsonPath)) {
        return $null
    }

    try {
        $packageJson = Get-Content -LiteralPath $packageJsonPath -Raw | ConvertFrom-Json
        if ($packageJson.packageManager -match '^pnpm@(?<version>[^+]+)') {
            return $Matches["version"]
        }
        if ($packageJson.devEngines -and $packageJson.devEngines.packageManager) {
            $packageManager = $packageJson.devEngines.packageManager
            if ($packageManager.name -eq "pnpm" -and -not [string]::IsNullOrWhiteSpace($packageManager.version)) {
                return $packageManager.version
            }
        }
    } catch {
        return $null
    }

    return $null
}

function Test-PnpmCommandMatchesVersion {
    param(
        [string]$PnpmVersion,
        [string]$RepoDir,
        [string]$PnpmCommand
    )

    if (-not (Test-Path -LiteralPath $PnpmCommand)) {
        return $false
    }
    if ([string]::IsNullOrWhiteSpace($PnpmVersion)) {
        return $true
    }

    $pushedLocation = $false
    try {
        if (-not [string]::IsNullOrWhiteSpace($RepoDir) -and (Test-Path $RepoDir)) {
            Push-Location -LiteralPath $RepoDir
            $pushedLocation = $true
        }
        $currentVersion = (& $pnpmCommand --version 2>$null)
        return ($LASTEXITCODE -eq 0 -and $currentVersion -and $currentVersion.Trim() -eq $PnpmVersion)
    } catch {
        return $false
    } finally {
        if ($pushedLocation) {
            Pop-Location
        }
    }
}

function Ensure-Pnpm {
    param([string]$RepoDir, [string]$InstallDirectory)

    $pnpmVersion = Get-RepoPnpmVersion -RepoDir $RepoDir
    $pnpmSpec = if ([string]::IsNullOrWhiteSpace($pnpmVersion)) { "pnpm@latest" } else { "pnpm@$pnpmVersion" }
    $corepackCommand = Get-CorepackCommandPath
    if ($corepackCommand) {
        try {
            Invoke-CommandFromWindowsSafeDirectory -CommandPath $corepackCommand -Arguments @("enable", "--install-directory", $InstallDirectory, "pnpm") | Out-Host
            $pnpmCommand = Join-Path $InstallDirectory "pnpm.cmd"
            if ($LASTEXITCODE -eq 0 -and (Test-PnpmCommandMatchesVersion -PnpmVersion $pnpmVersion -RepoDir $RepoDir -PnpmCommand $pnpmCommand)) {
                Write-Host "[OK] pnpm selected via Corepack ($pnpmSpec)" -ForegroundColor Green
                return $pnpmCommand
            }
        } catch {
            # A stale Corepack signature set must still reach npm provisioning.
        }
        Write-Host "[!] Corepack could not provision pnpm; falling back to npm." -ForegroundColor Yellow
    }
    Write-Host "[*] Installing pnpm..." -ForegroundColor Yellow
    $npmCommand = Get-NpmCommandPath
    $npmPrefix = Join-Path $InstallDirectory "npm"
    $lifecycleIdentity = if ($pnpmVersion) { $pnpmSpec } else { "pnpm" }
    $lifecycleArgument = Get-NpmLifecycleAllowArgument -NpmCommand $npmCommand -InstallSpec $pnpmSpec -NpmCwd $RepoDir -ExactIdentity $lifecycleIdentity
    $installArgs = @("install", "-g", "--prefix", $npmPrefix, $pnpmSpec)
    if ($lifecycleArgument) { $installArgs += $lifecycleArgument }
    Invoke-NpmCommand -CommandPath $npmCommand -Arguments $installArgs | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "Could not install $pnpmSpec into the installer prefix."
    }
    # npm's Windows global shim lives directly in the explicit prefix, not PATH.
    $pnpmCommand = Join-Path $npmPrefix "pnpm.cmd"
    if (-not (Test-PnpmCommandMatchesVersion -PnpmVersion $pnpmVersion -RepoDir $RepoDir -PnpmCommand $pnpmCommand)) {
        throw "Could not provision $pnpmSpec for $RepoDir."
    }
    Write-Host "[OK] pnpm installed" -ForegroundColor Green
    return $pnpmCommand
}

# Install OpenClaw
function Resolve-LocalNpmPackagePath {
    param([string]$PackagePath)

    try {
        return (Resolve-Path -LiteralPath $PackagePath -ErrorAction Stop).ProviderPath
    } catch {
        return [System.IO.Path]::GetFullPath($PackagePath)
    }
}

function Resolve-LocalNpmPackageInstallSpec {
    param([string]$InstallSpec)

    if ([string]::IsNullOrWhiteSpace($InstallSpec)) {
        return $InstallSpec
    }
    if ($InstallSpec -match '^file:(?<path>.+)$') {
        $filePath = $Matches["path"]
        if (
            $filePath -match '^/' -or
            $filePath -match '^\\\\' -or
            $filePath -match '^[A-Za-z]:[\\/]'
        ) {
            return $InstallSpec
        }
        return ([System.Uri](Resolve-LocalNpmPackagePath -PackagePath $filePath)).AbsoluteUri
    }
    if (
        $InstallSpec -match '^https?:' -or
        $InstallSpec -match '^(git\+|github:)' -or
        $InstallSpec -match '^[A-Za-z]:[\\/]' -or
        $InstallSpec -match '^\\\\'
    ) {
        return $InstallSpec
    }
    if ($InstallSpec -notmatch '^\.\.?[\\/]' -and $InstallSpec -notmatch '\.tgz$') {
        return $InstallSpec
    }

    try {
        return (Resolve-LocalNpmPackagePath -PackagePath $InstallSpec)
    } catch {
        return $InstallSpec
    }
}

function Resolve-NpmOpenClawInstallSpec {
    param(
        [string]$PackageName,
        [string]$RequestedTag
    )

    if ([string]::IsNullOrWhiteSpace($RequestedTag)) {
        return "$PackageName@latest"
    }

    $trimmedTag = $RequestedTag.Trim()
    if (
        $trimmedTag -match '^(https?|file):' -or
        $trimmedTag -match '^(git\+|github:)' -or
        $trimmedTag -match '^[A-Za-z]:[\\/]' -or
        $trimmedTag -match '^\\\\' -or
        $trimmedTag -match '^\.\.?[\\/]' -or
        $trimmedTag -match '\.tgz($|[?#])'
    ) {
        return (Resolve-LocalNpmPackageInstallSpec -InstallSpec $trimmedTag)
    }

    return "$PackageName@$trimmedTag"
}

function Test-OpenClawSourcePackageInstallSpec {
    param([string]$RequestedTag)

    if ([string]::IsNullOrWhiteSpace($RequestedTag)) {
        return $false
    }

    $normalizedTag = $RequestedTag.Trim().ToLowerInvariant()
    if ($normalizedTag.StartsWith("openclaw@")) {
        $normalizedTag = $normalizedTag.Substring("openclaw@".Length)
    }

    if ($normalizedTag -eq "main") {
        return $true
    }
    if ($normalizedTag -match '^github:openclaw/openclaw($|[#/])') {
        return $true
    }

    if ($normalizedTag.StartsWith("git+")) {
        $normalizedTag = $normalizedTag.Substring("git+".Length)
    }
    return (
        $normalizedTag -match '^https?://github\.com/openclaw/openclaw(\.git)?($|[?#])' -or
        $normalizedTag -match '^ssh://git@github\.com[:/]openclaw/openclaw(\.git)?($|[?#])' -or
        $normalizedTag -match '^git://github\.com/openclaw/openclaw(\.git)?($|[?#])' -or
        $normalizedTag -match '^git@github\.com:openclaw/openclaw(\.git)?($|[?#])'
    )
}

function Resolve-NpmConfigPath {
    param([string]$RawPath)
    if ([string]::IsNullOrWhiteSpace($RawPath) -or $RawPath -eq "null" -or $RawPath -eq "undefined") {
        return $null
    }
    if (($RawPath.StartsWith("~/") -or $RawPath.StartsWith("~\")) -and -not [string]::IsNullOrWhiteSpace($HOME)) {
        return (Join-Path $HOME $RawPath.Substring(2))
    }
    if (($RawPath.StartsWith('${HOME}/') -or $RawPath.StartsWith('${HOME}\')) -and -not [string]::IsNullOrWhiteSpace($HOME)) {
        return (Join-Path $HOME $RawPath.Substring(8))
    }
    return $RawPath
}

function Test-NpmConfigFileKey {
    param(
        [string]$Path,
        [string]$Key
    )
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $false
    }
    $escapedKey = [regex]::Escape($Key)
    return [bool](Select-String -LiteralPath $Path -Pattern "^\s*$escapedKey\s*=" -Quiet)
}

function Test-NpmConfigRawKey {
    param(
        [string]$Key,
        [string]$ProjectDir
    )
    $files = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($ProjectDir)) {
        $files.Add((Join-Path $ProjectDir ".npmrc"))
    }
    $userConfig = if ($env:NPM_CONFIG_USERCONFIG) {
        $env:NPM_CONFIG_USERCONFIG
    } else {
        $env:npm_config_userconfig
    }
    if ($userConfig) {
        $resolvedUserConfig = Resolve-NpmConfigPath $userConfig
        if ($resolvedUserConfig) { $files.Add($resolvedUserConfig) }
    } elseif (-not [string]::IsNullOrWhiteSpace($HOME)) {
        $files.Add((Join-Path $HOME ".npmrc"))
    }

    $globalConfig = if ($env:NPM_CONFIG_GLOBALCONFIG) { $env:NPM_CONFIG_GLOBALCONFIG } else { $env:npm_config_globalconfig }
    if ($globalConfig) {
        $resolvedGlobalConfig = Resolve-NpmConfigPath $globalConfig
        if ($resolvedGlobalConfig) { $files.Add($resolvedGlobalConfig) }
    }

    $detectedGlobalConfig = (Invoke-NpmCommand -Arguments @("config", "get", "globalconfig", "--global") 2>$null)
    if ($LASTEXITCODE -eq 0) {
        $resolvedDetectedGlobalConfig = Resolve-NpmConfigPath $detectedGlobalConfig
        if ($resolvedDetectedGlobalConfig) { $files.Add($resolvedDetectedGlobalConfig) }
    }

    foreach ($file in ($files | Select-Object -Unique)) {
        if (Test-NpmConfigFileKey -Path $file -Key $Key) {
            return $true
        }
    }
    return $false
}

function Test-ShouldPreferOfflinePnpmInstall {
    param([string]$ProjectDir, [string]$PnpmCommand)
    if (
        (Test-Path -LiteralPath "Env:PNPM_CONFIG_PREFER_OFFLINE") -or
        (Test-Path -LiteralPath "Env:pnpm_config_prefer_offline")
    ) {
        return $false
    }
    $pushedLocation = $false
    try {
        Push-Location -LiteralPath $ProjectDir
        $pushedLocation = $true
        $configured = (& $pnpmCommand config get prefer-offline 2>$null)
        $configExitCode = $LASTEXITCODE
    } catch { return $false } finally {
        if ($pushedLocation) { Pop-Location }
    }
    if ($configExitCode -ne 0) {
        return $false
    }
    $value = "$configured".Trim()
    return [string]::IsNullOrWhiteSpace($value) -or $value -eq "undefined" -or $value -eq "null"
}

function Add-NpmCacheCandidate {
    param(
        [System.Collections.Generic.List[string]]$Candidates,
        [object]$Path
    )
    foreach ($rawPath in @($Path)) {
        $trimmed = "$rawPath".Trim()
        if (-not [string]::IsNullOrWhiteSpace($trimmed) -and -not $Candidates.Contains($trimmed)) {
            $Candidates.Add($trimmed)
        }
    }
}

function Get-NpmDebugLogRootCandidates {
    $candidates = New-Object System.Collections.Generic.List[string]
    Add-NpmCacheCandidate -Candidates $candidates -Path $env:NPM_CONFIG_CACHE

    $detectedCache = (Invoke-NpmCommand -Arguments @("config", "get", "cache") 2>$null)
    if ($LASTEXITCODE -eq 0) {
        Add-NpmCacheCandidate -Candidates $candidates -Path $detectedCache
    }

    if ($env:LOCALAPPDATA) {
        Add-NpmCacheCandidate -Candidates $candidates -Path (Join-Path $env:LOCALAPPDATA "npm-cache")
    }
    if ($env:APPDATA) {
        Add-NpmCacheCandidate -Candidates $candidates -Path (Join-Path $env:APPDATA "npm-cache")
    }
    if ($env:USERPROFILE) {
        Add-NpmCacheCandidate -Candidates $candidates -Path (Join-Path $env:USERPROFILE "AppData\Local\npm-cache")
    }

    return $candidates
}

function Get-LatestNpmDebugLogPath {
    param([object[]]$CacheRoots)
    foreach ($cacheDir in @($CacheRoots)) {
        $logDir = Join-Path $cacheDir "_logs"
        if (-not (Test-Path -LiteralPath $logDir -PathType Container)) {
            continue
        }
        $latestLog = Get-ChildItem -LiteralPath $logDir -Filter "*-debug-*.log" -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1
        if ($latestLog) {
            return $latestLog.FullName
        }
    }
    return $null
}

function Write-NpmInstallFailureDetails {
    param(
        [object[]]$Output,
        [object[]]$CacheRoots
    )
    $printedOutput = $false
    foreach ($line in @($Output)) {
        if ($null -eq $line) {
            continue
        }
        $text = "$line"
        if ([string]::IsNullOrWhiteSpace($text)) {
            continue
        }
        Write-Host $text
        $printedOutput = $true
    }

    $latestLog = Get-LatestNpmDebugLogPath -CacheRoots $CacheRoots
    if ($latestLog) {
        Write-Host "Latest npm debug log ($latestLog):" -ForegroundColor Yellow
        Get-Content -LiteralPath $latestLog -Tail 120 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
        return
    }

    if (-not $printedOutput) {
        Write-Host "npm produced no console output and no npm debug log was found." -ForegroundColor Yellow
    }
}

function Get-NpmLifecycleAllowArgument {
    param(
        [string]$NpmCommand,
        [string]$InstallSpec,
        [string]$NpmCwd,
        [string]$ExactIdentity
    )
    $versionOutput = @(Invoke-NpmCommand -CommandPath $NpmCommand -WorkingDirectory $NpmCwd -Arguments @("--version") 2>$null)
    if ($LASTEXITCODE -ne 0 -or $versionOutput.Count -eq 0) {
        throw "Unable to determine npm version; no package changes were made."
    }
    $nodeCommand = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $kernel = @'
const path = require("node:path");
const [versionOutput, spec, cwd, exactIdentity] = process.argv.slice(2);
const version = versionOutput.trim().split(/\r?\n/).at(-1) ?? "";
const parsed = version.match(/^[vV]?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/);
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
if (!parsed) fail("Unable to determine npm version; no package changes were made.");
if (+parsed[1] < 12 && (+parsed[1] !== 11 || +parsed[2] < 16)) process.exit(0);
const normalized = spec.trim();
const unaliased = normalized.toLowerCase().startsWith("openclaw@") ? normalized.slice(9).trim() : normalized;
const explicit = (value) => /\.(?:tgz|tar\.gz)$/i.test(value) || value.includes("://") || value.includes("#") || /^(?:file|github|git\+(?:ssh|https|http|file)|npm):/i.test(value);
let identity = !normalized || explicit(normalized) || explicit(unaliased) || /^\.{1,2}(?:[\\/]|$)/.test(unaliased) || path.isAbsolute(normalized) || path.isAbsolute(unaliased) ? unaliased : "openclaw";
const alias = /^npm:/i.test(identity);
if (alias) identity = /^npm:(@[^/]+\/[^@]+|[^@]+?)(?:@.*)?$/i.exec(identity)?.[1] ?? "";
const filePrefix = /^file:/i.test(identity) ? "file:" : "";
const archivePath = identity.slice(filePrefix.length);
const gitShorthand = !/^~[\\/]/.test(identity) && /^[^./@\s:#][^/\s:@#]*\/[^/\s:@#]+(?:#[\s\S]*)?$/.test(identity);
const localArchive = !alias && !gitShorthand && /\.(?:tgz|tar\.gz|tar)$/i.test(archivePath) && (filePrefix || path.isAbsolute(archivePath) || !/^[a-z][a-z0-9+.-]*:/i.test(archivePath));
let absoluteArchive = "";
if (localArchive) {
  const npmPath = process.platform === "win32" ? archivePath.replaceAll("\\", "/") : archivePath;
  // Escape raw paths before URL normalization so literal %, #, and ? retain their identity.
  let fileUrl = `file:${encodeURI(npmPath).replace(/[?#]/g, encodeURIComponent)}`;
  fileUrl = fileUrl.replace(/^file:\/\/(?=[^/])/, "file:/").replace(/^file:\/{1,3}(?=\.\.?(?:\/|$))/, "file:");
  const specPath = decodeURIComponent(new URL(fileUrl).pathname);
  let resolvedPath = decodeURIComponent(new URL(fileUrl, `${require("node:url").pathToFileURL(path.resolve(cwd || process.cwd())).href}/`).pathname);
  if (process.platform === "win32") resolvedPath = resolvedPath.replace(/^\/+([a-z]:\/)/i, "$1");
  absoluteArchive = /^\/~(?:\/|$)/.test(specPath) ? path.resolve(require("node:os").homedir(), specPath.slice(3)) : path.resolve(cwd || process.cwd(), resolvedPath);
}
// Tarballs match the absolute npm resolved identity; directory links accept relative paths.
// Keep the npm 11 comma-path identity: its advisory/strict decision stays npm-owned.
if (absoluteArchive && (+parsed[1] >= 12 || !absoluteArchive.includes(","))) identity = `${filePrefix}${absoluteArchive}`;
else {
  const relative = cwd && path.isAbsolute(identity) ? path.relative(cwd, identity) || "." : "";
  if (relative) identity = path.isAbsolute(relative) || relative === "." || relative === ".." || relative.startsWith(`..${path.sep}`) ? relative : `.${path.sep}${relative}`;
}
if (exactIdentity) identity = exactIdentity;
if (!identity || identity.includes(",")) fail(`npm cannot allow lifecycle scripts for install target '${spec}'; use a package URL or local path without commas.`);
process.stdout.write(`--allow-scripts=${identity}\n`);
'@
    $kernelOutput = @($kernel | & $nodeCommand - $versionOutput[-1].ToString() $InstallSpec $NpmCwd $ExactIdentity 2>&1)
    if ($LASTEXITCODE -ne 0) {
        throw $kernelOutput[-1].ToString()
    }
    if ($kernelOutput.Count -eq 0) {
        return $null
    }
    return $kernelOutput[-1].ToString()
}

function Test-NpmLifecycleCompleted {
    param(
        [string]$NpmCommand,
        [string]$NpmCwd
    )
    $rootOutput = @(Invoke-NpmCommand -CommandPath $NpmCommand -WorkingDirectory $NpmCwd -Arguments @("root", "-g") 2>$null)
    if ($LASTEXITCODE -ne 0 -or $rootOutput.Count -eq 0) {
        return $false
    }
    $npmRoot = $rootOutput[-1].ToString().Trim()
    if ([string]::IsNullOrWhiteSpace($npmRoot)) {
        return $false
    }
    $entryPath = Join-Path $npmRoot "openclaw\dist\entry.js"
    $pendingPath = Join-Path $npmRoot "openclaw\.openclaw-lifecycle-pending"
    $legacyGuardPath = Join-Path $npmRoot "openclaw\dist\openclaw-install-guard"
    return (Test-Path -LiteralPath $entryPath -PathType Leaf) -and -not (Test-Path -LiteralPath $pendingPath) -and -not (Test-Path -LiteralPath $legacyGuardPath)
}

function Format-OpenClawGitWrapper {
    param([string]$EntryPath)
    return "@echo off`r`nnode `"$EntryPath`" %*`r`n"
}

function Publish-TextFileAtomically {
    param(
        [string]$Path,
        $Contents
    )
    $directory = Split-Path -Parent $Path
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
    $temporaryPath = Join-Path $directory (".openclaw-wrapper-" + [guid]::NewGuid().ToString("N") + ".cmd")
    if ($Contents -is [string]) { $Contents = [Text.Encoding]::UTF8.GetBytes($Contents) }
    [System.IO.File]::WriteAllBytes($temporaryPath, $Contents)
    try {
        if (Test-Path -LiteralPath $Path) {
            # PowerShell passes $null to a .NET string parameter as "", which File.Replace rejects as a backup path.
            [System.IO.File]::Replace($temporaryPath, $Path, [NullString]::Value)
        } else {
            [System.IO.File]::Move($temporaryPath, $Path)
        }
    } finally {
        if (Test-Path -LiteralPath $temporaryPath) {
            Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
        }
    }
}

function Install-OpenClaw {
    if ([string]::IsNullOrWhiteSpace($Tag)) {
        $Tag = "latest"
    }
    if (Test-OpenClawSourcePackageInstallSpec -RequestedTag $Tag) {
        Write-Host "Error: npm installs do not support OpenClaw GitHub source targets like '$Tag'." -ForegroundColor Red
        Write-Host "Use -InstallMethod git -Tag main for the moving main checkout, or use latest, beta, an exact version, or a built .tgz package." -ForegroundColor Yellow
        return $false
    }
    if (-not (Ensure-Git)) {
        return $false
    }

    $installSpec = Resolve-NpmOpenClawInstallSpec -PackageName "openclaw" -RequestedTag $Tag
    $npmCommand = Get-NpmCommandPath
    $npmCwd = Get-WindowsCommandSafeDirectory
    $lifecycleArgument = Get-NpmLifecycleAllowArgument -NpmCommand $npmCommand -InstallSpec $installSpec -NpmCwd $npmCwd
    Write-Host "[*] Installing OpenClaw ($installSpec)..." -ForegroundColor Yellow
    $freshnessArgs = @("--min-release-age=0")
    $minReleaseAge = (Invoke-NpmCommand -CommandPath $npmCommand -WorkingDirectory $npmCwd -Arguments @("config", "get", "min-release-age", "--global") 2>$null)
    $minReleaseAgeStatus = $LASTEXITCODE
    if (Test-NpmConfigRawKey -Key "min-release-age") {
        $freshnessArgs = @("--min-release-age=0")
    } elseif ($minReleaseAgeStatus -ne 0 -or -not $minReleaseAge -or $minReleaseAge.Trim() -eq "null" -or $minReleaseAge.Trim() -eq "undefined") {
        $beforeValue = (Invoke-NpmCommand -CommandPath $npmCommand -WorkingDirectory $npmCwd -Arguments @("config", "get", "before", "--global") 2>$null)
        if ($LASTEXITCODE -eq 0 -and $beforeValue -and $beforeValue.Trim() -ne "null" -and $beforeValue.Trim() -ne "undefined") {
            $freshnessArgs = @("--before=$((Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ"))")
        }
    }
    $prevLogLevel = $env:NPM_CONFIG_LOGLEVEL
    $prevUpdateNotifier = $env:NPM_CONFIG_UPDATE_NOTIFIER
    $prevFund = $env:NPM_CONFIG_FUND
    $prevAudit = $env:NPM_CONFIG_AUDIT
    $prevBefore = $env:NPM_CONFIG_BEFORE
    $prevMinReleaseAge = $env:NPM_CONFIG_MIN_RELEASE_AGE
    $env:NPM_CONFIG_LOGLEVEL = "error"
    $env:NPM_CONFIG_UPDATE_NOTIFIER = "false"
    $env:NPM_CONFIG_FUND = "false"
    $env:NPM_CONFIG_AUDIT = "false"
    Remove-Item Env:NPM_CONFIG_BEFORE -ErrorAction SilentlyContinue
    Remove-Item Env:NPM_CONFIG_MIN_RELEASE_AGE -ErrorAction SilentlyContinue
    try {
        # Resolve cache roots before the install so failure reporting cannot create a newer npm log.
        $npmDebugLogRoots = @(Get-NpmDebugLogRootCandidates)
        $lifecycleArguments = if ($lifecycleArgument) { @($lifecycleArgument) } else { @() }
        $npmInstallArguments = @("install", "-g") + $freshnessArgs + $lifecycleArguments + @("$installSpec")
        $npmOutput = Invoke-NpmCommand -CommandPath $npmCommand -WorkingDirectory $npmCwd -Arguments $npmInstallArguments 2>&1
        $npmInstallStatus = $LASTEXITCODE
        if ($npmInstallStatus -ne 0) {
            Write-Host "[!] npm install failed; retrying once" -ForegroundColor Yellow
            $npmOutput = Invoke-NpmCommand -CommandPath $npmCommand -WorkingDirectory $npmCwd -Arguments $npmInstallArguments 2>&1
            $npmInstallStatus = $LASTEXITCODE
        }
        if ($npmInstallStatus -ne 0) {
            Write-Host "[!] npm install failed" -ForegroundColor Red
            if ($npmOutput -match "spawn git" -or $npmOutput -match "ENOENT.*git") {
                Write-Host "Error: git is missing from PATH." -ForegroundColor Red
                Write-Host "Install Git for Windows, then reopen PowerShell and retry:" -ForegroundColor Yellow
                Write-Host "  https://git-scm.com/download/win" -ForegroundColor Cyan
            } else {
                Write-Host "Re-run with verbose output to see the full error:" -ForegroundColor Yellow
                Write-Host '  powershell -c "irm https://openclaw.ai/install.ps1 | iex"' -ForegroundColor Cyan
            }
            Write-NpmInstallFailureDetails -Output $npmOutput -CacheRoots $npmDebugLogRoots
            return $false
        }
        if (-not (Test-NpmLifecycleCompleted -NpmCommand $npmCommand -NpmCwd $npmCwd)) {
            Write-Host "[!] npm install did not produce a usable OpenClaw package; lifecycle scripts may not have completed." -ForegroundColor Red
            return $false
        }
    } finally {
        $env:NPM_CONFIG_LOGLEVEL = $prevLogLevel
        $env:NPM_CONFIG_UPDATE_NOTIFIER = $prevUpdateNotifier
        $env:NPM_CONFIG_FUND = $prevFund
        $env:NPM_CONFIG_AUDIT = $prevAudit
        $env:NPM_CONFIG_BEFORE = $prevBefore
        $env:NPM_CONFIG_MIN_RELEASE_AGE = $prevMinReleaseAge
    }
    Write-Host "[OK] OpenClaw installed" -ForegroundColor Green
    return $true
}

# Install OpenClaw from GitHub
function Assert-GitCheckoutHasCommit {
    param([string]$RepoDir)

    $gitDir = Join-Path $RepoDir ".git"
    if (-not (Test-Path -LiteralPath $gitDir)) {
        return
    }

    $hasHead = $false
    try {
        git "--git-dir=$gitDir" "--work-tree=$RepoDir" rev-parse --verify --quiet "HEAD^{commit}" 2>$null | Out-Null
        $hasHead = ($LASTEXITCODE -eq 0)
    } catch {}
    if (-not $hasHead) {
        throw "Git checkout has no commit: $RepoDir. Move or remove this incomplete checkout, then retry."
    }
}

function Resolve-PhysicalDirectoryPath {
    param(
        [string]$Path,
        [System.Collections.Generic.HashSet[string]]$ResolvingLinks
    )

    if ($null -eq $ResolvingLinks) {
        $ResolvingLinks = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    }
    $directory = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (-not $directory.PSIsContainer) {
        throw "Could not resolve directory path: $Path"
    }
    # A linked ancestor also needs resolving before Node is available.
    if ($directory.Parent) {
        $parent = Resolve-PhysicalDirectoryPath -Path $directory.Parent.FullName -ResolvingLinks $ResolvingLinks
        $directory = Get-Item -LiteralPath (Join-Path $parent $directory.Name) -Force -ErrorAction Stop
    }
    if ($directory.LinkType -eq 'Junction' -or $directory.LinkType -eq 'SymbolicLink') {
        if (-not $ResolvingLinks.Add($directory.FullName)) {
            throw "Could not resolve directory path: $Path"
        }
        Push-Location -LiteralPath $directory.Parent.FullName
        try {
            return (Resolve-PhysicalDirectoryPath -Path @($directory.Target)[0] -ResolvingLinks $ResolvingLinks)
        } finally {
            Pop-Location
            $null = $ResolvingLinks.Remove($directory.FullName)
        }
    }
    return $directory.FullName
}

function Resolve-GitCheckoutPath {
    param([string]$RepoDir)

    $parentDir = Split-Path -Parent $RepoDir
    if (-not $parentDir) {
        $parentDir = (Get-Location).Path
    }
    # Windows PowerShell 5.1 rejects New-Item on a drive root such as C:\, even with -Force.
    if (-not (Test-Path -LiteralPath $parentDir -PathType Container)) {
        New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
    }
    $parentDir = Resolve-PhysicalDirectoryPath -Path $parentDir
    $repoEntry = Get-Item -LiteralPath $RepoDir -Force -ErrorAction SilentlyContinue
    if ($repoEntry -and $repoEntry.PSIsContainer) {
        return (Resolve-PhysicalDirectoryPath -Path $RepoDir)
    }
    return (Join-Path $parentDir (Split-Path -Leaf $RepoDir))
}

function New-TransactionalGitCheckout {
    param(
        [string]$RepoUrl,
        [string]$RepoDir
    )

    $RepoDir = Resolve-GitCheckoutPath -RepoDir $RepoDir
    $parentDir = Split-Path -Parent $RepoDir
    $preserveRepoDir = (Test-Path -LiteralPath $RepoDir -PathType Container) -and
        @(Get-ChildItem -LiteralPath $RepoDir -Force).Count -eq 0
    $stagingParent = if ($preserveRepoDir) { $RepoDir } else { $parentDir }
    $stagingDir = Join-Path $stagingParent (".openclaw-clone-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $stagingDir | Out-Null
    $retainStaging = $false

    try {
        # Keep ref metadata for later updates while avoiding file blobs when
        # the local Git client supports partial clones. Git warns and falls
        # back to a full clone when the server cannot filter.
        $cloneArgs = @("clone")
        if (Test-GitFilterSupport) {
            $cloneArgs += "--filter=blob:none"
        }
        $cloneArgs += @($RepoUrl, $stagingDir)
        & git @cloneArgs
        if ($LASTEXITCODE -ne 0) {
            throw "git clone failed with exit code $LASTEXITCODE"
        }
        $destinationEntry = Get-Item -LiteralPath $RepoDir -Force -ErrorAction SilentlyContinue
        if (-not $preserveRepoDir -and $destinationEntry) {
            throw "Git install dir appeared while cloning: $RepoDir. The existing path was left unchanged; move it or choose another -GitDir, then retry."
        }
        if (-not $preserveRepoDir) {
            [System.IO.Directory]::Move($stagingDir, $RepoDir)
        } else {
            $destinationEntries = @(Get-ChildItem -LiteralPath $RepoDir -Force)
            if ($destinationEntries.Count -ne 1 -or $destinationEntries[0].Name -ne (Split-Path -Leaf $stagingDir)) {
                throw "Git install dir changed while cloning: $RepoDir. The existing path was left unchanged; move it or choose another -GitDir, then retry."
            }
            $entries = @(Get-ChildItem -LiteralPath $stagingDir -Force | Sort-Object { if ($_.Name -eq ".git") { 1 } else { 0 } })
            $moved = [System.Collections.Generic.List[System.IO.FileSystemInfo]]::new()
            try {
                foreach ($entry in $entries) {
                    Move-Item -LiteralPath $entry.FullName -Destination $RepoDir -ErrorAction Stop
                    $moved.Add($entry)
                }
            } catch {
                $publicationError = $_.Exception
                $rollbackErrors = [System.Collections.Generic.List[System.Exception]]::new()
                for ($i = $moved.Count - 1; $i -ge 0; $i--) {
                    try {
                        Move-Item -LiteralPath (Join-Path $RepoDir $moved[$i].Name) -Destination $stagingDir -ErrorAction Stop
                    } catch {
                        $rollbackErrors.Add($_.Exception)
                    }
                }
                if ($rollbackErrors.Count -gt 0) {
                    $retainStaging = $true
                    throw "Could not publish or fully roll back the cloned checkout at $RepoDir; recovery files remain at $stagingDir. $($publicationError.Message)"
                }
                throw $publicationError
            }
        }
    } finally {
        if (-not $retainStaging -and (Test-Path -LiteralPath $stagingDir)) {
            Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Get-GitCheckoutState {
    param([string]$RepoDir)

    $state = $null
    try {
        $gitDir = git -C $RepoDir rev-parse --absolute-git-dir 2>$null
        if ($LASTEXITCODE -ne 0) { return $null }
        $head = git -C $RepoDir rev-parse --verify HEAD 2>$null
        if ($LASTEXITCODE -ne 0) { return $null }
        $porcelain = (git -C $RepoDir status --porcelain=v1 --untracked-files=all 2>$null | Out-String)
        if ($LASTEXITCODE -ne 0) { return $null }
        $state = [PSCustomObject]@{
            Head = [string]$head
            Status = $porcelain
            Rebasing = (Test-Path -LiteralPath (Join-Path $gitDir "rebase-merge")) -or (Test-Path -LiteralPath (Join-Path $gitDir "rebase-apply"))
        }
    } catch {}
    return $state
}

# A failed pull --rebase can stop mid-rebase with HEAD, index, or files changed.
# Continue on the current revision only after proving the checkout is unchanged.
function Update-GitCheckoutBestEffort {
    param([string]$RepoDir)

    # Windows PowerShell 5.1 and PowerShell 7.0/7.1 turn Git's stderr progress into
    # terminating errors under Stop; judge Git only by its exit code.
    $ErrorActionPreference = "Continue"
    $before = Get-GitCheckoutState -RepoDir $RepoDir
    if (-not $before -or $before.Rebasing) {
        throw "Could not record the Git checkout state before updating: $RepoDir. Inspect the checkout (git status), then retry."
    }
    git -C $RepoDir pull --rebase 2>$null | Out-Host
    if ($LASTEXITCODE -eq 0) {
        return
    }

    $after = Get-GitCheckoutState -RepoDir $RepoDir
    if ($after -and $after.Rebasing) {
        git -C $RepoDir rebase --abort 2>$null | Out-Null
        $after = Get-GitCheckoutState -RepoDir $RepoDir
    }
    if ($after -and -not $after.Rebasing -and $after.Head -eq $before.Head -and $after.Status -eq $before.Status) {
        Write-Host "[!] git pull --rebase failed; the checkout is unchanged, continuing with the current revision" -ForegroundColor Yellow
        return
    }
    throw "git pull --rebase failed and the checkout could not be restored: $RepoDir. Run git -C `"$RepoDir`" rebase --abort, inspect git status, then retry."
}

function Install-OpenClawFromGit {
    param(
        [string]$RepoDir,
        [switch]$SkipUpdate
    )
    if (-not (Ensure-Git)) {
        return $false
    }

    $RepoDir = Resolve-GitCheckoutPath -RepoDir $RepoDir
    $repoUrl = "https://github.com/openclaw/openclaw.git"
    Write-Host "[*] Installing OpenClaw from GitHub ($repoUrl)..." -ForegroundColor Yellow
    Write-Host "[i] Git installs compile OpenClaw locally. For a prebuilt installation on a small host, use -InstallMethod npm."

    Assert-GitCheckoutHasCommit -RepoDir $RepoDir
    if (-not (Test-Path -LiteralPath (Join-Path $RepoDir ".git"))) {
        if ((Test-Path -LiteralPath $RepoDir) -and @(Get-ChildItem -LiteralPath $RepoDir -Force).Count -ne 0) {
            throw "Git install dir exists but is not a git repo: $RepoDir. Choose the checkout root containing .git or a new empty directory, then retry."
        }
        New-TransactionalGitCheckout -RepoUrl $repoUrl -RepoDir $RepoDir
    }

    if (-not $SkipUpdate) {
        # PowerShell 7+ surfaces native-command stderr as terminating errors when
        # $ErrorActionPreference=Stop, so git's normal "From <url>" progress line
        # would abort the script. Pull stays best-effort, but only from a verified checkout.
        $dirty = $null
        try { $dirty = git -C $RepoDir status --porcelain 2>$null } catch {}
        if (-not $dirty) {
            Update-GitCheckoutBestEffort -RepoDir $RepoDir
        } else {
            Write-Host "[!] Repo is dirty; skipping git pull" -ForegroundColor Yellow
        }
    } else {
        Write-Host "[!] Git update disabled; skipping git pull" -ForegroundColor Yellow
    }

    Resolve-NodePackageEngine -RepoDir $RepoDir
    if (-not (Ensure-Node)) { return $false }
    $memoryCheck = Join-Path $RepoDir "scripts/lib/tsdown-memory-admission.mts"
    if (Test-Path -LiteralPath $memoryCheck -PathType Leaf) {
        & node $memoryCheck
        if ($LASTEXITCODE -ne 0) { return $false }
    }

    $prevPnpmChildConcurrency = $env:PNPM_CONFIG_CHILD_CONCURRENCY
    $prevPnpmNetworkConcurrency = $env:PNPM_CONFIG_NETWORK_CONCURRENCY
    $prevPnpmWorkspaceConcurrency = $env:PNPM_CONFIG_WORKSPACE_CONCURRENCY
    $prevPnpmVerifyDepsBeforeRun = $env:PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN
    $prevPnpmSideEffectsCache = $env:PNPM_CONFIG_SIDE_EFFECTS_CACHE
    $prevNodeOptions = $env:NODE_OPTIONS
    $pnpmInstallDirectory = Join-Path $script:InstallerTempDirectory ("openclaw-pnpm-" + [Guid]::NewGuid().ToString("N"))
    $previousPnpmContext = foreach ($name in @("PATH", "COREPACK_ENABLE_DOWNLOAD_PROMPT", "NPM_CONFIG_WORKSPACE_DIR", "npm_config_workspace_dir", "PNPM_CONFIG_LOCKFILE_DIR", "pnpm_config_lockfile_dir")) {
        [PSCustomObject]@{ Name = $name; Value = [Environment]::GetEnvironmentVariable($name, "Process") }
    }
    $env:PNPM_CONFIG_CHILD_CONCURRENCY = "1"
    $env:PNPM_CONFIG_NETWORK_CONCURRENCY = "4"
    $env:PNPM_CONFIG_WORKSPACE_CONCURRENCY = "1"
    $env:PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = "false"
    $env:PNPM_CONFIG_SIDE_EFFECTS_CACHE = "false"
    $pushedRepoLocation = $false
    try {
        Push-Location -LiteralPath $RepoDir
        $pushedRepoLocation = $true
        New-Item -ItemType Directory -Path $pnpmInstallDirectory | Out-Null
        # Both explicit and nested commands belong to this checkout. Restore the
        # caller's environment even when bootstrap, install, or build fails.
        $env:PATH = "$pnpmInstallDirectory;$env:PATH"
        # Corepack must not await terminal input in the hidden version probe.
        $env:COREPACK_ENABLE_DOWNLOAD_PROMPT = "0"
        $env:NPM_CONFIG_WORKSPACE_DIR = $env:npm_config_workspace_dir = $RepoDir
        $env:PNPM_CONFIG_LOCKFILE_DIR = $env:pnpm_config_lockfile_dir = $RepoDir
        $pnpmCommand = Ensure-Pnpm -RepoDir $RepoDir -InstallDirectory $pnpmInstallDirectory
        $env:PATH = "$(Split-Path -Parent $pnpmCommand);$env:PATH"
        $sourceInstallArgs = @("install")
        if (Test-ShouldPreferOfflinePnpmInstall -ProjectDir $RepoDir -PnpmCommand $pnpmCommand) {
            $sourceInstallArgs += "--prefer-offline"
        }
        $sourceInstallArgs += @(
            "--config.node-linker=hoisted",
            "--config.engine-strict=false",
            "--config.enable-pre-post-scripts=true",
            "--config.side-effects-cache=false",
            "--no-frozen-lockfile",
            "--config.child-concurrency=$env:PNPM_CONFIG_CHILD_CONCURRENCY",
            "--config.network-concurrency=$env:PNPM_CONFIG_NETWORK_CONCURRENCY",
            "--config.workspace-concurrency=$env:PNPM_CONFIG_WORKSPACE_CONCURRENCY"
        )
        & $pnpmCommand @sourceInstallArgs
        $installSucceeded = ($LASTEXITCODE -eq 0)
        if (-not $installSucceeded) {
            Write-Host "[!] pnpm install failed for the Git checkout; clearing node_modules and retrying once" -ForegroundColor Yellow
            Remove-Item -Recurse -Force node_modules -ErrorAction SilentlyContinue
            & $pnpmCommand @sourceInstallArgs
            $installSucceeded = ($LASTEXITCODE -eq 0)
        }
        if (-not $installSucceeded) {
            Write-Host "[!] pnpm install failed for the Git checkout" -ForegroundColor Red
            return $false
        }
        & $pnpmCommand ui:build
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[!] UI build failed; continuing (CLI may still work)" -ForegroundColor Yellow
        }
        $env:NODE_OPTIONS = Resolve-NodeOptionsWithMinOldSpace -NodeOptions $prevNodeOptions -MinOldSpaceMb 8192
        & $pnpmCommand build
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[!] pnpm build failed for the Git checkout" -ForegroundColor Red
            return $false
        }
    } finally {
        if ($pushedRepoLocation) {
            Pop-Location
        }
        $env:PNPM_CONFIG_CHILD_CONCURRENCY = $prevPnpmChildConcurrency
        $env:PNPM_CONFIG_NETWORK_CONCURRENCY = $prevPnpmNetworkConcurrency
        $env:PNPM_CONFIG_WORKSPACE_CONCURRENCY = $prevPnpmWorkspaceConcurrency
        $env:PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = $prevPnpmVerifyDepsBeforeRun
        $env:PNPM_CONFIG_SIDE_EFFECTS_CACHE = $prevPnpmSideEffectsCache
        $env:NODE_OPTIONS = $prevNodeOptions
        foreach ($entry in $previousPnpmContext) {
            # The Env provider preserves absence; .NET string binding turns
            # $null into an empty variable on PowerShell 7.5+.
            Set-Item -LiteralPath "Env:$($entry.Name)" -Value $entry.Value
        }
        if (Test-Path -LiteralPath $pnpmInstallDirectory) {
            Remove-Item -LiteralPath $pnpmInstallDirectory -Recurse -Force
        }
    }

    $entryPath = Join-Path $RepoDir "dist\entry.js"
    if (-not (Test-Path $entryPath)) {
        Write-Host "[!] OpenClaw build did not produce $entryPath" -ForegroundColor Red
        return $false
    }

    $binDir = Join-Path $env:USERPROFILE ".local\bin"
    if (-not (Test-Path $binDir)) {
        New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    }
    node $entryPath --version | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[!] Git replacement failed CLI verification" -ForegroundColor Red
        return $false
    }
    $cmdPath = Join-Path $binDir "openclaw.cmd"
    $cmdContents = Format-OpenClawGitWrapper -EntryPath $entryPath
    Publish-TextFileAtomically -Path $cmdPath -Contents $cmdContents

    if (Add-ToUserPath $binDir) {
        Write-Host "[!] Added $binDir to user PATH (restart terminal if command not found)" -ForegroundColor Yellow
    }

    Write-Host "[OK] OpenClaw wrapper installed to $cmdPath" -ForegroundColor Green
    Write-Host "[i] Manual builds need the checkout-pinned pnpm launcher; installer bootstrap is temporary: https://docs.openclaw.ai/install/installer#source-build-toolchain" -ForegroundColor Gray
    return $true
}

# Run doctor for migrations (safe, non-interactive)
function Run-Doctor {
    Write-Host "[*] Running doctor to migrate settings..." -ForegroundColor Yellow
    try {
        Invoke-OpenClawCommand doctor --fix --non-interactive
        Write-Host "[OK] Migration complete" -ForegroundColor Green
        return $true
    } catch {
        Write-Host "[!] Migration failed: $($_.Exception.Message)" -ForegroundColor Red
        return $false
    }
}

function Get-GatewayTaskEnabled {
    param([string]$Checkout)
    $taskName = $env:OPENCLAW_WINDOWS_TASK_NAME
    $profile = $env:OPENCLAW_PROFILE
    if ($Checkout) {
        $probe = @'
import path from "node:path";
import { pathToFileURL } from "node:url";
const root = path.resolve(process.argv[2]);
process.argv = [process.execPath, path.join(root, "openclaw.mjs"), "config", "file", "--json"];
const { runCli } = await import(pathToFileURL(path.join(root, "dist", "cli", "run-main.js")).href);
await runCli(process.argv);
const { OPENCLAW_WINDOWS_TASK_NAME: task, OPENCLAW_PROFILE: profile } = process.env;
console.log("OPENCLAW_TASK=" + Buffer.from(JSON.stringify({ task, profile })).toString("base64"));
'@
        $result = @($probe | & node --input-type=module - $Checkout)
        if ($LASTEXITCODE -ne 0 -or !$result.Count -or $result[-1] -notmatch '^OPENCLAW_TASK=([A-Za-z0-9+/]+=*)$') {
            throw "Could not determine the Gateway task used by this checkout."
        }
        $selection = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Matches[1])) | ConvertFrom-Json
        $taskName = $selection.task
        $profile = $selection.profile
    }
    $taskName = ([string]$taskName).Trim()
    if (-not $taskName) {
        $taskName = "OpenClaw Gateway"
        $profile = ([string]$profile).Trim()
        if ($profile -and $profile -ine "default") {
            $taskName += " ($profile)"
        }
    }
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    try {
        $task = $folder.GetTask($taskName)
    } catch {
        if ($_.Exception.GetBaseException().HResult -in @(-2147024894, -2147024893)) { return $null }
        throw
    }
    $enabled = $task.Enabled
    if ($enabled -isnot [bool]) { throw "Scheduled Task enabled policy is unavailable." }
    return $enabled
}

function Refresh-DisabledGatewayTask {
    param([string]$PreviousNpmRoot)
    $installRoot = Resolve-PhysicalDirectoryPath -Path $GitDir
    $refresh = @'
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const root = path.resolve(process.argv[2]);
const previousRoot = process.argv[3];
process.argv = [process.execPath, path.join(root, "openclaw.mjs"), "gateway", "install", "--force"];
import(pathToFileURL(path.join(root, "dist", "cli", "daemon-cli.js")).href)
  .then(async ({ runInstallerDisabledGatewayRefresh }) => {
    if (typeof runInstallerDisabledGatewayRefresh !== "function") {
      process.exitCode = 3;
      return;
    }
    if (previousRoot && await runInstallerDisabledGatewayRefresh(previousRoot) !== true) process.exitCode = 2;
  })
  .catch((error) => { console.error(error); process.exitCode = 1; });
'@
    $refresh | & node - $installRoot $PreviousNpmRoot | Out-Host
    if ($LASTEXITCODE -eq 3) {
        try { $enabled = Get-GatewayTaskEnabled -Checkout $installRoot } catch {
            throw "Cannot verify the Gateway task with this checkout. Update the checkout and retry."
        }
        if ($enabled -eq $false) {
            throw "This checkout cannot safely update a disabled Gateway. Leave the task disabled, update the checkout and retry."
        }
        return $null
    }
    if ($LASTEXITCODE -eq 2) { return $false }
    if ($LASTEXITCODE -ne 0) { throw "Candidate Doctor or saved Gateway inspection failed." }
    if ($PreviousNpmRoot) { return $true }
}

function Refresh-GatewayServiceIfLoaded {
    param([string]$PreviousNpmRoot)
    if (-not (Get-OpenClawCommandPath)) {
        return
    }
    try {
        $status = (Invoke-OpenClawCommand daemon status --json 2>$null) | ConvertFrom-Json
    } catch {
        return
    }
    if (-not $status.service.loaded) {
        return
    }

    if ($status.service.command.startupEntryPaths) {
        if ($PreviousNpmRoot -and $status.service.layout.packageRootReal -ine $PreviousNpmRoot) {
            return
        }
    } else {
        try {
            $checkout = if ($InstallMethod -eq "git") { $GitDir }
            $taskEnabled = Get-GatewayTaskEnabled -Checkout $checkout
            if ($null -eq $taskEnabled) { throw "Scheduled Task is missing." }
            if (-not $taskEnabled) { return }
        } catch {
            Write-Host "[!] Could not check whether the Gateway task is enabled; leaving it unchanged. $($_.Exception.Message)" -ForegroundColor Yellow
            return
        }
    }

    Write-Host "[*] Refreshing loaded gateway service..." -ForegroundColor Yellow
    try {
        $installArgs = @("gateway", "install", "--force")
        if ($status.gateway.portSource -eq "service args") {
            $installArgs += @("--port", [string]$status.gateway.port)
        }
        Invoke-OpenClawCommand @installArgs | Out-Null
    } catch {
        Write-Host "[!] Gateway service refresh failed; continuing." -ForegroundColor Yellow
        return
    }

    try {
        Invoke-OpenClawCommand gateway start | Out-Null
        Invoke-OpenClawCommand gateway status --json | Out-Null
        Write-Host "[OK] Gateway service refreshed" -ForegroundColor Green
    } catch {
        Write-Host "[!] Gateway service start failed; continuing. Run: openclaw gateway start" -ForegroundColor Yellow
    }
}

function Test-PreviousGitWrapper {
    param([string]$Checkout)
    $wrapper = Join-Path (Join-Path $env:USERPROFILE ".local\bin") "openclaw.cmd"
    if (-not (Test-Path -LiteralPath $wrapper -PathType Leaf)) { return $false }
    # `openclaw update` points a Git install's wrapper at the release launcher (padded so a running cmd.exe exits cleanly).
    if ([System.IO.File]::ReadAllText($wrapper) -notmatch '^(@echo off\r?\nnode|@goto run\r?\n@rem x*\r?\n@exit /b %errorlevel%\r?\n:run\r?\n@node) "(?<entry>[^"]+([\\/]dist[\\/]+entry\.js|[\\/]git-install[\\/]openclaw-launcher\.mjs))" %\*\r?\n?$') { return $false }
    if (!$Checkout) { return $true }
    $entry = $Matches.entry
    if ($entry -ieq (Join-Path $Checkout "dist/entry.js")) { return $true }
    if ((Split-Path -Leaf $entry) -ine "openclaw-launcher.mjs") { return $false }
    foreach ($relative in @(".openclaw-launcher", ".git/openclaw-launcher")) {
        $marker = Join-Path $Checkout $relative
        if (!(Test-Path -LiteralPath $marker -PathType Leaf)) { continue }
        $launcher = [IO.File]::ReadAllText($marker).Trim()
        if ($launcher -and (Test-Path -LiteralPath $launcher -PathType Leaf)) { return $entry -ieq $launcher }
    }
    return $false
}

function Remove-PreviousGitWrapper {
    if (Test-PreviousGitWrapper) {
        $wrapper = Join-Path (Join-Path $env:USERPROFILE ".local\bin") "openclaw.cmd"
        Remove-Item -LiteralPath $wrapper -Force
        Write-Host "[OK] Previous git wrapper retired" -ForegroundColor Green
    }
}

function Get-OpenClawNpmPrefix {
    param([string]$NpmCommand)
    $rootOutput = @(Invoke-NpmCommand -CommandPath $NpmCommand -Arguments @("root", "-g") 2>$null)
    if ($LASTEXITCODE -eq 0 -and $rootOutput.Count) {
        $root = $rootOutput[-1].ToString().Trim()
        if ((Split-Path -Leaf $root) -ieq "node_modules") { return Split-Path -Parent $root }
    }
}

function Test-PreviousNpmBackup {
    param([string]$Prefix)
    $launcher = Join-Path $Prefix "node_modules/openclaw/openclaw.mjs"
    if (!(Test-Path -LiteralPath (Split-Path -Parent $launcher) -PathType Container -ErrorAction SilentlyContinue)) { return $false }
    foreach ($backup in Get-ChildItem -LiteralPath $Prefix -Filter ".openclaw-shim-backup-*.cmd" -File -Force -ErrorAction SilentlyContinue) {
        if (Test-NpmOpenClawCmdShim -Path $backup.FullName -ExpectedLauncher $launcher) { return $true }
    }
    return $false
}

function Test-IncompleteNpmPrefix {
    param([string]$Prefix)
    if (-not (Test-Path -LiteralPath (Join-Path $prefix "node_modules/openclaw/package.json") -PathType Leaf)) { return $false }
    $commands = @("openclaw", "openclaw.cmd", "openclaw.ps1")
    $remaining = @($commands | ForEach-Object { Join-Path $prefix $_ } | Where-Object { Test-Path -LiteralPath $_ })
    if ($remaining.Count -eq $commands.Count) { return $false }
    if ($remaining.Count) {
        Write-Host "[!] Git switch incomplete. Some npm command files are missing. If Git is selected and the installer saved a batch launcher here, move the listed files somewhere safe. Otherwise, restore the missing npm command files first. Retry with the same Git directory." -ForegroundColor Yellow
        foreach ($file in $remaining) { Write-Host "  $file" }
        Fail-Install
        return $false
    }
    return Test-PreviousNpmBackup -Prefix $Prefix
}

function Assert-GitCheckoutOutsideNpm {
    param([string]$PackageRoot, [string]$Checkout)
    $separator = [IO.Path]::DirectorySeparatorChar
    if ("$checkout$separator".StartsWith("$PackageRoot$separator", [StringComparison]::OrdinalIgnoreCase)) {
        throw "Choose a Git directory outside the npm package at $PackageRoot and retry."
    }
}

function Resolve-PreviousNpmPrefix {
    param([string]$NpmCommand, [string]$PackageRoot, [string]$ExpectedPrefix)
    Assert-GitCheckoutOutsideNpm -PackageRoot $PackageRoot -Checkout (Resolve-PhysicalDirectoryPath -Path $GitDir)
    $packageJson = Join-Path $packageRoot "package.json"
    $package = Get-Content -LiteralPath $packageJson -Raw | ConvertFrom-Json
    if ($package.name -ne "openclaw") { throw "Refusing to retire a package whose identity is not openclaw." }
    $prefix = Get-OpenClawNpmPrefix -NpmCommand $NpmCommand
    if (-not $prefix -or (Resolve-PhysicalDirectoryPath -Path $prefix) -ine $ExpectedPrefix -or
        (Resolve-PhysicalDirectoryPath -Path (Join-Path $prefix "node_modules/openclaw")) -ine $PackageRoot) {
        throw "The npm prefix changed before retirement; keeping the previous package."
    }
    return $prefix
}

function Remove-PreviousNpmOwner {
    param([string]$GitWrapper, [string]$PackageRoot, [string]$ExpectedPrefix, [System.Collections.Generic.List[object]]$Backups)
    $npmCommand = Get-NpmCommandPath
    $prefix = Resolve-PreviousNpmPrefix -NpmCommand $npmCommand -PackageRoot $PackageRoot -ExpectedPrefix $ExpectedPrefix
    $gitShimBackup = $null
    if ((Resolve-PhysicalDirectoryPath -Path $prefix) -ieq (Resolve-PhysicalDirectoryPath -Path (Split-Path -Parent $GitWrapper))) {
        $gitShimBackup = Start-NpmShimBackup -Path $GitWrapper -ExpectedLauncher (Join-Path $PackageRoot "openclaw.mjs")
    }
    try {
        $npmBase = Join-Path $prefix "openclaw"
        foreach ($file in @($npmBase, "$npmBase.ps1")) {
            if (-not (Test-Path -LiteralPath $file)) { continue }
            if (-not (Test-NpmOpenClawCompanion -Path $file -NpmBase $npmBase)) {
                throw "Move the unrecognized command file $file aside before retrying."
            }
            $Backups.Add((Start-NpmShimBackup -Path $file))
        }
        Invoke-NpmCommand -CommandPath $npmCommand -Arguments @("uninstall", "-g", "openclaw", "--prefix", $prefix) | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "npm could not retire the previous OpenClaw package." }
        if (Test-Path -LiteralPath (Join-Path $prefix "node_modules/openclaw/package.json")) {
            throw "npm left OpenClaw installed in $prefix. Check npm settings and retry."
        }
    } finally {
        Restore-NpmShimBackup -Backup $gitShimBackup
    }
    Write-Host "[OK] Previous npm install retired" -ForegroundColor Green
}

function Start-NpmShimBackup {
    param(
        [string]$Path,
        [string]$ExpectedLauncher,
        [switch]$KeepOriginal
    )
    $backupPath = Join-Path (Split-Path -Parent $Path) (".openclaw-shim-backup-" + [guid]::NewGuid().ToString("N"))
    if ($Path -like "*.cmd") { $backupPath += ".cmd" }
    if ($KeepOriginal) {
        [System.IO.File]::Copy($Path, $backupPath)
    } else {
        [System.IO.File]::Move($Path, $backupPath)
    }
    return [pscustomobject]@{ Path = $Path; BackupPath = $backupPath; ExpectedLauncher = $ExpectedLauncher }
}

function Test-NpmOpenClawCmdShim {
    param(
        [string]$Path,
        [string]$ExpectedLauncher
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 16384) { return $false }
    $contents = [System.IO.File]::ReadAllText($Path)
    if (-not $contents.StartsWith("@ECHO off`r`nGOTO start`r`n", [System.StringComparison]::Ordinal)) { return $false }
    $targetMatch = [regex]::Match($contents, '"%(?:~dp0|dp0%)\\(?<target>[^"]+?)"\s+%\*')
    if (-not $targetMatch.Success) { return $false }
    $resolvedTarget = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $Path) $targetMatch.Groups["target"].Value))
    return [string]::Equals($resolvedTarget, [System.IO.Path]::GetFullPath($ExpectedLauncher), [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-NpmOpenClawCompanion {
    param([string]$Path, [string]$NpmBase)
    if ($Path -notin @($NpmBase, "$NpmBase.ps1") -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $file = Get-Item -LiteralPath $Path -Force
    if ($file.Length -gt 16384 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    $text = [IO.File]::ReadAllText($Path)
    if ($Path -ieq $NpmBase) {
        return $text.StartsWith('#!/bin/sh') -and $text -match '(?m)^\s*exec node\s+"\$basedir/node_modules/openclaw/openclaw\.mjs" "\$@"\s*$'
    }
    return $text.StartsWith('#!/usr/bin/env pwsh') -and $text -match '(?m)^\s*& "node\$exe"\s+"\$basedir/node_modules/openclaw/openclaw\.mjs" \$args\s*$'
}

function Test-GitCommandAfterNpmRemoval {
    param([string]$GitWrapper, [string]$NpmShim, [bool]$Shared)
    $npmBase = Join-Path (Split-Path -Parent $NpmShim) "openclaw"
    foreach ($command in (Get-Command openclaw -All -ErrorAction SilentlyContinue)) {
        $path = $command.Source
        if ($path -ieq $GitWrapper -or ($Shared -and $path -ieq $NpmShim)) { return $true }
        if ($path -ieq $NpmShim) { continue }
        if (-not (Test-NpmOpenClawCompanion -Path $path -NpmBase $npmBase)) { return $false }
    }
    return $false
}

function Restore-NpmShimBackup {
    param([object]$Backup)
    if (-not $Backup -or -not (Test-Path -LiteralPath $Backup.BackupPath -PathType Leaf)) { return }
    if (Test-Path -LiteralPath $Backup.Path) {
        if (-not (Test-NpmOpenClawCmdShim -Path $Backup.Path -ExpectedLauncher $Backup.ExpectedLauncher)) {
            throw "Refusing to replace an unrelated file while restoring $($Backup.Path)."
        }
        Remove-Item -LiteralPath $Backup.Path -Force
    }
    [System.IO.File]::Move($Backup.BackupPath, $Backup.Path)
}

function Complete-NpmShimBackup {
    param([object]$Backup)
    if ($Backup -and (Test-Path -LiteralPath $Backup.BackupPath -PathType Leaf)) {
        Remove-Item -LiteralPath $Backup.BackupPath -Force
    }
}

function Switch-OpenClawToGit {
    param([string]$CheckoutAncestor)
    $npmShimBackup = $null
    $shared = $false
    $packageRoot = $null
    $npmLookupFailed = $false
    $switchingFromNpm = $false
    $retry = $false
    $previousNpmRoot = $null
    $installedVersion = $null
    $restoreNpm = $true
    $gitBin = [IO.Path]::Combine($env:USERPROFILE, ".local", "bin")
    $gitWrapper = Join-Path $gitBin "openclaw.cmd"
    $previousGitBytes = $null
    $newWrapper = -not (Test-Path -LiteralPath $gitWrapper)
    try {
        try {
            $previousCommand = Get-OpenClawCommandPath
            if (!$previousCommand -and (Test-PreviousGitWrapper)) { $previousCommand = $gitWrapper }
            if ($previousCommand -and (Test-Path -LiteralPath $previousCommand -PathType Leaf)) {
                $bin = Split-Path -Parent $previousCommand
                $packageRoot = Join-Path $bin "node_modules/openclaw"
            }
            if ($packageRoot -and $previousCommand -like "*.cmd") {
                $shared = -not $newWrapper -and (Resolve-PhysicalDirectoryPath -Path $bin) -ieq (Resolve-PhysicalDirectoryPath -Path $gitBin)
                $npmSelected = Test-NpmOpenClawCmdShim -Path $previousCommand -ExpectedLauncher (Join-Path $packageRoot "openclaw.mjs")
                if ($shared -and -not $npmSelected) {
                    if (Test-Path -LiteralPath $GitDir -PathType Container) {
                        $retry = Test-PreviousGitWrapper -Checkout (Resolve-PhysicalDirectoryPath -Path $GitDir)
                    }
                    if (-not (Test-Path -LiteralPath (Join-Path $packageRoot "package.json") -PathType Leaf)) {
                        $bin = Get-OpenClawNpmPrefix -NpmCommand (Get-NpmCommandPath)
                        if ($retry -and !$bin) { throw "npm root -g did not return a global package directory." }
                        $packageRoot = if ($bin) { Join-Path $bin "node_modules/openclaw" }
                        $shared = $false
                        $retry = $retry -and (Test-IncompleteNpmPrefix -Prefix $bin)
                        if ($script:InstallExitCode -ne 0) { return }
                        if ($retry) { $previousCommand = Join-Path $bin "openclaw.cmd" }
                    }
                }
                $switchingFromNpm = $npmSelected -or $retry
            }
        } catch {
            $npmLookupFailed = $retry
            Write-Host "[!] Could not verify an npm-to-Git switch; leaving any previous npm install untouched. $($_.Exception.Message)" -ForegroundColor Yellow
        }
        if ($packageRoot -and (Test-Path -LiteralPath $packageRoot -PathType Container)) {
            try {
                $packageRoot = Resolve-PhysicalDirectoryPath -Path $packageRoot
                Assert-GitCheckoutOutsideNpm -PackageRoot $packageRoot -Checkout $CheckoutAncestor
                if ($npmSelected -or $previousCommand -notlike "*.cmd") {
                    $null = Test-IncompleteNpmPrefix -Prefix $bin
                    if ($script:InstallExitCode -ne 0) { return }
                }
                if ($switchingFromNpm) {
                    $previousNpmRoot = $packageRoot
                    $expectedPrefix = Resolve-PhysicalDirectoryPath -Path $bin
                    $expectedLauncher = Join-Path $bin "node_modules/openclaw/openclaw.mjs"
                }
            } catch {
                Write-Host "[!] $($_.Exception.Message) Keeping the previous npm install." -ForegroundColor Red
                Fail-Install
                return
            }
        }
        if ($previousNpmRoot -and $shared -and $npmSelected) {
            $npmShimBackup = Start-NpmShimBackup -Path $previousCommand -ExpectedLauncher $expectedLauncher -KeepOriginal
        } elseif (-not $newWrapper -and -not (Test-PreviousGitWrapper)) {
            Write-Host "[!] Move the unrecognized command file $gitWrapper aside before retrying." -ForegroundColor Yellow
            Fail-Install
            return
        } elseif (!$newWrapper) {
            $previousGitBytes = [IO.File]::ReadAllBytes($gitWrapper)
        }
        $gitInstallResults = @(Install-OpenClawFromGit -RepoDir $GitDir -SkipUpdate:$NoGitUpdate)
        if (-not (Test-BooleanSuccessResult -Results $gitInstallResults)) {
            Fail-Install
            return
        }
        $env:Path = (@($gitBin) + @($env:Path -split ";" | Where-Object { $_ -ine $gitBin })) -join ";"

        $mayRetireNpm = $null
        try {
            if ((Get-OpenClawCommandPath) -ine $gitWrapper -or -not (Invoke-OpenClawCommand --version).Trim()) {
                throw "Git replacement failed CLI verification."
            }
            $processPath = $env:Path
            try {
                $env:Path = Get-SavedWindowsPath
                if ($previousNpmRoot -and -not (Test-GitCommandAfterNpmRemoval -GitWrapper $gitWrapper -NpmShim $previousCommand -Shared $shared)) {
                    throw "New terminals would not use the Git command. Check PATH before retrying."
                }
                if (-not (Invoke-OpenClawCommand -CommandPath $gitWrapper --version).Trim()) {
                    throw "Git replacement failed CLI verification."
                }
            } finally {
                $env:Path = $processPath
            }
            $previousGitBytes = $null
            if ($npmLookupFailed) {
                try { $prefix = Get-OpenClawNpmPrefix -NpmCommand (Get-NpmCommandPath) } catch { $prefix = $null }
                $candidates = if ($prefix) { $prefix } else {
                    Write-Host "[!] Could not check npm. Continuing the Git repair without removing npm." -ForegroundColor Yellow
                    Get-NpmGlobalBinCandidates -NpmPrefix $env:npm_config_prefix
                    foreach ($directory in ("$(Get-SavedWindowsPath);$env:Path" -split ";" | Select-Object -Unique)) {
                        if (!$directory -or ![IO.Path]::IsPathRooted($directory)) { continue }
                        if (Test-PreviousNpmBackup -Prefix $directory) { $directory }
                    }
                }
                foreach ($candidate in $candidates) {
                    if (!$candidate -or ![IO.Path]::IsPathRooted($candidate)) { continue }
                    if (Test-IncompleteNpmPrefix -Prefix $candidate) {
                        throw "Git was rebuilt, but npm cleanup is incomplete. Check that npm root -g shows $candidate, then retry with the same Git directory."
                    }
                    if ($script:InstallExitCode -ne 0) { return }
                }
            }
            if ($previousNpmRoot) {
                $null = Resolve-PreviousNpmPrefix -NpmCommand (Get-NpmCommandPath) -PackageRoot $previousNpmRoot -ExpectedPrefix $expectedPrefix
            }
            Refresh-GatewayServiceIfLoaded -PreviousNpmRoot $previousNpmRoot
            if ($packageRoot -and (Test-Path -LiteralPath $packageRoot -PathType Container)) {
                $mayRetireNpm = Refresh-DisabledGatewayTask -PreviousNpmRoot $previousNpmRoot
            }
        } catch {
            if ($previousGitBytes -and (Test-PreviousGitWrapper -Checkout (Resolve-PhysicalDirectoryPath -Path $GitDir))) {
                Publish-TextFileAtomically -Path $gitWrapper -Contents $previousGitBytes
            }
            $recovery = if ($previousNpmRoot) { " Keeping the previous npm install." } else { "" }
            Write-Host "[!] $($_.Exception.Message)$recovery" -ForegroundColor Red
            Fail-Install
            return
        }
        if ($null -eq $mayRetireNpm) {
            $doctorResults = @(Run-Doctor)
            if (-not (Test-BooleanSuccessResult -Results $doctorResults)) {
                Fail-Install
                return
            }
            if ($previousNpmRoot) {
                Write-Host "[!] This checkout cannot check Windows services. Keeping npm. Update the checkout and retry with the same npm command selected." -ForegroundColor Yellow
                $restoreNpm = $shared -or -not $npmSelected
            }
        }

        if ($mayRetireNpm) {
            $backups = [System.Collections.Generic.List[object]]::new()
            try {
                if (-not $shared -and $npmSelected) {
                    $npmShimBackup = Start-NpmShimBackup -Path $previousCommand -ExpectedLauncher $expectedLauncher
                }
                Remove-PreviousNpmOwner -PackageRoot $previousNpmRoot -ExpectedPrefix $expectedPrefix -GitWrapper $gitWrapper -Backups $backups
                $restoreNpm = $false
            } catch {
                Write-Host "[!] Could not retire the previous npm install: $($_.Exception.Message)" -ForegroundColor Red
                Fail-Install
                $npmLauncher = Join-Path $previousNpmRoot "openclaw.mjs"
                $oldShim = if ($npmShimBackup) { $npmShimBackup.BackupPath } else { $previousCommand }
                $restoreNpm = $false
                $hasLauncher = Test-Path -LiteralPath $npmLauncher -PathType Leaf
                $hasShim = Test-NpmOpenClawCmdShim -Path $oldShim -ExpectedLauncher $expectedLauncher
                if ($hasLauncher -and $hasShim) {
                    try {
                        $version = Invoke-CommandFromWindowsSafeDirectory -CommandPath $oldShim -Arguments @("--version")
                        $restoreNpm = $LASTEXITCODE -eq 0 -and ![string]::IsNullOrWhiteSpace($version)
                    } catch { }
                }
                if ($restoreNpm) {
                    foreach ($backup in $backups) { Restore-NpmShimBackup -Backup $backup }
                } else {
                    Write-Host "[!] The Git wrapper is still available at $gitWrapper. Check the previous npm package and shims before retrying retirement." -ForegroundColor Yellow
                }
                return
            } finally {
                if ($npmShimBackup -and -not $restoreNpm) { $backups.Add($npmShimBackup) }
                foreach ($backup in $backups) {
                    if (Test-Path -LiteralPath $backup.BackupPath) {
                        Write-Host "[i] Saved $($backup.Path) at $($backup.BackupPath). Check it for any custom settings." -ForegroundColor Cyan
                    }
                }
            }
        }
    } finally {
        if ($previousNpmRoot) {
            if ($restoreNpm) {
                if ($newWrapper -or ($shared -and $npmShimBackup)) {
                    Remove-PreviousGitWrapper
                }
                Restore-NpmShimBackup -Backup $npmShimBackup
                $npmBin = Split-Path -Parent $previousCommand
                $env:Path = (@($npmBin) + @($env:Path -split ";" | Where-Object { $_ -ine $npmBin })) -join ";"
            }
        }
    }

    try {
        $installedVersion = (Invoke-OpenClawCommand --version).Trim()
    } catch { }
    $selected = Get-OpenClawCommandPath
    if (($previousNpmRoot -and -not $mayRetireNpm) -or $selected -ine $gitWrapper -or -not $installedVersion) {
        Write-Host "Git switch incomplete. Selected command: $selected" -ForegroundColor Red
        Write-Host "Selected version: $installedVersion" -ForegroundColor Cyan
        Write-Host "Git checkout: $GitDir" -ForegroundColor Cyan
        Fail-Install
        return
    }
    $processPath = $env:Path
    try {
        $env:Path = Get-SavedWindowsPath
        $savedCommand = Resolve-CommandPath -Candidates @("openclaw")
    } finally {
        $env:Path = $processPath
    }
    $sharedWrapper = $shared -and $savedCommand -ieq $previousCommand
    if ($savedCommand -ine $gitWrapper -and -not $sharedWrapper) {
        Write-Host "[!] Git switch incomplete. Check PATH so new terminals use the Git command below." -ForegroundColor Red
        if ($savedCommand) { Write-Host "New terminals use: $savedCommand" -ForegroundColor Cyan }
        Write-Host "Git wrapper: $gitWrapper" -ForegroundColor Cyan
        Fail-Install
        return
    }
    return $installedVersion
}

# Main installation flow
function Main {
    if ($NodeOnly) {
        $prefixRoot = if (-not [string]::IsNullOrWhiteSpace($NodePrefix)) { [System.IO.Path]::GetPathRoot($NodePrefix) } else { "" }
        if (
            [string]::IsNullOrWhiteSpace($prefixRoot) -or
            $prefixRoot.EndsWith(":") -or
            ($prefixRoot -eq "\") -or
            [string]::Equals([System.IO.Path]::GetFullPath($NodePrefix).TrimEnd('\', '/'), $prefixRoot.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase)
        ) {
            Write-Host "Error: -NodeOnly requires -NodePrefix with an absolute private directory, not a filesystem root." -ForegroundColor Red
            Fail-Install -Code 2
            return
        }
        if ($DryRun) {
            Write-Host "[OK] Would install private Node.js to $NodePrefix (PATH unchanged)." -ForegroundColor Green
            return $true
        }
        try {
            Install-PrivateNode -Prefix ([System.IO.Path]::GetFullPath($NodePrefix)) -Version $NodeVersion
        } catch {
            Write-Host "Error: Node.js update failed: $($_.Exception.Message)" -ForegroundColor Red
            Fail-Install
        }
        return
    }
    if (-not [string]::IsNullOrWhiteSpace($NodePrefix) -or -not [string]::IsNullOrWhiteSpace($NodeVersion)) {
        Write-Host "Error: -NodePrefix and -NodeVersion require -NodeOnly." -ForegroundColor Red
        Fail-Install -Code 2
        return
    }

    if ($InstallMethod -ne "npm" -and $InstallMethod -ne "git") {
        Write-Host "Error: invalid -InstallMethod (use npm or git)." -ForegroundColor Red
        Fail-Install -Code 2
        return
    }

    if ($DryRun) {
        Write-Host "[OK] Dry run" -ForegroundColor Green
        Write-Host "[OK] Install method: $InstallMethod" -ForegroundColor Green
        if ($InstallMethod -eq "git") {
            Write-Host "[OK] Git dir: $GitDir" -ForegroundColor Green
            if ($NoGitUpdate) {
                Write-Host "[OK] Git update: disabled" -ForegroundColor Green
            } else {
                Write-Host "[OK] Git update: enabled" -ForegroundColor Green
            }
        }
        if ($NoOnboard) {
            Write-Host "[OK] Onboard: skipped" -ForegroundColor Green
        }
        return $true
    }

    # Check for existing installation
    $isUpgrade = Check-ExistingOpenClaw

    if ($InstallMethod -eq 'npm') {
        Resolve-NodePackageEngine
        if (-not (Ensure-Node)) { Fail-Install; return }
    } else {
        try {
            $existing = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($GitDir)
            while (-not (Test-Path -LiteralPath $existing -PathType Container)) {
                $existing = Split-Path -Parent $existing
                if (-not $existing) { throw "Cannot resolve the Git directory $GitDir." }
            }
            $checkoutAncestor = Resolve-PhysicalDirectoryPath -Path $existing
            if ($checkoutAncestor -match '[\\/]node_modules[\\/]openclaw(?:[\\/]|$)') {
                throw "Choose a Git directory outside the npm package and retry."
            }
        } catch {
            Write-Host "[!] $($_.Exception.Message)" -ForegroundColor Red
            Fail-Install
            return
        }
    }

    $gitSwitch = $InstallMethod -eq "git" -and $isUpgrade
    if ($gitSwitch) {
        $installedVersion = Switch-OpenClawToGit -CheckoutAncestor $checkoutAncestor
        if ($script:InstallExitCode -ne 0 -or -not $installedVersion) { return }
    } elseif ($InstallMethod -eq "git") {
        $gitInstallResults = @(Install-OpenClawFromGit -RepoDir $GitDir -SkipUpdate:$NoGitUpdate)
        if (-not (Test-BooleanSuccessResult -Results $gitInstallResults)) {
            Fail-Install
            return
        }
    } else {
        $hadGitWrapper = Test-PreviousGitWrapper
        $npmShimBackup = $null
        try {
            $npmCommand = Get-NpmCommandPath
            $npmCwd = Get-WindowsCommandSafeDirectory
            $prefixOutput = @(Invoke-NpmCommand -CommandPath $npmCommand -WorkingDirectory $npmCwd -Arguments @("config", "get", "prefix") 2>$null)
            $npmPrefix = if ($prefixOutput.Count -gt 0) { $prefixOutput[-1].ToString().Trim() } else { $null }
            $previousGitWrapper = Join-Path (Join-Path $env:USERPROFILE ".local\bin") "openclaw.cmd"
            if ($hadGitWrapper) {
                foreach ($npmBin in (Get-NpmGlobalBinCandidates -NpmPrefix $npmPrefix)) {
                    $candidate = Join-Path $npmBin "openclaw.cmd"
                    if ([string]::Equals([System.IO.Path]::GetFullPath($candidate), [System.IO.Path]::GetFullPath($previousGitWrapper), [System.StringComparison]::OrdinalIgnoreCase)) {
                        $rootOutput = @(Invoke-NpmCommand -CommandPath $npmCommand -WorkingDirectory $npmCwd -Arguments @("root", "-g") 2>$null)
                        if ($LASTEXITCODE -ne 0 -or $rootOutput.Count -eq 0) {
                            Fail-Install
                            return
                        }
                        $expectedNpmLauncher = Join-Path $rootOutput[-1].ToString().Trim() "openclaw\openclaw.mjs"
                        $npmShimBackup = Start-NpmShimBackup -Path $previousGitWrapper -ExpectedLauncher $expectedNpmLauncher
                        break
                    }
                }
            }

            $npmInstallResults = @(Install-OpenClaw)
            if (-not (Test-BooleanSuccessResult -Results $npmInstallResults)) {
                Fail-Install
                return
            }
            if ($hadGitWrapper) {
                $npmCandidate = if ($npmShimBackup) { $npmShimBackup.Path } else {
                    $candidatePath = $null
                    foreach ($npmBin in (Get-NpmGlobalBinCandidates -NpmPrefix $npmPrefix)) {
                        $candidate = Join-Path $npmBin "openclaw.cmd"
                        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidatePath = $candidate; break }
                    }
                    $candidatePath
                }
                if (-not $npmCandidate -or -not (Test-Path -LiteralPath $npmCandidate -PathType Leaf)) {
                    Fail-Install
                    return
                }
                & $npmCandidate --version | Out-Null
                if ($LASTEXITCODE -ne 0) {
                    Fail-Install
                    return
                }
                Complete-NpmShimBackup -Backup $npmShimBackup
                $npmShimBackup = $null
                Remove-PreviousGitWrapper
            }
        } finally {
            if ($npmShimBackup) {
                Restore-NpmShimBackup -Backup $npmShimBackup
            }
        }
    }

    if (-not $gitSwitch) {
        if (-not (Ensure-OpenClawOnPath)) {
            Write-Host "OpenClaw was installed, but its command is not on PATH." -ForegroundColor Yellow
            Write-Host "Open a new terminal, then run: openclaw doctor" -ForegroundColor Cyan
            Fail-Install
            return
        }

        Refresh-GatewayServiceIfLoaded

        if ($isUpgrade -or $InstallMethod -eq "git") {
            $doctorResults = @(Run-Doctor)
            if (-not (Test-BooleanSuccessResult -Results $doctorResults)) {
                Fail-Install
                return
            }
        }

        $installedVersion = $null
        try {
            $installedVersion = (Invoke-OpenClawCommand --version 2>$null).Trim()
        } catch {
            $installedVersion = $null
        }
    }
    if (-not $installedVersion) {
        try {
            $npmList = Invoke-NpmCommand -Arguments @("list", "-g", "--depth", "0", "--json") 2>$null | ConvertFrom-Json
            if ($npmList -and $npmList.dependencies -and $npmList.dependencies.openclaw -and $npmList.dependencies.openclaw.version) {
                $installedVersion = $npmList.dependencies.openclaw.version
            }
        } catch {
            $installedVersion = $null
        }
    }

    Write-Host ""
    if ($installedVersion) {
        Write-Host "OpenClaw installed successfully ($installedVersion)!" -ForegroundColor Green
    } else {
        Write-Host "OpenClaw installed successfully!" -ForegroundColor Green
    }
    Write-Host ""
    if ($isUpgrade) {
        $updateMessages = @(
            "Leveled up! New skills unlocked. You're welcome.",
            "Fresh code, same lobster. Miss me?",
            "Back and better. Did you even notice I was gone?",
            "Update complete. I learned some new tricks while I was out.",
            "Upgraded! Now with 23% more sass.",
            "I've evolved. Try to keep up.",
            "New version, who dis? Oh right, still me but shinier.",
            "Patched, polished, and ready to pinch. Let's go.",
            "The lobster has molted. Harder shell, sharper claws.",
            "Update done! Check the changelog or just trust me, it's good.",
            "Reborn from the boiling waters of npm. Stronger now.",
            "I went away and came back smarter. You should try it sometime.",
            "Update complete. The bugs feared me, so they left.",
            "New version installed. Old version sends its regards.",
            "Firmware fresh. Brain wrinkles: increased.",
            "I've seen things you wouldn't believe. Anyway, I'm updated.",
            "Back online. The changelog is long but our friendship is longer.",
            "Upgraded! Peter fixed stuff. Blame him if it breaks.",
            "Molting complete. Please don't look at my soft shell phase.",
            "Version bump! Same chaos energy, fewer crashes (probably)."
        )
        Write-Host (Get-Random -InputObject $updateMessages) -ForegroundColor Gray
        Write-Host ""
    } else {
        $completionMessages = @(
            "Ahh nice, I like it here. Got any snacks? ",
            "Home sweet home. Don't worry, I won't rearrange the furniture.",
            "I'm in. Let's cause some responsible chaos.",
            "Installation complete. Your productivity is about to get weird.",
            "Settled in. Time to automate your life whether you're ready or not.",
            "Cozy. I've already read your calendar. We need to talk.",
            "Finally unpacked. Now point me at your problems.",
            "cracks claws Alright, what are we building?",
            "The lobster has landed. Your terminal will never be the same.",
            "All done! I promise to only judge your code a little bit."
        )
        Write-Host (Get-Random -InputObject $completionMessages) -ForegroundColor Gray
        Write-Host ""
    }

    if ($InstallMethod -eq "git") {
        Write-Host "Source checkout: $GitDir" -ForegroundColor Cyan
        Write-Host "Wrapper: $env:USERPROFILE\\.local\\bin\\openclaw.cmd" -ForegroundColor Cyan
        Write-Host ""
    }

    if ($isUpgrade) {
        Write-Host "Upgrade complete." -ForegroundColor Green
    } else {
        if ($NoOnboard) {
            Write-Host "Skipping onboard (requested). Run " -NoNewline
            Write-Host "openclaw onboard" -ForegroundColor Cyan -NoNewline
            Write-Host " later."
        } else {
            Write-Host "Starting setup..." -ForegroundColor Cyan
            Write-Host ""
            Invoke-InteractiveOpenClawCommand onboard
        }
    }

    return $true
}

$null = Main
Complete-Install

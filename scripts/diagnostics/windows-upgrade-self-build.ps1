param(
    [Parameter(Mandatory=$true)][string]$Source,
    [Parameter(Mandatory=$true)][string]$Head,
    [Parameter(Mandatory=$true)][string]$Tree,
    [Parameter(Mandatory=$true)][string]$Controller,
    [Parameter(Mandatory=$true)][string]$RunId,
    [Parameter(Mandatory=$true)][string]$Attempt,
    [Parameter(Mandatory=$true)][string]$Output,
    [Parameter(Mandatory=$true)][string]$Evidence
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-proof-environment.ps1')
$pathSnapshot = Read-NativeProofPath
$root = $Evidence
$utf8 = New-Object Text.UTF8Encoding($false)
$runtime = Join-Path $env:USERPROFILE 'native-upgrade-build-runtime'
$buildState = Join-Path $env:USERPROFILE '.openclaw-windows-upgrade-build'
$nodePrefix = Join-Path $runtime 'node'
$originalPath = $env:PATH
$originalTmp = $env:TMP
$originalTemp = $env:TEMP
$owned = $false
$exitCode = 3
$fixtureWatch = [Diagnostics.Stopwatch]::StartNew()
New-Item -ItemType Directory -Force $Output,$Evidence | Out-Null
function Step([string]$message) { Write-Host ('BUILD ' + [DateTime]::UtcNow.ToString('o') + ' ' + $message) }
function Save([string]$name,[string]$text) { [IO.File]::WriteAllText((Join-Path $Evidence $name),$text,$utf8) }
function Hash([string]$path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Quote([string]$value) { '"' + $value + '"' }
function Require([string]$label,[int]$code) { if ($code -ne 0) { throw "$label failed with $code" } }
function Processes { @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and ($_.CommandLine.IndexOf($runtime,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($buildState,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or ($_.Name -eq 'node.exe' -and $_.CommandLine.IndexOf($Source,[StringComparison]::OrdinalIgnoreCase) -ge 0)) }) }
function SourceIdentity([string]$phase) {
    $actualHead = (& git.exe -C $Source rev-parse HEAD).Trim()
    $actualTree = (& git.exe -C $Source rev-parse 'HEAD^{tree}').Trim()
    $dirty = (& git.exe -C $Source status --porcelain --untracked-files=no) -join "`n"
    if ($actualHead -cne $Head -or $actualTree -cne $Tree -or $dirty) { throw 'Product head, tree or tracked bytes differ' }
    Save "$phase.source.json" (@{head=$actualHead;tree=$actualTree;dirty=$dirty} | ConvertTo-Json)
}
function Run([string]$label,[string]$file,[string[]]$arguments,[int]$seconds = 300,[switch]$observe) {
    $seconds = [Math]::Min($seconds,[int](3900 - $fixtureWatch.Elapsed.TotalSeconds))
    if ($seconds -le 0) { throw "Cumulative build budget exhausted before $label; cleanup reserved" }
    $stdout = Join-Path $root "$label.stdout.txt"
    $stderr = Join-Path $root "$label.stderr.txt"
    Step "RUN $label :: $file $($arguments -join ' ')"
    $p = Start-Process -FilePath $file -ArgumentList ($arguments -join ' ') -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $null = $p.Handle
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $next = 60
    while (-not $p.HasExited) {
        if ($timer.Elapsed.TotalSeconds -ge $seconds) {
            & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Host
            throw "Timeout in $label after $seconds seconds"
        }
        if ($timer.Elapsed.TotalSeconds -ge $next) { Step "PROGRESS $label seconds=$([int]$timer.Elapsed.TotalSeconds)"; $next += 60 }
        Start-Sleep -Seconds 2
        $p.Refresh()
    }
    $p.WaitForExit()
    $result = $p.ExitCode
    Step "STDOUT-BEGIN $label"
    if (Test-Path $stdout) { Write-Host ([IO.File]::ReadAllText($stdout)) }
    Step "STDOUT-END $label"
    Step "STDERR-BEGIN $label"
    if (Test-Path $stderr) { Write-Host ([IO.File]::ReadAllText($stderr)) }
    Step "STDERR-END $label"
    Step "EXIT $label code=$result seconds=$([int]$timer.Elapsed.TotalSeconds)"
    return $result
}

try {
    if ((Test-Path $runtime) -or (Test-Path $buildState)) { throw 'Build profile/runtime already exists' }
    New-Item -ItemType Directory $runtime | Out-Null
    $owned = $true
    $env:OPENCLAW_PROFILE = 'windows-upgrade-build'
    $env:CI = '1'
    $env:NO_COLOR = '1'
    SourceIdentity 'before-build'
    $installer = Join-Path $Source 'scripts/install.ps1'
    Require 'private-node' (Run 'private-node' 'powershell.exe' @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Quote $installer),'-NodeOnly','-NodePrefix',(Quote $nodePrefix),'-NodeVersion','24.22.1') 300)
    $nodeExe = Join-Path $nodePrefix 'node.exe'
    $env:PATH = "$nodePrefix;$(Join-Path $env:APPDATA 'npm');$originalPath"
    if ((& $nodeExe --version) -cne 'v24.22.1') { throw 'Wrong private Node version' }
    Require 'source-install' (Run 'source-install' 'powershell.exe' @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Quote $installer),'-InstallMethod','git','-GitDir',(Quote $Source),'-NoGitUpdate','-NoOnboard') 3000)
    SourceIdentity 'after-build'
    $build = Get-Content -LiteralPath (Join-Path $Source 'dist/build-info.json') -Raw | ConvertFrom-Json
    if ($build.commit -cne $Head -or -not $build.buildId) { throw 'Source build identity differs' }
    Push-Location $Source
    try { Require 'package' (Run 'package' $nodeExe @('scripts/package-openclaw-for-docker.mjs','--skip-build','--allow-unreleased-changelog','--output-dir',(Quote $Output),'--output-name','openclaw-native.tgz') 1200) } finally { Pop-Location }
    SourceIdentity 'after-package'
    $tarball = Join-Path $Output 'openclaw-native.tgz'
    $hash = Hash $tarball
    $record = @{route='task-owned-native-self-build';sourceSha=$Head;sourceTree=$Tree;controller=$Controller;runId=$RunId;runAttempt=$Attempt;packageSha256=$hash;packageBytes=(Get-Item $tarball).Length;build=$build;sizeBudgetException=$true;sizeBudgetPolicy='Task-scoped native qualification only; installed-entry and package-size budgets are not admission gates. No repository-wide budget changed.'}
    [IO.File]::WriteAllText((Join-Path $Output 'native-package.json'),($record | ConvertTo-Json -Depth 12),$utf8)
    Save 'native-package.json' ($record | ConvertTo-Json -Depth 12)
    $exitCode = 0
} catch { Save 'failure.txt' ($_ | Out-String); Step "FAILED $_" } finally {
    if ($owned) {
        if (Test-Path $buildState) { try { Copy-Item -LiteralPath (Join-Path $buildState 'logs') -Destination (Join-Path $Evidence 'build-logs') -Recurse -ErrorAction SilentlyContinue } catch {} }
        foreach ($proc in @(Processes)) { & taskkill.exe /PID $proc.ProcessId /T /F 2>&1 | Out-Host }
        Start-Sleep -Seconds 3
        foreach ($path in @($runtime,$buildState)) { try { if (Test-Path $path) { Remove-Item -LiteralPath $path -Recurse -Force } } catch { Save 'cleanup-error.txt' ($_ | Out-String) } }
    }
    Restore-NativeProofPath $pathSnapshot
    $env:PATH = $originalPath
    $clean = @{owned=$owned;processCount=@(Processes).Count;runtimePresent=(Test-Path $runtime);buildProfilePresent=(Test-Path $buildState);pathRestored=(Test-NativeProofPath $pathSnapshot);tempUnchanged=($env:TMP -eq $originalTmp -and $env:TEMP -eq $originalTemp)}
    $clean.passed = $owned -and $clean.processCount -eq 0 -and -not $clean.runtimePresent -and -not $clean.buildProfilePresent -and $clean.pathRestored -and $clean.tempUnchanged
    Save 'cleanup.json' ($clean | ConvertTo-Json)
    if (-not $clean.passed) { $exitCode = 4 }
    Step "EXIT code=$exitCode cleanup=$($clean.passed)"
}
exit $exitCode

param(
    [Parameter(Mandatory=$true)][ValidateSet('2026.9.37','2026.10.35','2026.12.7')][string]$Baseline,
    [Parameter(Mandatory=$true)][string]$CandidateInput,
    [Parameter(Mandatory=$true)][string]$Installer,
    [Parameter(Mandatory=$true)][string]$PackageIdentityTool,
    [Parameter(Mandatory=$true)][string]$Evidence,
    [switch]$CleanupOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-proof-environment.ps1')
$pathSnapshot = Read-NativeProofPath
$utf8 = New-Object Text.UTF8Encoding($false)
$profile = 'windows-upgrade-' + $Baseline.Replace('.','-')
$root = Join-Path $env:USERPROFILE "native-old-updater-$Baseline"
$state = Join-Path $env:USERPROFILE ".openclaw-$profile"
$buildState = Join-Path $env:USERPROFILE '.openclaw-windows-upgrade-build'
$defaultState = Join-Path $env:USERPROFILE '.openclaw'
$prefix = Join-Path $root 'prefix'
$nodePrefix = Join-Path $root 'node'
$cli = Join-Path $prefix 'openclaw.cmd'
$packageRoot = Join-Path $prefix 'node_modules\openclaw'
$workspace = Join-Path $root 'workspace'
$taskName = "OpenClaw Gateway ($profile)"
$port = 19437
$token = "native-upgrade-fixture-$Baseline-token"
$marker = "native-upgrade-preserved-$Baseline"
$sessionKey = 'agent:main:native-upgrade'
$originalPath = $env:PATH
$originalTmp = $env:TMP
$originalTemp = $env:TEMP
$owned = $false
$exitCode = 3
$phase = 'preflight'
$fixtureWatch = [Diagnostics.Stopwatch]::StartNew()
$assertions = [ordered]@{}
$result = [ordered]@{status='failed';baseline=$Baseline;upgradePassedBeforeDoctor=$false;assertions=$assertions}
New-Item -ItemType Directory -Force $Evidence | Out-Null

function Step([string]$message) { Write-Host ("PROOF " + [DateTime]::UtcNow.ToString('o') + " " + $message) }
function Save([string]$name,[string]$text) { [IO.File]::WriteAllText((Join-Path $Evidence $name),$text,$utf8) }
function Hash([string]$path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Quote([string]$value) { '"' + $value.Replace('"','\"') + '"' }
function Require([bool]$ok,[string]$message) { if (-not $ok) { throw $message } }
function Assert([string]$name,[bool]$passed,[string]$detail) {
    $script:assertions[$name] = @{passed=$passed;detail=$detail}
    Save 'assertions.json' ($script:assertions | ConvertTo-Json -Depth 10)
    Step "ASSERT $name passed=$passed $detail"
    Require $passed $name
}
function NativeTask {
    try { $service = New-Object -ComObject Schedule.Service; $service.Connect(); $service.GetFolder('\').GetTask($taskName) } catch { $null }
}
function Listeners { @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) }
function OwnedProcesses {
    @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessId -ne $PID -and $_.CommandLine -and
        ($_.CommandLine.IndexOf($root,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($state,[StringComparison]::OrdinalIgnoreCase) -ge 0)
    })
}
function Run([string]$label,[string]$file,[string[]]$arguments,[int]$seconds=180) {
    Require (($fixtureWatch.Elapsed.TotalSeconds + $seconds) -lt 3480) "Insufficient remaining fixture budget for $label plus cleanup"
    Step "RUN $label"
    Save 'phase.json' (@{phase=$script:phase;command=$label;boundSeconds=$seconds} | ConvertTo-Json)
    $stdout = Join-Path $Evidence "$label.stdout.txt"
    $stderr = Join-Path $Evidence "$label.stderr.txt"
    $p = Start-Process -FilePath $file -ArgumentList ($arguments -join ' ') -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $null = $p.Handle
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $next = 60
    while (-not $p.HasExited) {
        if ($watch.Elapsed.TotalSeconds -ge $seconds) {
            & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Host
            Save "$label.result.json" (@{timedOut=$true;boundSeconds=$seconds} | ConvertTo-Json)
            throw "$label exceeded its $seconds second bound"
        }
        if ($watch.Elapsed.TotalSeconds -ge $next) { Step "PROGRESS $label seconds=$([int]$watch.Elapsed.TotalSeconds)"; $next += 60 }
        Start-Sleep -Seconds 1
        $p.Refresh()
    }
    $p.WaitForExit()
    $code = $p.ExitCode
    Save "$label.result.json" (@{exitCode=$code;seconds=$watch.Elapsed.TotalSeconds;boundSeconds=$seconds} | ConvertTo-Json)
    Step "EXIT $label code=$code seconds=$([int]$watch.Elapsed.TotalSeconds)"
    return $code
}
function Cmd([string]$label,[string]$file,[string[]]$arguments,[int]$seconds=180) {
    $command = (Quote $file) + ' ' + (($arguments | ForEach-Object { Quote $_ }) -join ' ')
    Run $label $env:ComSpec @('/d','/s','/c',('"' + $command + '"')) $seconds
}
function Invoke-InstalledCli([string]$label,[string[]]$arguments,[int]$seconds=180) { Cmd $label $cli (@('--profile',$env:OPENCLAW_PROFILE) + $arguments) $seconds }
function Json([string]$label) {
    $raw = [IO.File]::ReadAllText((Join-Path $Evidence "$label.stdout.txt")).Trim()
    try { return ($raw | ConvertFrom-Json) } catch {}
    $start = $raw.IndexOf('{')
    Require ($start -ge 0) "$label has no JSON result"
    return ($raw.Substring($start) | ConvertFrom-Json)
}
function Rpc([string]$label,[string]$method,[hashtable]$params) {
    $payload = $params | ConvertTo-Json -Depth 8 -Compress
    Require ((Invoke-InstalledCli $label @('gateway','call',$method,'--url',"ws://127.0.0.1:$port",'--token',$token,'--params',$payload,'--json','--timeout','10000')) -eq 0) "$label RPC failed"
    Json $label
}
function Capture([string]$label) {
    $task = NativeTask
    if ($task) { Save "$label.task.xml" ([string]$task.Xml) }
    foreach ($file in @('gateway.cmd','git-install\releases\.trial','git-install\launcher.log')) {
        $path = Join-Path $state $file
        if (Test-Path -LiteralPath $path -PathType Leaf) { Copy-Item -LiteralPath $path -Destination (Join-Path $Evidence "$label.$([IO.Path]::GetFileName($file)).txt") }
    }
    if (Test-Path -LiteralPath (Join-Path $state 'logs')) { Copy-Item -LiteralPath (Join-Path $state 'logs') -Destination (Join-Path $Evidence "$label.logs") -Recurse -Force }
    Save "$label.native.json" (@{task=@{exists=($null -ne $task);enabled=$(if ($task) {$task.Enabled});state=$(if ($task) {$task.State});lastResult=$(if ($task) {$task.LastTaskResult})};listeners=@(Listeners);processes=@(OwnedProcesses | Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine)} | ConvertTo-Json -Depth 8)
}
function Payload([string]$label,[string]$mode,[string]$pkg,[string]$tarball,[string]$commit,[string]$artifacts) {
    New-Item -ItemType Directory -Force $artifacts | Out-Null
    $variables = @{OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT=$artifacts;OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT=$root;OPENCLAW_DOCKER_E2E_SELECTED_SHA=$commit}
    $previous = @{}
    try {
        foreach ($name in $variables.Keys) {
            $previous[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
            [Environment]::SetEnvironmentVariable($name,$variables[$name],'Process')
        }
        Run $label $nodeExe @((Quote $PackageIdentityTool),$mode,(Quote $pkg),(Quote $tarball)) 180
    } finally {
        foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
    }
}
function ArchiveIdentity([string]$label,[string]$tarball,[string]$commit) {
    $artifacts = Join-Path $Evidence "$label-payload"
    Require ((Payload "$label-archive-payload" 'candidate' $packageRoot $tarball $commit $artifacts) -eq 0) "$label archive inspection failed"
    $expected = Get-Content -LiteralPath (Join-Path $artifacts 'candidate-package-identity.json') -Raw | ConvertFrom-Json
    $identity = @{version=$expected.version;commit=$expected.buildInfo.commit;buildId=$expected.buildInfo.buildId;tarballSha256=$expected.sha256;tarball=$tarball;artifacts=$artifacts}
    Require ($identity.buildId -and $identity.commit -ceq $commit) "$label package/build identity missing"
    Save "$label.identity.json" ($identity | ConvertTo-Json -Depth 6)
    return $identity
}
function PackageMatches([string]$label,[string]$pkg,$identity) {
    $mode = if ($pkg.StartsWith((Join-Path $state 'git-install\releases\'),[StringComparison]::OrdinalIgnoreCase)) { 'installed-resident' } else { 'installed' }
    $code = Payload "$label-installed-payload" $mode $pkg $identity.tarball $identity.commit $identity.artifacts
    if ($code -eq 0) { Copy-Item -LiteralPath (Join-Path $identity.artifacts 'installed-package-identity.json') -Destination (Join-Path $Evidence "$label.installed-payload.json") }
    return $code -eq 0
}
function ServingPackage($proc) {
    foreach ($match in [regex]::Matches($proc.CommandLine,'(?:"([^"]+)"|(\S+))')) {
        $path = if ($match.Groups[1].Success) { $match.Groups[1].Value } else { $match.Groups[2].Value }
        if ($path -notmatch '\.(mjs|js)$' -or -not [IO.Path]::IsPathRooted($path) -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        $dir = Split-Path -Parent $path
        while ($dir -and ($dir.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or $dir.StartsWith($state,[StringComparison]::OrdinalIgnoreCase))) {
            $packageJson = Join-Path $dir 'package.json'
            if (Test-Path -LiteralPath $packageJson) {
                $meta = Get-Content -LiteralPath $packageJson -Raw | ConvertFrom-Json
                if ($meta.name -ceq 'openclaw') { return $dir }
            }
            $dir = Split-Path -Parent $dir
        }
    }
    throw 'Owned listener has no attributable installed package entry'
}
function Healthy([string]$label,$identity) {
    Require ((Invoke-InstalledCli "$label-status" @('gateway','status','--json','--timeout','10000')) -eq 0) "$label gateway status failed"
    $status = Json "$label-status"
    Assert "$label.rpc" ($status.rpc.ok -eq $true -and $status.rpc.server.version -ceq $identity.version -and $status.rpc.server.buildId -ceq $identity.buildId) "authenticated exact buildId=$($identity.buildId)"
    $task = NativeTask
    Assert "$label.task" ($null -ne $task -and $task.Enabled -and $task.Definition.Settings.Enabled -and $task.State -eq 4 -and $task.Xml -match '<LogonType>S4U</LogonType>') 'native S4U task enabled and running'
    $listeners = @(Listeners)
    Require ($listeners.Count -eq 1) "$label must have one distinct listener owner"
    $proc = @(OwnedProcesses | Where-Object { $_.ProcessId -eq $listeners[0] })
    Assert "$label.listenerOwned" ($proc.Count -eq 1 -and $proc[0].ExecutablePath -ieq (Join-Path $nodePrefix 'node.exe')) "pid=$($listeners[0])"
    $servingRoot = ServingPackage $proc[0]
    Assert "$label.packageBytes" (PackageMatches $label $servingRoot $identity) "servingRoot=$servingRoot tarballSha256=$($identity.tarballSha256)"
    foreach ($route in @('healthz','readyz')) {
        $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/$route" -Headers @{Authorization="Bearer $token"} -TimeoutSec 10
        $body = $response.Content | ConvertFrom-Json
        Save "$label.$route.json" $response.Content
        Assert "$label.$route" ($response.StatusCode -eq 200 -and ($body.ok -eq $true -or $body.ready -eq $true)) 'HTTP probe is ready'
    }
    Capture $label
    return @{pid=[int]$listeners[0];creationDate=[string]$proc[0].CreationDate;packageRoot=$servingRoot;buildId=$status.rpc.server.buildId}
}
function Preserved([string]$label) {
    $history = Rpc "$label-history" 'chat.history' @{sessionKey=$sessionKey;agentId='main';limit=20}
    Assert "$label.session" ($history.sessionId -ceq $script:seedSessionId -and ($history.messages | ConvertTo-Json -Depth 30 -Compress).Contains($marker)) 'same session ID and baseline-injected transcript marker'
    $file = Rpc "$label-workspace" 'agents.files.get' @{agentId='main';name='USER.md'}
    Assert "$label.workspace" ($file.file.content -ceq $marker -and (Hash (Join-Path $workspace 'USER.md')) -ceq $script:workspaceHash) 'baseline-authored workspace bytes'
    Require ((Invoke-InstalledCli "$label-config" @('config','get','gateway','--json')) -eq 0) 'config readback failed'
    $config = Json "$label-config"
    $storedConfig = Get-Content -LiteralPath (Join-Path $state 'openclaw.json') -Raw | ConvertFrom-Json
    Assert "$label.config" ($config.mode -ceq 'local' -and $config.bind -ceq 'loopback' -and $config.port -eq $port -and $config.auth.mode -ceq 'token' -and $storedConfig.gateway.auth.token -ceq $token) 'gateway settings and stored authentication token preserved; display output remains redacted'
}

function Cleanup {
    try {
        $task = NativeTask
        if ($task) {
            try { $task.Enabled = $false; $task.Stop(0) } catch { Save 'task-stop-error.txt' ($_ | Out-String) }
            $service = New-Object -ComObject Schedule.Service
            $service.Connect()
            $service.GetFolder('\').DeleteTask($taskName,0)
        }
    } catch { Save 'task-cleanup-error.txt' ($_ | Out-String) }
    foreach ($proc in @(OwnedProcesses)) {
        try { & taskkill.exe /PID $proc.ProcessId /T /F 2>&1 | Out-Host } catch { Save "kill-$($proc.ProcessId)-error.txt" ($_ | Out-String) }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while (@(OwnedProcesses).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Seconds 1 }
    foreach ($path in @($state,$buildState,$defaultState,$root)) {
        try { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force } } catch { Save "cleanup-$([IO.Path]::GetFileName($path)).txt" ($_ | Out-String) }
    }
}
if ($CleanupOnly) {
    $ownershipPath = Join-Path $Evidence 'ownership.json'
    if (-not (Test-Path -LiteralPath $ownershipPath)) { exit 0 }
    $ownership = Get-Content -LiteralPath $ownershipPath -Raw | ConvertFrom-Json
    Require ($ownership.root -ceq $root -and $ownership.state -ceq $state -and $ownership.taskName -ceq $taskName) 'Cleanup ownership differs'
    if (Test-Path (Join-Path $Evidence 'cleanup.json')) {
        $prior = Get-Content -LiteralPath (Join-Path $Evidence 'cleanup.json') -Raw | ConvertFrom-Json
        if ($prior.passed -eq $true) { exit 0 }
    }
    try { Capture 'interrupt' } catch { Save 'interrupt-capture-error.txt' ($_ | Out-String) }
    Cleanup
    $clean = -not (NativeTask) -and @(OwnedProcesses).Count -eq 0 -and @(Listeners).Count -eq 0 -and -not (Test-Path $state) -and -not (Test-Path $buildState) -and -not (Test-Path $defaultState) -and -not (Test-Path $root)
    Save 'emergency-cleanup.json' (@{passed=$clean;productOutcomeUnchanged=$true} | ConvertTo-Json)
    if (-not $clean) { exit 4 }
    exit 0
}

try {
    foreach ($helper in @('Step','Save','Hash','Quote','Require','Assert','NativeTask','Listeners','OwnedProcesses','Run','Cmd','Invoke-InstalledCli','Json','Rpc','Capture','Payload','ArchiveIdentity','PackageMatches','ServingPackage','Healthy','Preserved','Cleanup')) {
        if ((Get-Command $helper).CommandType -ne 'Function') { throw "Harness helper is shadowed: $helper" }
    }
    $inputRecord = Get-Content -LiteralPath $CandidateInput -Raw | ConvertFrom-Json
    $pins = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows-old-updater-baselines.json') -Raw | ConvertFrom-Json
    $pin = $pins.$Baseline
    Require ($inputRecord.head -cmatch '^[0-9a-f]{40}$' -and $inputRecord.candidate.packageSourceSha -ceq $inputRecord.head -and $inputRecord.binding.sourceSha -ceq $inputRecord.head -and $inputRecord.candidate.sha256 -ceq $inputRecord.binding.packageSha256) 'Missing self-built package binding'
    Require ($inputRecord.binding.route -ceq 'task-owned-native-self-build' -and $inputRecord.binding.sizeBudgetException -eq $true) 'Wrong proof route'
    $result.head = $inputRecord.head
    $result.binding = $inputRecord.binding
    $os = Get-CimInstance Win32_OperatingSystem
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    Require ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and $os.BuildNumber -eq '26100' -and $os.Caption -like '*Windows Server 2025*') 'Expected elevated native Windows Server 2025'
    Require (-not (Test-Path $root) -and -not (Test-Path $state) -and -not (Test-Path $buildState) -and -not (Test-Path $defaultState) -and -not (NativeTask) -and @(Listeners).Count -eq 0) 'Proof root, task, profile or port already occupied'
    New-Item -ItemType Directory -Path $root | Out-Null
    $owned = $true
    Save 'ownership.json' (@{root=$root;state=$state;taskName=$taskName;baseline=$Baseline} | ConvertTo-Json)
    $env:OPENCLAW_PROFILE = 'windows-upgrade-build'
    $env:CI = '1'
    $env:NO_COLOR = '1'
    $phase = 'prepare-runtime-and-packages'
    Require ((Run 'private-node' 'powershell.exe' @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Quote $Installer),'-NodeOnly','-NodePrefix',(Quote $nodePrefix),'-NodeVersion','24.22.1') 300) -eq 0) 'Private Node installation failed'
    $env:PATH = "$prefix;$nodePrefix;$originalPath"
    $env:npm_config_prefix = $prefix
    $nodeExe = Join-Path $nodePrefix 'node.exe'
    $npm = Join-Path $nodePrefix 'npm.cmd'
    Require ((& $nodeExe --version) -ceq 'v24.22.1') 'Wrong private Node version'
    Require ((& $nodeExe -p "require('os').homedir()") -ieq $env:USERPROFILE) 'Node native home differs'
    Require ((& $nodeExe -p "require('os').userInfo().homedir") -ieq $env:USERPROFILE) 'Native account home differs'
    Require ((Cmd 'npm-root' $npm @('root','-g')) -eq 0) 'npm root failed'
    Require ([IO.File]::ReadAllText((Join-Path $Evidence 'npm-root.stdout.txt')).Trim() -ieq (Join-Path $prefix 'node_modules')) 'npm root -g differs from independent prefix'
    $latest = Invoke-RestMethod -Uri 'https://registry.npmjs.org/openclaw/latest' -TimeoutSec 30
    Save 'latest.json' (@{version=$latest.version;integrity=$latest.dist.integrity} | ConvertTo-Json)
    Require ($latest.version -ceq '2026.12.7') 'Stable moved; review baseline matrix instead of silently testing a stale latest'
    $registry = Invoke-RestMethod -Uri "https://registry.npmjs.org/openclaw/$Baseline" -TimeoutSec 30
    $url = "https://registry.npmjs.org/openclaw/-/openclaw-$Baseline.tgz"
    Require ($registry.name -ceq 'openclaw' -and $registry.version -ceq $Baseline -and $registry.dist.tarball -ceq $url -and $registry.dist.integrity -ceq $pin.integrity) 'Published baseline metadata differs'
    Save 'baseline.registry.json' ($registry | ConvertTo-Json -Depth 30)
    $baselineTarball = Join-Path $root 'baseline.tgz'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $baselineTarball -MaximumRedirection 0 -TimeoutSec 120
    Require ((Hash $baselineTarball) -ceq $pin.sha256) 'Baseline archive bytes differ'
    $baselineIdentity = ArchiveIdentity 'baseline' $baselineTarball $pin.commit
    Require ($baselineIdentity.version -ceq $Baseline -and $baselineIdentity.commit -ceq $pin.commit -and $baselineIdentity.buildId -ceq $pin.buildId) 'Published baseline build identity differs'
    $candidateTarball = Join-Path $root 'candidate.tgz'
    Copy-Item -LiteralPath $inputRecord.tarball -Destination $candidateTarball
    Require ((Hash $candidateTarball) -ceq $inputRecord.binding.packageSha256) 'Candidate tarball hash differs'
    $candidateIdentity = ArchiveIdentity 'candidate' $candidateTarball $inputRecord.head
    Require ($candidateIdentity.commit -ceq $inputRecord.head -and $candidateIdentity.version -ceq $inputRecord.candidate.version) 'Candidate build is not the final head'
    $result.candidate = $candidateIdentity
    Require ((Cmd 'baseline-install' $npm @('install','--global','--prefix',$prefix,$baselineTarball,'--no-audit','--no-fund') 900) -eq 0) 'Baseline npm installation failed'
    Assert 'baseline.installedBytes' (PackageMatches 'baseline-install' $packageRoot $baselineIdentity) 'installed baseline package, entry and build bytes equal the registry archive'
    Require ((Get-Command openclaw.cmd).Source -ieq $cli -and (Get-Command npm.cmd).Source -ieq $npm) 'PATH does not select the independent prefix and private npm'
    Require ((Invoke-InstalledCli 'baseline-version' @('--version')) -eq 0) 'Baseline CLI failed'
    Require ([IO.File]::ReadAllText((Join-Path $Evidence 'baseline-version.stdout.txt')) -match [regex]::Escape($Baseline)) 'Baseline CLI version differs'
    Require (-not (Test-Path $state)) 'Build preparation contaminated the proof profile'
    $env:OPENCLAW_PROFILE = $profile
    $phase = 'baseline-service-and-seed'
    $seed = @{gateway=@{mode='local';port=$port;bind='loopback';auth=@{mode='token';token=$token}};agents=@{defaults=@{workspace=$workspace}};logging=@{file=(Join-Path $state 'logs\gateway.log')}}
    $seedPath = Join-Path $root 'seed.json'
    [IO.File]::WriteAllText($seedPath,($seed | ConvertTo-Json -Depth 8),$utf8)
    Require ((Invoke-InstalledCli 'seed-config' @('config','patch','--file',$seedPath)) -eq 0) 'Baseline config API failed'
    Require (Test-Path (Join-Path $state 'openclaw.json')) 'Baseline config was not written to the selected canonical profile'
    Require ((Invoke-InstalledCli 'baseline-install-service' @('gateway','install','--force','--port',"$port")) -eq 0) 'Baseline service installation failed'
    $task = NativeTask
    Require ($null -ne $task) 'Baseline did not create its native task'
    Capture 'baseline-generated-service'
    if ($task.Xml -notmatch '<LogonType>S4U</LogonType>') {
        Require ((Invoke-InstalledCli 'baseline-stop-for-s4u' @('gateway','stop','--force')) -eq 0) 'Cannot stop baseline for S4U fixture preparation'
        $stoppedBy = [DateTime]::UtcNow.AddSeconds(30)
        while (@(Listeners).Count -gt 0 -and [DateTime]::UtcNow -lt $stoppedBy) { Start-Sleep -Seconds 1 }
        Require (@(Listeners).Count -eq 0) 'Interactive baseline listener did not stop before S4U preparation'
        $task = NativeTask
        Require ($task.State -ne 4) 'Baseline task is still running before S4U registration'
        $definition = $task.Definition
        $actions = [string]$definition.Actions.XmlText
        $definition.Principal.UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        $definition.Principal.LogonType = 2
        $definition.Settings.Enabled = $true
        $service = New-Object -ComObject Schedule.Service
        $service.Connect()
        $null = $service.GetFolder('\').RegisterTaskDefinition($taskName,$definition,6,$definition.Principal.UserId,$null,2)
        $prepared = NativeTask
        Assert 'baseline.s4uActionPreserved' ([string]$prepared.Definition.Actions.XmlText -ceq $actions) 'Native S4U fixture preparation preserved the published task action'
    }
    Require ((Invoke-InstalledCli 'baseline-start-service' @('gateway','start')) -eq 0) 'Baseline service start failed'
    $deadline = [DateTime]::UtcNow.AddSeconds(180)
    do {
        $code = Invoke-InstalledCli 'baseline-wait' @('gateway','status','--json','--timeout','10000') 30
        if ($code -eq 0) { $status = Json 'baseline-wait'; if ($status.rpc.ok -and $status.rpc.server.buildId -ceq $baselineIdentity.buildId) {
            try {
                $ready = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/readyz" -Headers @{Authorization="Bearer $token"} -TimeoutSec 10
                if ($ready.StatusCode -eq 200 -and ($ready.Content | ConvertFrom-Json).ready -eq $true) { break }
            } catch {}
        } }
        Start-Sleep -Seconds 2
    } while ([DateTime]::UtcNow -lt $deadline)
    $before = Healthy 'baseline' $baselineIdentity
    $created = Rpc 'seed-session' 'sessions.create' @{key=$sessionKey;agentId='main';label=$marker}
    Require ($created.ok -eq $true -and $created.sessionId -and $created.key -ceq $sessionKey -and $created.runStarted -eq $false) 'Baseline session API did not create an idle durable session'
    $script:seedSessionId = $created.sessionId
    $injected = Rpc 'seed-transcript' 'chat.inject' @{sessionKey=$sessionKey;agentId='main';message=$marker}
    Require ($injected.ok -eq $true -and $injected.messageId) 'Baseline transcript API failed'
    $null = Rpc 'seed-workspace' 'agents.files.set' @{agentId='main';name='USER.md';content=$marker}
    $script:workspaceHash = Hash (Join-Path $workspace 'USER.md')
    Preserved 'baseline'
    Assert 'baseline.driverUnmodified' (PackageMatches 'baseline-driver' $packageRoot $baselineIdentity) 'real prefix/openclaw.cmd invokes unchanged published package immediately before update'
    $phase = 'published-updater'
    $updateCode = Invoke-InstalledCli 'update' @('update','--channel','stable','--tag',$candidateTarball,'--yes','--json') 1800
    Assert 'upgrade.exitZero' ($updateCode -eq 0) "exit=$updateCode"
    $update = Json 'update'
    $run = if ($update.run) { $update.run } else { $update }
    Assert 'upgrade.terminalSuccess' (($update.status -ceq 'ok' -or $update.status -ceq 'succeeded') -and $run.status -ceq 'succeeded' -and $run.runId) 'terminal success from the actual baseline updater, never skipped/running/rollback'
    Assert 'upgrade.recordedReadiness' ($run.verification.serviceRunning -eq $true -and $run.verification.versionMatch -eq $true -and $run.verification.coreReady -eq $true) 'updater recorded its serving core readiness'
    Require ((Hash $candidateTarball) -ceq $candidateIdentity.tarballSha256) 'Candidate tarball changed during upgrade'
    $phase = 'upgrade-assertions-before-doctor'
    $after = Healthy 'upgrade' $candidateIdentity
    Assert 'upgrade.newListener' ($after.pid -ne $before.pid -and $after.creationDate -ne $before.creationDate) "baselinePid=$($before.pid) candidatePid=$($after.pid)"
    Preserved 'upgrade'
    $result.before = $before
    $result.after = $after
    $result.upgradePassedBeforeDoctor = $true
    $result.status = 'upgrade-passed'
    Save 'upgrade-passed-before-doctor.json' ($result | ConvertTo-Json -Depth 12)
    $phase = 'candidate-doctor'
    $doctorEntry = Join-Path $after.packageRoot 'openclaw.mjs'
    $doctorCode = Run 'doctor' $nodeExe @((Quote $doctorEntry),'--profile',$profile,'doctor','--fix','--non-interactive') 360
    Assert 'doctor.exitZero' ($doctorCode -eq 0) "exit=$doctorCode boundSeconds=360"
    $null = Healthy 'doctor' $candidateIdentity
    Preserved 'doctor'
    $result.status = 'passed'
    $exitCode = 0
} catch {
    $result.status = 'failed'
    $result.error = $_.Exception.Message
    $result.failedPhase = $phase
    Save 'failure.txt' ($_ | Out-String)
    Step "FAILED phase=$phase $($_.Exception.Message)"
} finally {
    if ($owned) {
        try { Capture 'terminal' } catch { Save 'capture-error.txt' ($_ | Out-String) }
        Cleanup
    }
    Restore-NativeProofPath $pathSnapshot
    $env:PATH = $originalPath
    $clean = @{taskPresent=($null -ne (NativeTask));processCount=@(OwnedProcesses).Count;listenerCount=@(Listeners).Count;profilePresent=(Test-Path $state);buildProfilePresent=(Test-Path $buildState);defaultProfilePresent=(Test-Path $defaultState);rootPresent=(Test-Path $root);pathUnchanged=(Test-NativeProofPath $pathSnapshot);tempUnchanged=($env:TMP -eq $originalTmp -and $env:TEMP -eq $originalTemp)}
    $clean.passed = $owned -and -not $clean.taskPresent -and $clean.processCount -eq 0 -and $clean.listenerCount -eq 0 -and -not $clean.profilePresent -and -not $clean.buildProfilePresent -and -not $clean.defaultProfilePresent -and -not $clean.rootPresent -and $clean.pathUnchanged -and $clean.tempUnchanged
    $result.cleanup = $clean
    if (-not $clean.passed) { $result.status = 'failed'; $exitCode = 4 }
    Save 'cleanup.json' ($clean | ConvertTo-Json)
    Save 'result.json' ($result | ConvertTo-Json -Depth 12)
    Step "RESULT status=$($result.status) exit=$exitCode cleanup=$($clean.passed)"
}
exit $exitCode

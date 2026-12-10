param(
    [Parameter(Mandatory=$true)][ValidateSet('head')][string]$ProofCase,
    [Parameter(Mandatory=$true)][string]$CandidateTarball,
    [Parameter(Mandatory=$true)][string]$CandidateSha256,
    [switch]$DiagnosticOnly
)
$ErrorActionPreference = 'Stop'
Write-Output ('HARNESS-ENTRY ' + [DateTime]::UtcNow.ToString('o') + ' powershell=' + $PSVersionTable.PSVersion)
foreach ($requiredCommand in @('Get-FileHash','Compress-Archive')) {
    $resolvedCommand = Get-Command $requiredCommand -ErrorAction Stop
    Write-Output ("HARNESS-COMMAND " + $requiredCommand + " module=" + $resolvedCommand.ModuleName)
}
. (Join-Path $PSScriptRoot 'windows-proof-environment.ps1')
$pathSnapshot = Read-NativeProofPath
$fixtureWatch = [Diagnostics.Stopwatch]::StartNew()
$owned = $false
$manifest = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'doctor-root-refresh-proof-inputs.json') -Raw | ConvertFrom-Json).$ProofCase
$head = $manifest.head
$tree = $manifest.tree
$profile = 'windows-root-refresh-proof'
$root = Join-Path $env:USERPROFILE 'doctor-root-refresh-proof'
$source = Join-Path $root 'source'
$state = Join-Path $env:USERPROFILE ".openclaw-$profile"
$buildState = Join-Path $env:USERPROFILE ".openclaw-$profile-build"
$taskName = "OpenClaw Gateway ($profile)"
$port = 19437
$originalPath = $env:PATH
$originalTmp = $env:TMP
$originalTemp = $env:TEMP
$exitCode = 3
$assertions = [ordered]@{}
$doctorObserved = $false
$bootSeen = $false
$bootPids = ''
$bootWait = $null
$lastSnapshot = ''
$nodeExe = 'node.exe'
$utf8 = New-Object Text.UTF8Encoding($false)
if (Test-Path -LiteralPath $root) { throw 'Root-refresh runtime already exists' }
New-Item -ItemType Directory $root | Out-Null
function Step([string]$message) { Write-Host ("PROOF " + [DateTime]::UtcNow.ToString('o') + " " + $message) }
function Save([string]$name,[string]$text) { [IO.File]::WriteAllText((Join-Path $root $name),$text,$utf8) }
function Hash([string]$path) { return (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Quote([string]$text) { return '"' + $text + '"' }
function Processes { return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*$root*" -or $_.CommandLine -like "*$state*" }) }
function Listeners { return @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) }
function NativeTask {
    try { $s = New-Object -ComObject Schedule.Service; $s.Connect(); return $s.GetFolder('\').GetTask($taskName) } catch { return $null }
}
function Sample([string]$phase) {
    $task = NativeTask
    $pids = @(Processes | ForEach-Object { $_.ProcessId })
    $listeners = @(Listeners | ForEach-Object { $_.OwningProcess })
    $sample = [ordered]@{phase=$phase;exists=($null -ne $task);enabled=$null;state=$null;pids=($pids -join ',');listeners=($listeners -join ',')}
    if ($task) { $sample.enabled = [bool]$task.Enabled; $sample.state = [int]$task.State }
    if ($phase -eq 'doctor' -and $task -and -not $task.Enabled) { $script:doctorObserved = $true }
    $json = $sample | ConvertTo-Json -Compress
    if ($json -ne $script:lastSnapshot) { Step "SAMPLE $json"; $script:lastSnapshot = $json }
}
function SampleBootUpdater {
    $updaters = @(Processes | Where-Object { $_.CommandLine -match [regex]::Escape($oldPackage) -and $_.CommandLine -match ' update plugins-on-boot ' })
    $pids = ($updaters | ForEach-Object { $_.ProcessId }) -join ','
    if ($pids -ne $script:bootPids) { Step "BOOT-UPDATERS pids=[$pids] seconds=$([int]$script:bootWait.Elapsed.TotalSeconds)"; $script:bootPids = $pids }
    if ($updaters.Count) { $script:bootSeen = $true }
    return $updaters.Count
}
function Run([string]$label,[string]$file,[string[]]$arguments,[int]$seconds = 300,[switch]$observe) {
    $seconds = [Math]::Min($seconds,[int](3300 - $fixtureWatch.Elapsed.TotalSeconds))
    if ($seconds -le 0) { throw "Cumulative root-refresh budget exhausted before $label; cleanup reserved" }
    $stdout = Join-Path $root "$label.stdout.txt"
    $stderr = Join-Path $root "$label.stderr.txt"
    Step "RUN $label :: $file $($arguments -join ' ')"
    $p = Start-Process -FilePath $file -ArgumentList ($arguments -join ' ') -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $null = $p.Handle
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $next = 60
    while (-not $p.HasExited) {
        if ($observe) { Sample $label }
        if ($label -eq 'gateway-install') { $null = SampleBootUpdater }
        if ($timer.Elapsed.TotalSeconds -ge $seconds) {
            & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Host
            throw "Timeout in $label after $seconds seconds"
        }
        if ($timer.Elapsed.TotalSeconds -ge $next) { Step "PROGRESS $label seconds=$([int]$timer.Elapsed.TotalSeconds)"; $next += 60 }
        Start-Sleep -Seconds 2
        $p.Refresh()
    }
    $p.WaitForExit()
    if ($label -eq 'gateway-install') { $null = SampleBootUpdater }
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
function Require([string]$label,[int]$code) { if ($code -ne 0) { throw "$label failed with $code; setup is not a product verdict" } }
function Invoke-ProofCli([string]$label,[string]$pkg,[string[]]$arguments,[int]$seconds=180,[switch]$observe) {
    return Run $label $nodeExe (@((Quote (Join-Path $pkg 'openclaw.mjs')),'--profile',$env:OPENCLAW_PROFILE) + $arguments) $seconds -observe:$observe
}
function Status([string]$label,[string]$pkg) {
    $code = Invoke-ProofCli $label $pkg @('gateway','status','--json','--timeout','10000') 90
    $raw = [IO.File]::ReadAllText((Join-Path $root "$label.stdout.txt"))
    $start = $raw.IndexOf('{')
    if ($start -lt 0) { Step "STATUS-PARSE-FAIL $label exit=$code"; return $null }
    try { return ($raw.Substring($start) | ConvertFrom-Json) } catch { Step "STATUS-PARSE-FAIL $label $_"; return $null }
}
function SourceIdentity([string]$phase) {
    $actualHead = (& git.exe -C $source rev-parse HEAD).Trim()
    $actualTree = (& git.exe -C $source rev-parse 'HEAD^{tree}').Trim()
    $dirty = (& git.exe -C $source status --porcelain --untracked-files=no) -join [Environment]::NewLine
    Step "SOURCE $phase head=$actualHead tree=$actualTree trackedDirty=[$dirty]"
    if ($actualHead -ne $head -or $actualTree -ne $tree -or $dirty) { throw 'Wrong source identity or changed tracked files' }
    foreach ($prop in $manifest.files.PSObject.Properties) {
        $path = Join-Path $source $prop.Name
        $hash = Hash $path
        Step "SOURCE-HASH $phase path=$($prop.Name) sha256=$hash blob=$($prop.Value.blob)"
        if ($hash -ne $prop.Value.sha256) { throw "Source hash mismatch $($prop.Name)" }
    }
}
function PackageIdentity([string]$label,[string]$pkg) {
    $build = Get-Content -Raw (Join-Path $pkg 'dist\build-info.json') | ConvertFrom-Json
    Step "BUILD $label $($build | ConvertTo-Json -Compress)"
    Step "ENTRY-HASH $label $(Hash (Join-Path $pkg 'dist\entry.js'))"
    Require "version-$label" (Invoke-ProofCli "version-$label" $pkg @('--version'))
    $version = [IO.File]::ReadAllText((Join-Path $root "version-$label.stdout.txt"))
    if ($build.commit -ne $head -or $version -notmatch [regex]::Escape($head.Substring(0,7))) { throw "Build identity differs in $label" }
    if ($pkg -ne $source -and ((Test-Path (Join-Path $pkg '.git')) -or (Test-Path (Join-Path $pkg 'src\index.ts')))) { throw "Root target is a source checkout: $pkg" }
    return $build
}
function Capture([string]$phase) {
    foreach ($log in @(Get-ChildItem -LiteralPath (Join-Path $state 'tmp\openclaw') -Filter '*.log' -File -ErrorAction SilentlyContinue)) {
        Save "$phase.$($log.Name).txt" ([IO.File]::ReadAllText($log.FullName))
    }
    Sample $phase
    $task = NativeTask
    if ($task) {
        Step "COM $phase enabled=$($task.Enabled) settingsEnabled=$($task.Definition.Settings.Enabled) state=$($task.State) lastResult=$($task.LastTaskResult)"
        $xml = [string]$task.Xml
        Save "$phase.task.xml" $xml
        Step "XML-BEGIN $phase"; Write-Host $xml; Step "XML-END $phase"
    } else { Step "COM $phase missing" }
    $launcher = Join-Path $state 'gateway.cmd'
    if (Test-Path $launcher) {
        $body = [IO.File]::ReadAllText($launcher)
        Save "$phase.gateway.cmd" $body
        Step "LAUNCHER-BEGIN $phase sha256=$(Hash $launcher)"; Write-Host $body; Step "LAUNCHER-END $phase"
    }
    foreach ($proc in @(Processes)) { Step ("PROCESS $phase " + ($proc | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress)) }
}
function Assert([string]$name,[bool]$passed,[string]$evidence) {
    $script:assertions[$name] = @{passed=$passed;evidence=$evidence}
    Step "ASSERT $name passed=$passed $evidence"
}
try {
    foreach ($helper in @('Run','Invoke-ProofCli','Status','NativeTask','Sample','SourceIdentity','PackageIdentity','Capture','Assert')) {
        if ((Get-Command $helper).CommandType -ne 'Function') { throw "Harness helper is shadowed: $helper" }
    }
    foreach ($key in @('HOME','OPENCLAW_HOME','OPENCLAW_STATE_DIR','OPENCLAW_CONFIG_PATH','OPENCLAW_WINDOWS_TASK_NAME')) { Remove-Item "Env:$key" -ErrorAction SilentlyContinue }
    $env:OPENCLAW_PROFILE = "$profile-build"
    $env:CI = '1'
    $env:NO_COLOR = '1'
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    Step "ENVIRONMENT elevated=$admin os=$($os.Caption) build=$($os.BuildNumber) cpus=$($cs.NumberOfLogicalProcessors) ram=$($cs.TotalPhysicalMemory) powershell=$($PSVersionTable.PSVersion) buildProfile=$env:OPENCLAW_PROFILE proofProfile=$profile home=$env:USERPROFILE TMP=$env:TMP TEMP=$env:TEMP"
    if (-not $admin -or $os.BuildNumber -ne '26100') { throw 'Expected elevated native Windows Server 2025' }
    if ((NativeTask) -or (Test-Path $state) -or (Test-Path $buildState) -or (Listeners).Count) { throw 'Isolated task/profile/port already occupied' }
    $owned = $true
    Save 'ownership.json' (@{root=$root;head=$head;tree=$tree;state=$state;buildState=$buildState;taskName=$taskName;pathSnapshot=$pathSnapshot} | ConvertTo-Json)
    Require 'git-init' (Run 'git-init' 'git.exe' @('-c','core.autocrlf=false','init',(Quote $source)))
    Require 'git-origin' (Run 'git-origin' 'git.exe' @('-C',(Quote $source),'remote','add','origin','https://github.com/openclaw/openclaw.git'))
    Require 'git-fetch' (Run 'git-fetch' 'git.exe' @('-C',(Quote $source),'fetch','--depth','1','origin',$head) 300)
    Require 'git-checkout' (Run 'git-checkout' 'git.exe' @('-C',(Quote $source),'checkout','--detach',$head) 180)
    SourceIdentity 'before-build'
    $installer = Join-Path $source 'scripts\install.ps1'
    $nodePrefix = Join-Path $root 'node'
    Require 'node-private' (Run 'node-private' 'powershell.exe' @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Quote $installer),'-NodeOnly','-NodePrefix',(Quote $nodePrefix),'-NodeVersion','24.22.1'))
    $nodeExe = Join-Path $nodePrefix 'node.exe'
    $env:PATH = "$nodePrefix;$(Join-Path $env:APPDATA 'npm');$originalPath"
    Step "NODE version=$(& $nodeExe --version) executable=$nodeExe"
    Require 'node-home' (Run 'node-home' $nodeExe @('-p',(Quote "require('os').homedir()")))
    if ([IO.File]::ReadAllText((Join-Path $root 'node-home.stdout.txt')).Trim() -ne $env:USERPROFILE) { throw 'Node native home differs' }
    if ((& $nodeExe --version) -ne 'v24.22.1') { throw 'Wrong Node version' }
    $tarball = (Resolve-Path -LiteralPath $CandidateTarball).Path
    if ($CandidateSha256 -cnotmatch '^[0-9a-f]{64}$' -or (Hash $tarball) -cne $CandidateSha256) { throw 'Candidate package digest differs' }
    Step "PACKAGE sha256=$(Hash $tarball) size=$((Get-Item $tarball).Length)"
    $old = Join-Path $root 'prefix-old'
    $new = Join-Path $root 'prefix-new'
    foreach ($prefix in @($old,$new)) {
        $label = Split-Path $prefix -Leaf
        $cmd = '"{0}" install --global --prefix "{1}" "{2}" --no-audit --no-fund' -f (Join-Path $nodePrefix 'npm.cmd'),$prefix,$tarball
        Require $label (Run $label 'cmd.exe' @('/d','/s','/c',('"' + $cmd + '"')) 900)
    }
    $oldPackage = Join-Path $old 'node_modules\openclaw'
    $newPackage = Join-Path $new 'node_modules\openclaw'
    $oldBuild = PackageIdentity 'old' $oldPackage
    $newBuild = PackageIdentity 'new' $newPackage
    $expectedBuild = $oldBuild.buildId
    if (-not $expectedBuild) { throw 'Missing candidate build ID' }
    if ($oldBuild.buildId -ne $expectedBuild -or $newBuild.buildId -ne $expectedBuild -or (Hash (Join-Path $oldPackage 'dist\entry.js')) -ne (Hash (Join-Path $newPackage 'dist\entry.js'))) { throw 'Independent package roots differ' }
    SourceIdentity 'after-package'
    if (Test-Path $state) { throw 'Build preparation contaminated the proof profile' }
    Step "PROOF-PROFILE-FRESH proofPresent=False buildProfilePresent=$(Test-Path $buildState)"
    $env:OPENCLAW_PROFILE = $profile
    New-Item -ItemType Directory -Force $state | Out-Null
    Save 'profile-config.json' (@{gateway=@{mode='local';port=$port;bind='loopback';auth=@{mode='token';token='doctor-root-refresh-isolated-proof-token'}}} | ConvertTo-Json -Depth 6)
    Copy-Item (Join-Path $root 'profile-config.json') (Join-Path $state 'openclaw.json')
    $bootWait = [Diagnostics.Stopwatch]::StartNew()
    Require 'gateway-install' (Invoke-ProofCli 'gateway-install' $oldPackage @('gateway','install','--force','--port',"$port"))
    $bootDeadline = [Math]::Min(180,[int](3300 - $fixtureWatch.Elapsed.TotalSeconds))
    $afterInstallWait = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        if ($afterInstallWait.Elapsed.TotalSeconds -ge $bootDeadline) { throw 'Normal boot plugin maintenance did not reach the observed terminal state within its remaining budget' }
        $updaterCount = SampleBootUpdater
        if ($bootSeen -and $updaterCount -eq 0) { break }
        Start-Sleep -Seconds 1
    }
    Step "BOOT-UPDATERS-SETTLED seconds=$([int]$bootWait.Elapsed.TotalSeconds)"
    $before = $null
    for ($i=0;$i -lt 8;$i++) {
        $before = Status "before-status-$i" $oldPackage
        if ($before -and $before.rpc.ok -and $before.rpc.server.buildId -eq $expectedBuild) { break }
        Start-Sleep -Seconds 3
    }
    Capture 'before'
    $task = NativeTask
    if (-not $task -or -not $task.Enabled -or $task.State -ne 4 -or -not $before.rpc.ok -or $before.rpc.server.buildId -ne $expectedBuild -or $task.Xml -notmatch '<LogonType>S4U</LogonType>') { throw 'Healthy enabled running S4U exact-build before-state not established' }
    $launcher = Join-Path $state 'gateway.cmd'
    $beforeHash = Hash $launcher
    if ([IO.File]::ReadAllText($launcher) -notmatch [regex]::Escape($oldPackage)) { throw 'Before launcher does not target old package' }
    if ($DiagnosticOnly) {
        $scheduler = New-Object -ComObject Schedule.Service
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        $originalTaskXml = [string]$task.Xml
        $originalLauncherBytes = [IO.File]::ReadAllBytes($launcher)
        $authoredHeap = [regex]::Match([IO.File]::ReadAllText($launcher),'--max-old-space-size=([0-9]+)').Groups[1].Value
        if (-not $authoredHeap -or $authoredHeap -eq '1024') { throw 'Authored heap does not provide the required native contrast' }
        $definition = $task.Definition
        $extra = $definition.Actions.Create(0)
        $extra.Path = $env:ComSpec
        $extra.Arguments = '/d /c exit 0'
        $null = $folder.RegisterTaskDefinition($taskName,$definition,4,$definition.Principal.UserId,$null,2)
        $task = NativeTask
        if ($task.Definition.Actions.Count -ne 2) { throw 'Two-action native fixture was not registered' }
        $beforeXml = [string]$task.Xml
        Capture 'custom-before'
        $doctorCode = Invoke-ProofCli 'doctor-diagnostic' $oldPackage @('doctor','--non-interactive') 360
        Capture 'custom-after-diagnostic'
        $output = [IO.File]::ReadAllText((Join-Path $root 'doctor-diagnostic.stdout.txt')) + [IO.File]::ReadAllText((Join-Path $root 'doctor-diagnostic.stderr.txt'))
        Assert 'diagnostic.customActions' ($output -match 'Scheduled Task Actions.Exec contains an unrecognized setting') 'Ordinary Doctor must report the duplicate native action'
        Assert 'diagnostic.authoredHeapReported' ($output -match ('service (NODE_OPTIONS|argv):[^\r\n]*--max-old-space-size=' + $authoredHeap)) "Readable authored heap=$authoredHeap is reported despite failed loaded inspection"
        Assert 'diagnostic.inspectionFailure' ($output -match 'SERVICE_DEFINITION_UNKNOWN|Effective Scheduled Task service command could not be inspected') 'Inspection failure must remain visible'
        Assert 'diagnostic.taskUnchanged' (([string](NativeTask).Xml) -ceq $beforeXml) 'Native XML unchanged by ordinary Doctor'
        Assert 'diagnostic.launcherUnchanged' ((Hash $launcher) -ceq $beforeHash) 'Authored launcher bytes unchanged by ordinary Doctor'
        $repairCode = Invoke-ProofCli 'doctor-refused-repair' $newPackage @('doctor','--fix','--force','--non-interactive') 360
        Capture 'custom-after-repair'
        $repairOutput = [IO.File]::ReadAllText((Join-Path $root 'doctor-refused-repair.stdout.txt')) + [IO.File]::ReadAllText((Join-Path $root 'doctor-refused-repair.stderr.txt'))
        Assert 'repair.inspectionRefused' ($repairCode -eq 1 -and $repairOutput -match 'Gateway service inspection is unavailable; automatic service restart was skipped' -and $repairOutput -match 'Doctor could not enter maintenance') 'Forced Doctor reached the inspection refusal, not CLI argument rejection'
        Assert 'repair.taskUnchanged' (([string](NativeTask).Xml) -ceq $beforeXml) 'Failed strict inspection cannot authorize native rewrite even with force'
        Assert 'repair.launcherUnchanged' ((Hash $launcher) -ceq $beforeHash) 'Diagnostic authored fallback cannot authorize launcher rewrite'

        $null = $folder.RegisterTask($taskName,$originalTaskXml,4,$definition.Principal.UserId,$null,2)
        $task = NativeTask
        if ($task.Definition.Actions.Count -ne 1) { throw 'Single-action native fixture was not restored' }
        [IO.File]::AppendAllText($launcher,"
echo diagnostic-private-canary
",$utf8)
        $malformedHash = Hash $launcher
        $malformedXml = [string]$task.Xml
        Capture 'malformed-before'
        $malformedCode = Invoke-ProofCli 'doctor-malformed-diagnostic' $oldPackage @('doctor','--non-interactive') 360
        $malformedOutput = [IO.File]::ReadAllText((Join-Path $root 'doctor-malformed-diagnostic.stdout.txt')) + [IO.File]::ReadAllText((Join-Path $root 'doctor-malformed-diagnostic.stderr.txt'))
        Assert 'malformed.diagnostic' ($malformedOutput -match 'Launcher line [0-9]+: multiple commands') 'Ordinary Doctor retains the safe physical-line diagnostic'
        Assert 'malformed.privateContentHidden' ($malformedOutput -notmatch 'diagnostic-private-canary') 'Raw launcher content is not disclosed by diagnostic fallback'
        Assert 'malformed.taskUnchanged' (([string](NativeTask).Xml) -ceq $malformedXml) 'Malformed launcher diagnostic preserves task XML'
        Assert 'malformed.launcherUnchanged' ((Hash $launcher) -ceq $malformedHash) 'Malformed launcher diagnostic preserves authored bytes'
        $malformedRepair = Invoke-ProofCli 'doctor-malformed-repair' $newPackage @('doctor','--fix','--force','--non-interactive') 360
        $malformedRepairOutput = [IO.File]::ReadAllText((Join-Path $root 'doctor-malformed-repair.stdout.txt')) + [IO.File]::ReadAllText((Join-Path $root 'doctor-malformed-repair.stderr.txt'))
        Assert 'malformed.repairRefused' ($malformedRepair -eq 1 -and $malformedRepairOutput -match 'Gateway service inspection is unavailable; automatic service restart was skipped' -and $malformedRepairOutput -match 'Doctor could not enter maintenance') 'Forced repair reaches and retains the strict inspection refusal'
        Assert 'malformed.repairTaskUnchanged' (([string](NativeTask).Xml) -ceq $malformedXml) 'Forced repair does not replace a task with an uninspectable launcher'
        Assert 'malformed.repairLauncherUnchanged' ((Hash $launcher) -ceq $malformedHash) 'Forced repair does not replace the uninspectable launcher'

        [IO.File]::WriteAllBytes($launcher,$originalLauncherBytes)
        if ((Hash $launcher) -cne $beforeHash) { throw 'Authored launcher was not restored for the successful-inspection contrast' }
        $definition = (NativeTask).Definition
        $action = $definition.Actions.Item(1)
        $action.Path = $nodeExe
        $action.Arguments = '--max-old-space-size=1024 "{0}" --profile "{1}" gateway --port {2}' -f (Join-Path $oldPackage 'dist\index.js'),$profile,$port
        $null = $folder.RegisterTaskDefinition($taskName,$definition,4,$definition.Principal.UserId,$null,2)
        $directXml = [string](NativeTask).Xml
        $directStatus = Status 'direct-status' $oldPackage
        if (-not $directStatus.service.command -or $directStatus.service.command.programArguments -notcontains '--max-old-space-size=1024') { throw 'The loaded direct command was not successfully inspected' }
        $directCode = Invoke-ProofCli 'doctor-authored-diagnostic' $oldPackage @('doctor','--non-interactive') 360
        $directOutput = [IO.File]::ReadAllText((Join-Path $root 'doctor-authored-diagnostic.stdout.txt')) + [IO.File]::ReadAllText((Join-Path $root 'doctor-authored-diagnostic.stderr.txt'))
        Assert 'authored.heapReported' ($directCode -eq 0 -and $directOutput -match ('service (NODE_OPTIONS|argv):[^
]*--max-old-space-size=' + $authoredHeap)) "Authored heap=$authoredHeap remains the diagnostic source"
        Assert 'authored.loadedHeapNotReported' ($directOutput -notmatch 'service (NODE_OPTIONS|argv):[^
]*--max-old-space-size=1024') 'Loaded ownership data does not replace authored heap diagnostics'
        Assert 'authored.taskUnchanged' (([string](NativeTask).Xml) -ceq $directXml) 'Ordinary diagnostic does not rewrite the registered override'
        Assert 'authored.launcherUnchanged' ((Hash $launcher) -ceq $beforeHash) 'Ordinary diagnostic retains authored bytes'
    } else {
    Step "PRODUCT-CASE-BEGIN expectedBuild=$expectedBuild"
    $doctorCode = Invoke-ProofCli 'doctor' $newPackage @('doctor','--fix','--non-interactive') 360 -observe
    Capture 'after'
    $after = Status 'after-status' $newPackage
    $task = NativeTask
    $afterBody = if (Test-Path $launcher) { [IO.File]::ReadAllText($launcher) } else { '' }
    $afterHash = if (Test-Path $launcher) { Hash $launcher } else { '' }
    $newPids = @(Processes | Where-Object { $_.CommandLine -match [regex]::Escape($newPackage) } | ForEach-Object { $_.ProcessId })
    $listenerPids = @(Listeners | ForEach-Object { $_.OwningProcess })
    $ownedNewListener = @($listenerPids | Where-Object { $newPids -contains $_ }).Count -gt 0
    Assert 'doctor.exitZero' ($doctorCode -eq 0) "exit=$doctorCode"
    Assert 'doctor.observedSuspension' $doctorObserved 'Independent native COM samples during the real Doctor process'
    Assert 'doctor.managedStopReported' ([IO.File]::ReadAllText((Join-Path $root 'doctor.stdout.txt')) -match 'Stopped the managed Gateway for Doctor repair') 'Doctor output'
    Assert 'root.rebound' (($afterBody -match [regex]::Escape($newPackage)) -and $afterHash -ne $beforeHash) "beforeHash=$beforeHash afterHash=$afterHash"
    Assert 'task.enabled' ($null -ne $task -and $task.Enabled -and $task.Definition.Settings.Enabled) 'Native COM enablement'
    Assert 'task.running' ($null -ne $task -and $task.State -eq 4) 'Native COM state=4 required'
    Assert 'listener.newRootOwned' $ownedNewListener "newRootPids=$($newPids -join ',') listenerPids=$($listenerPids -join ',')"
    Assert 'rpc.exactBuildHealthy' ($null -ne $after -and $after.rpc.ok -and $after.rpc.server.buildId -eq $expectedBuild) "expectedBuild=$expectedBuild"
    }
    Save 'assertions.json' ($assertions | ConvertTo-Json -Depth 6)
    $failed = @($assertions.Values | Where-Object { -not $_.passed }).Count
    $exitCode = if ($failed) { 2 } else { 0 }
    Step "PRODUCT-RESULT failed=$failed guestExit=$exitCode doctorExit=$doctorCode"
} catch {
    Step "HARNESS-ERROR $($_ | Out-String)"
    Step "HARNESS-STACK $($_.ScriptStackTrace)"
} finally {
    try { Capture 'terminal' } catch { Step "TERMINAL-CAPTURE-ERROR $_" }
    try {
        if ($owned) {
        $task = NativeTask
        if ($task) { $task.Stop(0); $s = New-Object -ComObject Schedule.Service; $s.Connect(); $s.GetFolder('\').DeleteTask($taskName,0) }
        foreach ($proc in @(Processes)) { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 3
        foreach ($ownedState in @($state,$buildState)) {
            if (Test-Path $ownedState) { Remove-Item -Recurse -Force $ownedState -ErrorAction Stop }
        }
        }
    } catch { Step "CLEANUP-ERROR $_" }
    Restore-NativeProofPath $pathSnapshot
    $env:PATH = $originalPath
    $clean = @{taskPresent=($null -ne (NativeTask));processCount=@(Processes).Count;listenerCount=@(Listeners).Count;profilePresent=(Test-Path $state);buildProfilePresent=(Test-Path $buildState);pathRestored=(Test-NativeProofPath $pathSnapshot);tempUnchanged=($env:TMP -eq $originalTmp -and $env:TEMP -eq $originalTemp)}
    Save 'cleanup.json' ($clean | ConvertTo-Json)
    Step ("CLEANUP " + ($clean | ConvertTo-Json -Compress))
    Save 'guest-result.json' (@{exit=$exitCode;head=$head;tree=$tree;assertions=$assertions;cleanup=$clean} | ConvertTo-Json -Depth 7)
    Step "GUEST-RESULT exit=$exitCode"
    $proofFiles = @(Get-ChildItem $root -File | Where-Object { $_.Name -match '\.(txt|json|xml|cmd)$' } | ForEach-Object { $_.FullName })
    Compress-Archive -Path $proofFiles -DestinationPath (Join-Path $root 'proof.zip') -Force
    Step "PROOF-ZIP sha256=$(Hash (Join-Path $root 'proof.zip'))"
    foreach ($file in @(Get-ChildItem $root -File | Where-Object { $_.Name -match '\.(txt|json|xml|cmd)$' })) {
        Step "ARTIFACT $($file.Name) sha256=$(Hash $file.FullName) size=$($file.Length)"
    }
}
Write-Host 'PROOF-ZIP-BASE64-BEGIN'
Write-Host ([Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $root 'proof.zip'))))
Write-Host 'PROOF-ZIP-BASE64-END'
exit $exitCode

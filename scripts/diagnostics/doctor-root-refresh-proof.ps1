$ErrorActionPreference = 'Stop'
$head = 'b0656f89e059aab76c542c8b7bb8edc1a777d4ed'
$tree = '09d57a4bc5212053370abde0170c70c906a29799'
$profile = 'windows-root-refresh-proof'
$root = Join-Path $env:USERPROFILE 'doctor-root-refresh-proof'
$source = Join-Path $root 'source'
$state = Join-Path $env:USERPROFILE ".openclaw-$profile"
$taskName = "OpenClaw Gateway ($profile)"
$port = 19437
$originalPath = $env:PATH
$userPath = [Environment]::GetEnvironmentVariable('PATH','User')
$machinePath = [Environment]::GetEnvironmentVariable('PATH','Machine')
$originalTmp = $env:TMP
$originalTemp = $env:TEMP
$exitCode = 3
$assertions = [ordered]@{}
$doctorObserved = $false
$lastSnapshot = ''
$nodeExe = 'node.exe'
$utf8 = New-Object Text.UTF8Encoding($false)
New-Item -ItemType Directory -Force $root | Out-Null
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
function Run([string]$label,[string]$file,[string[]]$arguments,[int]$seconds = 300,[switch]$observe) {
    $stdout = Join-Path $root "$label.stdout.txt"
    $stderr = Join-Path $root "$label.stderr.txt"
    Step "RUN $label :: $file $($arguments -join ' ')"
    $p = Start-Process -FilePath $file -ArgumentList ($arguments -join ' ') -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $null = $p.Handle
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $next = 60
    while (-not $p.HasExited) {
        if ($observe) { Sample $label }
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
function Require([string]$label,[int]$code) { if ($code -ne 0) { throw "$label failed with $code; setup is not a product verdict" } }
function Invoke-ProofCli([string]$label,[string]$pkg,[string[]]$arguments,[int]$seconds=180,[switch]$observe) {
    return Run $label $nodeExe (@((Quote (Join-Path $pkg 'openclaw.mjs'))) + $arguments) $seconds -observe:$observe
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
    $manifest = '{"head":"b0656f89e059aab76c542c8b7bb8edc1a777d4ed","tree":"09d57a4bc5212053370abde0170c70c906a29799","files":{"scripts/install.ps1":{"blob":"98774d4797f30d03c018c949e2fb495a3bb540ba","sha256":"39b284ea28c90e28e7cc590f8964e06bae290b840422b94ccb007ef3de272b85"},"scripts/package-openclaw-for-docker.mjs":{"blob":"a2b47088be26197265536b7ce1d67aa36cc15aff","sha256":"5003f1184068eca72e5c9cc9fffd9e7354cf31c0e8aebe64a6ebec357721121e"},"src/commands/doctor-gateway-services.ts":{"blob":"85fac0c876adc8027e0e89b8cc4c6b34d8b8b5f0","sha256":"f4d1caecac005269bf328ebacf74e98f68ed303c737ff24bab8589177a79c40d"},"src/commands/doctor-gateway-installation.ts":{"blob":"07e8fb64c7e8bf664a53eaeb277c61ee7a158183","sha256":"3c2a2eb085616551f706d9bd725b1e0d6ed030ff21654af225972618cfc33c28"},"src/daemon/service-audit-schtasks.ts":{"blob":"5b8c8fdd3045c47bcc69a1a67e05d76b37f0b8d5","sha256":"797d773ff7374a409eafb9b97c55ec6b41b12eff0a21fb28be246f36123284bf"},"src/daemon/schtasks-layout.ts":{"blob":"e0f7ec54b7782e02b00b04806911a5ab59a5249f","sha256":"0ce3b371fea33b2b46356434732a5499d2c2d1b5bd44c02258971afcd6c8dcef"},"src/commands/doctor-maintenance-restoration.ts":{"blob":"18d588bc224043f165a3b6053849a98de2c4cf72","sha256":"d074e32b720055ebf5f3185868d02fe9a74bb133e19596f67055bce10135b818"},"src/daemon/service.ts":{"blob":"0d1a5198f5846561224e5382f18e6852c1f92778","sha256":"4940da36a2b7f7fada03815c3ce2b25cf8caa69e391bcfde2a3443cd00b804ff"},"src/daemon/service-audit.ts":{"blob":"c90cc5261b3691aff2c8b48ba4d09959feae6fbd","sha256":"05d58795308730ec61369ee2f4f387b28bb558d43a44e0df84b9e5561c821024"}}}' | ConvertFrom-Json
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
    if ($build.commit -ne $head -or $version -notmatch 'b0656f8') { throw "Build identity differs in $label" }
    if ($pkg -ne $source -and ((Test-Path (Join-Path $pkg '.git')) -or (Test-Path (Join-Path $pkg 'src\index.ts')))) { throw "Root target is a source checkout: $pkg" }
    return $build
}
function Capture([string]$phase) {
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
    $env:OPENCLAW_PROFILE = $profile
    $env:CI = '1'
    $env:NO_COLOR = '1'
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    Step "ENVIRONMENT elevated=$admin os=$($os.Caption) build=$($os.BuildNumber) cpus=$($cs.NumberOfLogicalProcessors) ram=$($cs.TotalPhysicalMemory) powershell=$($PSVersionTable.PSVersion) profile=$profile home=$env:USERPROFILE TMP=$env:TMP TEMP=$env:TEMP"
    if (-not $admin -or $os.BuildNumber -ne '26100') { throw 'Expected elevated native Windows Server 2025' }
    if ((NativeTask) -or (Test-Path $state) -or (Listeners).Count) { throw 'Isolated task/profile/port already occupied' }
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
    Require 'source-install' (Run 'source-install' 'powershell.exe' @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Quote $installer),'-InstallMethod','git','-GitDir',(Quote $source),'-NoGitUpdate','-NoOnboard') 3000)
    SourceIdentity 'after-build'
    $build = PackageIdentity 'source' $source
    $expectedBuild = $build.buildId
    if (-not $expectedBuild) { throw 'Missing build ID' }
    $packDir = Join-Path $root 'package'
    New-Item -ItemType Directory -Force $packDir | Out-Null
    Push-Location $source
    try {
        Require 'package' (Run 'package' $nodeExe @('scripts/package-openclaw-for-docker.mjs','--skip-build','--allow-unreleased-changelog','--output-dir',(Quote $packDir),'--output-name','openclaw-native-main.tgz') 1200)
    } finally { Pop-Location }
    $tarball = Join-Path $packDir 'openclaw-native-main.tgz'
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
    if ($oldBuild.buildId -ne $expectedBuild -or $newBuild.buildId -ne $expectedBuild -or (Hash (Join-Path $oldPackage 'dist\entry.js')) -ne (Hash (Join-Path $newPackage 'dist\entry.js'))) { throw 'Independent package roots differ' }
    SourceIdentity 'after-package'
    New-Item -ItemType Directory -Force $state | Out-Null
    Save 'profile-config.json' (@{gateway=@{mode='local';port=$port;bind='loopback';auth=@{mode='token';token='doctor-root-refresh-isolated-proof-token'}}} | ConvertTo-Json -Depth 6)
    Copy-Item (Join-Path $root 'profile-config.json') (Join-Path $state 'openclaw.json')
    Require 'gateway-install' (Invoke-ProofCli 'gateway-install' $oldPackage @('gateway','install','--force','--port',"$port"))
    $bootWait = [Diagnostics.Stopwatch]::StartNew()
    $bootSeen = $false
    $bootPids = ''
    while ($true) {
        $updaters = @(Processes | Where-Object { $_.CommandLine -match [regex]::Escape($oldPackage) -and $_.CommandLine -match ' update plugins-on-boot ' })
        $pids = ($updaters | ForEach-Object { $_.ProcessId }) -join ','
        if ($pids -ne $bootPids) { Step "BOOT-UPDATERS pids=[$pids] seconds=$([int]$bootWait.Elapsed.TotalSeconds)"; $bootPids = $pids }
        if ($updaters.Count) { $bootSeen = $true }
        if ($bootSeen -and -not $updaters.Count) { break }
        if ($bootWait.Elapsed.TotalSeconds -ge 600) { throw 'Boot plugin updater did not start and settle within its ten-minute budget; setup is not a product verdict' }
        Start-Sleep -Seconds 2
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
    Save 'assertions.json' ($assertions | ConvertTo-Json -Depth 6)
    $failed = @($assertions.Values | Where-Object { -not $_.passed }).Count
    $exitCode = if ($failed) { 2 } else { 0 }
    Step "PRODUCT-RESULT failed=$failed guestExit=$exitCode doctorExit=$doctorCode"
} catch {
    Step "HARNESS-ERROR $($_ | Out-String)"
    Step "HARNESS-STACK $($_.ScriptStackTrace)"
} finally {
    try {
        $task = NativeTask
        if ($task) { $task.Stop(0); $s = New-Object -ComObject Schedule.Service; $s.Connect(); $s.GetFolder('\').DeleteTask($taskName,0) }
        foreach ($proc in @(Processes)) { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 3
        if (Test-Path $state) { Remove-Item -Recurse -Force $state -ErrorAction Stop }
    } catch { Step "CLEANUP-ERROR $_" }
    [Environment]::SetEnvironmentVariable('PATH',$userPath,'User')
    [Environment]::SetEnvironmentVariable('PATH',$machinePath,'Machine')
    $env:PATH = $originalPath
    $clean = @{taskPresent=($null -ne (NativeTask));processCount=@(Processes).Count;listenerCount=@(Listeners).Count;profilePresent=(Test-Path $state);pathRestored=([Environment]::GetEnvironmentVariable('PATH','User') -eq $userPath -and [Environment]::GetEnvironmentVariable('PATH','Machine') -eq $machinePath);tempUnchanged=($env:TMP -eq $originalTmp -and $env:TEMP -eq $originalTemp)}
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

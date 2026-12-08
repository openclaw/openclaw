$ErrorActionPreference = 'Continue'
$sha = '441e3b7d8a4a47ab738f4cb4f239ea8056b69ca5'
$expectedHash = '39B284EA28C90E28E7CC590F8964E06BAE290B840422B94CCB007EF3DE272B85'
$root = Join-Path $env:USERPROFILE 'windows-disabled-task-proof'
$repo = Join-Path $root 'source'
$nodePrefix = Join-Path $root 'node'
$proofProfile = 'windows-disabled-proof'
$taskName = "OpenClaw Gateway ($proofProfile)"
$port = 19437
$env:HOME = $env:USERPROFILE
Remove-Item Env:OPENCLAW_HOME -ErrorAction SilentlyContinue
Remove-Item Env:OPENCLAW_STATE_DIR -ErrorAction SilentlyContinue
Remove-Item Env:OPENCLAW_CONFIG_PATH -ErrorAction SilentlyContinue
Remove-Item Env:OPENCLAW_WINDOWS_TASK_NAME -ErrorAction SilentlyContinue
Remove-Item Env:OPENCLAW_GATEWAY_PORT -ErrorAction SilentlyContinue
$env:OPENCLAW_PROFILE = $proofProfile
$state = Join-Path $env:USERPROFILE ".openclaw-$proofProfile"
$configPath = Join-Path $state 'openclaw.json'
$env:CI = '1'
$machinePath = [Environment]::GetEnvironmentVariable('PATH','Machine')
$userPath = [Environment]::GetEnvironmentVariable('PATH','User')
$installer = $null
$installerProcess = $null
$script:observations = [ordered]@{}
$script:verdicts = [ordered]@{}
$exitCode = 0
function Step([string]$Text) { Write-Host ('PROOF ' + [DateTime]::UtcNow.ToString('o') + ' ' + $Text) }
function Native([string]$Label, [string]$CommandLine) {
    Step "RUN $Label :: $CommandLine"
    $output = & cmd.exe /d /c "$CommandLine 2>&1"
    $code = $LASTEXITCODE
    $output | ForEach-Object { Write-Host "$_" }
    Step "EXIT $Label = $code"
    return $code
}
function XmlEnabled {
    $raw = & schtasks.exe /Query /TN $taskName /XML 2>$null
    if ($LASTEXITCODE -ne 0) { return 'task-missing' }
    $doc = [xml]($raw -join "`n")
    $value = $doc.Task.Settings.Enabled
    if ([string]::IsNullOrEmpty($value)) { return 'absent(default-true)' }
    return [string]$value
}
function OwnedProcesses { @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$repo*" }) }
function Snapshot([string]$Phase, [switch]$Xml) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $pids = @(OwnedProcesses | Where-Object { $_.CommandLine -like '* gateway*' } | ForEach-Object { [string]$_.ProcessId })
    $listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { [string]$_ })
    $record = [ordered]@{phase=$Phase; exists=[bool]$task; gatewayPids=($pids -join ','); listenerPids=($listeners -join ',')}
    if ($task) {
        $info = $task | Get-ScheduledTaskInfo
        $record.enabled = [bool]$task.Settings.Enabled
        $record.state = [string]$task.State
        $record.lastRun = [string]$info.LastRunTime
        $record.lastResult = [string]$info.LastTaskResult
        if (-not $script:observations.Contains($Phase)) { $script:observations[$Phase] = [ordered]@{enabledSeen=$false; disabledSeen=$false; listenerSeen=$false; runningSeen=$false} }
        if ($record.enabled) { $script:observations[$Phase].enabledSeen = $true } else { $script:observations[$Phase].disabledSeen = $true }
        if ($listeners.Count -gt 0) { $script:observations[$Phase].listenerSeen = $true }
        if ($record.state -eq 'Running') { $script:observations[$Phase].runningSeen = $true }
    }
    $json = $record | ConvertTo-Json -Compress
    if ($Xml) { Step "SNAPSHOT $json xmlSettingsEnabled=$(XmlEnabled)" }
    return $json
}
function RunInstaller([string]$Phase, [int]$LimitSeconds) {
    $out = Join-Path $root "$Phase.out.txt"
    $err = Join-Path $root "$Phase.err.txt"
    $argList = @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"' + $installer + '"'),'-InstallMethod','git','-GitDir',('"' + $repo + '"'),'-NoGitUpdate','-NoOnboard')
    Step ("$Phase INSTALLER-BEGIN powershell.exe " + ($argList -join ' '))
    $script:installerProcess = Start-Process powershell.exe -ArgumentList $argList -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    $null = $script:installerProcess.Handle
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $previous = ''
    $lastProgress = 0
    $timedOut = $false
    while (-not $script:installerProcess.HasExited) {
        $snap = Snapshot $Phase
        if ($snap -ne $previous) { Step "DURING $snap"; $previous = $snap }
        if (($watch.Elapsed.TotalSeconds - $lastProgress) -ge 60) {
            Step "$Phase progress elapsed=$([int]$watch.Elapsed.TotalSeconds)"
            Get-Content $out -Tail 3 -ErrorAction SilentlyContinue | Write-Host
            $lastProgress = $watch.Elapsed.TotalSeconds
        }
        if ($watch.Elapsed.TotalSeconds -ge $LimitSeconds) {
            Step "$Phase TIMEOUT after $LimitSeconds seconds"
            & taskkill.exe /PID $script:installerProcess.Id /T /F | Write-Host
            $timedOut = $true
            break
        }
        Start-Sleep -Seconds 2
    }
    $script:installerProcess.WaitForExit()
    $code = if ($timedOut) { 124 } else { $script:installerProcess.ExitCode }
    if ($null -eq $code) { $code = 'unknown' }
    Step "$Phase INSTALLER-EXIT=$code elapsed=$([int]$watch.Elapsed.TotalSeconds)"
    Step "$Phase installer stdout tail"
    Get-Content -LiteralPath $out -Tail 40 -ErrorAction SilentlyContinue | Write-Host
    Step "$Phase installer stderr tail"
    Get-Content -LiteralPath $err -Tail 15 -ErrorAction SilentlyContinue | Write-Host
    if ($script:observations.Contains($Phase)) { Step ("OBSERVED-DURING $Phase " + ($script:observations[$Phase] | ConvertTo-Json -Compress)) }
    $script:installerProcess = $null
    return $code
}
function StopOwnedGateway {
    & schtasks.exe /End /TN $taskName 2>&1 | ForEach-Object { Write-Host "$_" }
    OwnedProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 15; $i++) { if (-not (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Seconds 1 }
}
function WaitListener([int]$Seconds) {
    for ($i = 0; $i -lt $Seconds; $i++) { if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { return $true }; Start-Sleep -Seconds 1 }
    return $false
}
function Settle([string]$Phase) {
    Start-Sleep -Seconds 20
    Snapshot $Phase -Xml | Out-Null
}
function Identity([string]$Phase) {
    $actual = (& git -C $repo rev-parse HEAD).Trim()
    if ($actual -ne $sha) { throw "Wrong source HEAD: $actual" }
    $hash = (Get-FileHash $installer -Algorithm SHA256).Hash
    if ($hash -ne $expectedHash) { throw 'Installer byte identity changed' }
    $buildInfoPath = Join-Path $repo 'dist\build-info.json'
    $build = Get-Content $buildInfoPath -Raw | ConvertFrom-Json
    if ($build.commit -ne $sha) { throw "Wrong CLI build commit: $($build.commit)" }
    $wrapper = (Get-Command openclaw.cmd -ErrorAction Stop).Source
    $wrapperText = Get-Content $wrapper -Raw
    Step ('WRAPPER ' + ($wrapperText -replace "`r?`n", ' | '))
    $version = (& cmd.exe /d /c "openclaw.cmd --version 2>&1") -join ' '
    $changed = @(& git -C $repo diff --name-only)
    Step "IDENTITY $Phase head=$actual installerSha256=$hash buildInfoCommit=$($build.commit) buildInfoVersion=$($build.version) wrapper=$wrapper cliVersion=[$version] trackedChanges=$($changed.Count)"
    if ($changed.Count -gt 0) { Step ('TRACKED-CHANGES ' + ($changed -join ',')) }
}
function RecordCase([string]$Name, [int]$InstallerExit) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $listener = [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
    $line = "VERDICT-INPUT $Name installerExit=$InstallerExit enabledAfter=$([bool]$task.Settings.Enabled) xmlSettingsEnabledAfter=$(XmlEnabled) stateAfter=$($task.State) listenerAfter=$listener"
    $script:verdicts[$Name] = $line
    Step $line
}
try {
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltinRole]::Administrator)
    $cs = Get-CimInstance Win32_ComputerSystem
    $os = Get-CimInstance Win32_OperatingSystem
    Step "ENVIRONMENT elevated=$admin os=[$($os.Caption) $($os.Version) build $($os.BuildNumber)] cpus=$($cs.NumberOfLogicalProcessors) ramBytes=$($cs.TotalPhysicalMemory) powershell=$($PSVersionTable.PSVersion) pinnedMain=$sha"
    if (-not $admin) { throw 'Elevated Windows is required' }
    if ($cs.TotalPhysicalMemory -lt 15GB) { throw 'Guest has less than the qualified 16 GB source-build memory' }
    if (Test-Path $root) { throw 'Proof root already exists' }
    if (Test-Path $state) { throw 'Proof state already exists' }
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'Proof task already exists' }
    New-Item -ItemType Directory -Path $root | Out-Null
    if ((Native 'git-init' "git -c core.autocrlf=false init `"$repo`"") -ne 0) { throw 'git init failed' }
    & git -C $repo config core.autocrlf false
    & git -C $repo config core.longpaths true
    & git -C $repo remote add origin https://github.com/openclaw/openclaw.git
    if ((Native 'git-fetch-pinned-main' "git -C `"$repo`" fetch --depth 1 origin $sha") -ne 0) { throw 'Pinned main Git fetch failed' }
    if ((Native 'git-checkout-pinned-main' "git -C `"$repo`" checkout --detach $sha") -ne 0) { throw 'Pinned main Git checkout failed' }
    $installer = Join-Path $repo 'scripts\install.ps1'
    $hash = (Get-FileHash $installer -Algorithm SHA256).Hash
    Step "SOURCE head=$((& git -C $repo rev-parse HEAD).Trim()) installerSha256=$hash"
    if ($hash -ne $expectedHash) { throw 'Main installer byte identity mismatch' }
    if ((Native 'private-node' "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$installer`" -NodeOnly -NodePrefix `"$nodePrefix`" -NodeVersion 24.22.1") -ne 0) { throw 'Private Node setup failed' }
    [Environment]::SetEnvironmentVariable('PATH', "$nodePrefix;$machinePath", 'Machine')
    $env:PATH = "$nodePrefix;$env:PATH"
    $homeCheck = (& node -p "require('os').userInfo().homedir + ' | homedir=' + require('os').homedir()") -join ''
    Step "HOME-CHECK HOME=$env:HOME userInfo=$homeCheck"
    New-Item -ItemType Directory -Force -Path $state | Out-Null
    $config = '{"gateway":{"mode":"local","bind":"loopback","port":' + $port + ',"auth":{"mode":"token","token":"synthetic-windows-installer-proof"}}}'
    [IO.File]::WriteAllText($configPath, $config)
    $fresh = RunInstaller 'fresh' 2700
    $env:PATH = "$nodePrefix;" + [Environment]::GetEnvironmentVariable('PATH','User') + ';' + $env:PATH
    if ($fresh -ne 0) { throw "Fresh pinned-main installer failed: $fresh" }
    Identity 'fresh'
    if ((Native 'gateway-install' "openclaw.cmd gateway install --force --port $port") -ne 0) { throw 'Real Gateway Scheduled Task installation failed' }
    $started = WaitListener 60
    Step "after-gateway-install listener=$started"
    Snapshot 'installed' -Xml | Out-Null
    Step 'CASE disabled-stopped (primary)'
    StopOwnedGateway
    if ((Native 'disable' "schtasks.exe /Change /TN `"$taskName`" /Disable") -ne 0) { throw 'Native task disable failed' }
    Snapshot 'disabled-stopped-before' -Xml | Out-Null
    $disabledExit = RunInstaller 'disabled-stopped-rerun' 2400
    Settle 'disabled-stopped-after'
    Identity 'disabled-stopped-after'
    RecordCase 'disabled-stopped' $disabledExit
    Step 'CASE enabled-control (mandatory)'
    StopOwnedGateway
    Native 'enable' "schtasks.exe /Change /TN `"$taskName`" /Enable" | Out-Null
    Native 'gateway-start' 'openclaw.cmd gateway start' | Out-Null
    $started = WaitListener 90
    Step "enabled-control setup listener=$started"
    Snapshot 'enabled-before' -Xml | Out-Null
    $enabledExit = RunInstaller 'enabled-control-rerun' 2400
    Settle 'enabled-after'
    Identity 'enabled-after'
    RecordCase 'enabled-control' $enabledExit
    Step 'CASE disabled-running (policy observation)'
    if (-not (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) {
        Native 'enable-for-running-setup' "schtasks.exe /Change /TN `"$taskName`" /Enable" | Out-Null
        Native 'gateway-start-for-running-setup' 'openclaw.cmd gateway start' | Out-Null
        $started = WaitListener 90
        Step "disabled-running setup listener=$started"
    }
    Native 'disable-while-running' "schtasks.exe /Change /TN `"$taskName`" /Disable" | Out-Null
    Snapshot 'disabled-running-before' -Xml | Out-Null
    $runningExit = RunInstaller 'disabled-running-rerun' 2400
    Settle 'disabled-running-after'
    Identity 'disabled-running-after'
    RecordCase 'disabled-running' $runningExit
} catch {
    Step ('ERROR ' + $_.Exception.Message)
    Step ('LOCATION ' + $_.InvocationInfo.PositionMessage)
    $exitCode = 1
} finally {
    Step ('FINAL-OBSERVATIONS ' + ($script:observations | ConvertTo-Json -Depth 4 -Compress))
    foreach ($k in $script:verdicts.Keys) { Step ('FINAL ' + $script:verdicts[$k]) }
    if ($script:installerProcess -and -not $script:installerProcess.HasExited) { & taskkill.exe /PID $script:installerProcess.Id /T /F | Write-Host }
    StopOwnedGateway
    & schtasks.exe /Delete /TN $taskName /F 2>&1 | ForEach-Object { Write-Host "$_" }
    Remove-Item $state -Recurse -Force -ErrorAction SilentlyContinue
    [Environment]::SetEnvironmentVariable('PATH',$machinePath,'Machine')
    [Environment]::SetEnvironmentVariable('PATH',$userPath,'User')
    Step ('CLEANUP taskPresent=' + [bool](Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) + ' ownedNodeProcesses=' + (OwnedProcesses).Count + ' listener=' + [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue))
}
exit $exitCode

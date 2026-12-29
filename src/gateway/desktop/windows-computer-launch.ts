import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolveConfigPath, resolveIncludeRoots, resolveStateDir } from "../../config/paths.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { resolveEffectiveHomeDir, resolveOsHomeDir } from "../../infra/home-dir.js";
import { resolveDiagnosticProcessEnv } from "../../infra/process-env.js";
import { getWindowsPowerShellExePath } from "../../infra/windows-install-roots.js";
import { buildEncodedPowerShellArgs } from "../../infra/windows-powershell-spawn.js";
import { isWindowsProcessDefinitelyExited } from "../../infra/windows-process-start.js";
import { runExec } from "../../process/exec.js";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
  type OwnedStdioProcess,
} from "../../process/owned-stdio.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import {
  computerWorkerProfileEnv,
  type NativeComputerLaunch,
  type PreparedComputerLaunch,
} from "./computer-launch.js";

const consoleTypes = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Desktop {
  public static System.Threading.Tasks.Task ForwardInput(System.IO.Stream source, System.IO.Stream input) {
    return System.Threading.Tasks.Task.Factory.StartNew(() => {
      var buffer = new byte[65536];
      int count;
      while ((count = source.Read(buffer, 0, buffer.Length)) > 0) {
        input.Write(buffer, 0, count);
        input.Flush();
      }
    });
  }
  public static System.Threading.Tasks.Task Relay(System.IO.Stream pipe, System.IO.Stream sink) {
    return System.Threading.Tasks.Task.Factory.StartNew(() => {
      var buffer = new byte[65536];
      int count;
      while ((count = pipe.Read(buffer, 0, buffer.Length)) > 0) {
        int end = Array.IndexOf(buffer, (byte)0, 0, count);
        sink.Write(buffer, 0, end < 0 ? count : end);
        if (end < 0) continue;
        if (end == count - 1 && pipe.ReadByte() == -1) return;
        throw new InvalidOperationException("Invalid worker completion");
      }
      throw new InvalidOperationException("Missing worker completion");
    });
  }
  [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("kernel32.dll")] public static extern bool GetNamedPipeClientSessionId(IntPtr pipe, out uint session);
  [DllImport("kernel32.dll")] public static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
  [DllImport("wtsapi32.dll", CharSet=CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server, uint session, int kind, out IntPtr data, out uint length);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
  static string AccountPart(uint session, int kind) {
    IntPtr data;
    uint length;
    if (!WTSQuerySessionInformation(IntPtr.Zero, session, kind, out data, out length)) throw new InvalidOperationException();
    try { return Marshal.PtrToStringUni(data); }
    finally { WTSFreeMemory(data); }
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct SessionInfo {
    public int State;
    public uint Id, InBytes, OutBytes, InFrames, OutFrames, InCompressed, OutCompressed;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string Station;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=17)] public string Domain;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=21)] public string User;
    public long Connected, Disconnected, LastInput, Logon, Now;
  }
  public static long Login(uint session) {
    IntPtr data;
    uint length;
    if (!WTSQuerySessionInformation(IntPtr.Zero, session, 24, out data, out length)) throw new InvalidOperationException();
    try {
      if (length < Marshal.SizeOf(typeof(SessionInfo))) throw new InvalidOperationException();
      var info = (SessionInfo)Marshal.PtrToStructure(data, typeof(SessionInfo));
      if (info.State != 0 || info.Id != session || info.Logon <= 0) throw new InvalidOperationException();
      return info.Logon;
    } finally { WTSFreeMemory(data); }
  }
  public static bool OwnsConsole(uint session) {
    var account = new System.Security.Principal.NTAccount(AccountPart(session, 7), AccountPart(session, 5));
    return account.Translate(typeof(System.Security.Principal.SecurityIdentifier)).Equals(System.Security.Principal.WindowsIdentity.GetCurrent().User);
  }
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint tid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int length, out int needed);
  static bool Default(IntPtr handle) {
    var name = new StringBuilder(256);
    int needed;
    return GetUserObjectInformation(handle, 2, name, 512, out needed) && name.ToString() == "Default";
  }
  public static bool Unlocked() {
    var input = OpenInputDesktop(0, false, 1);
    if (input == IntPtr.Zero) return false;
    try { return Default(input) && Default(GetThreadDesktop(GetCurrentThreadId())); }
    finally { CloseDesktop(input); }
  }
}
'@
`;
const consoleState = String.raw`$console = [Desktop]::WTSGetActiveConsoleSessionId()
$current = [Diagnostics.Process]::GetCurrentProcess().SessionId
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.IsSystem -or $identity.User.Value -in @('S-1-5-19','S-1-5-20')) { throw 'Interactive user required' }
if ($current -eq $console -and ![Desktop]::OwnsConsole($console)) { throw 'Different console user' }
`;

const consoleProbe = consoleTypes + consoleState;

const windowsKeys = [
  "SystemRoot",
  "WINDIR",
  "Path",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "SystemDrive",
  "ComSpec",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "PATHEXT",
];

async function probeWindowsConsole(env: NodeJS.ProcessEnv, query: string, signal?: AbortSignal) {
  const result = await runExec(
    getWindowsPowerShellExePath(env),
    buildEncodedPowerShellArgs(consoleProbe + query),
    {
      baseEnv: resolveDiagnosticProcessEnv(env, "win32"),
      timeoutMs: resolveTimeoutMs("desktop.windows-console", 10_000),
      logOutput: false,
      signal,
    },
  ).catch(() => undefined);
  signal?.throwIfAborted();
  return result?.stdout.trim();
}

function unavailable() {
  return new Error(
    "COMPUTER_DRIVER_UNAVAILABLE: Start the desktop check in the signed-in Windows worker, unlock the Gateway computer and retry.",
  );
}

function activeConsole(id: string | undefined) {
  const login = id?.match(/^([1-9][0-9]{0,9})(?:[.]([1-9][0-9]{0,18}))?$/u);
  if (!login) {
    throw unavailable();
  }
  const birth = login[2] ? ` -and [Desktop]::Login($current) -eq ${login[2]}L` : "";
  return `$current -eq ${login[1]} -and $current -eq $console -and [Environment]::UserInteractive -and [Desktop]::Unlocked()${birth}`;
}

export async function assertWindowsComputerSession(
  env: NodeJS.ProcessEnv,
  id: string | undefined,
  signal?: AbortSignal,
) {
  const script = `if (${activeConsole(id)}) { 'active' }`;
  if ((await probeWindowsConsole(env, script, signal)) !== "active") {
    throw unavailable();
  }
}

export function createWindowsLoginProbe(env: NodeJS.ProcessEnv, login: string) {
  if (!login.includes(".")) {
    throw unavailable();
  }
  const script = `$ProgressPreference = 'SilentlyContinue'
${consoleTypes}
$reader = [Console]::OpenStandardInput()
$writer = [Console]::OpenStandardOutput()
while ($reader.ReadByte() -eq 49) {
  ${consoleState}
  if (!(${activeConsole(login)})) { exit 1 }
  $writer.WriteByte(49)
  $writer.Flush()
}`;
  const stopped = new AbortController();
  let child: Promise<OwnedStdioProcess> | undefined;
  let cleanup: Promise<void> | undefined;
  function stop() {
    if (stopped.signal.aborted) {
      return;
    }
    stopped.abort(unavailable());
    cleanup = child?.then(async (probe) => {
      await closeOwnedStdioProcess(probe, { force: true });
      if ((await probe.waitForExtinction?.())?.status !== "confirmed") {
        throw new Error("Windows desktop login probe cleanup was not confirmed.");
      }
    });
    void cleanup?.catch(() => {});
  }
  let pending: Deferred | undefined;
  let tail = Promise.resolve();
  async function start() {
    const process = await createOwnedStdioProcess({
      argv: [getWindowsPowerShellExePath(env), ...buildEncodedPowerShellArgs(script)],
      env: resolveDiagnosticProcessEnv(env, "win32"),
      exactEnv: true,
      abortSignal: stopped.signal,
    });
    process.onExit(stop);
    process.onError(stop);
    process.onStderr(stop);
    process.onStdout((chunk) => {
      if (chunk !== "1" || !pending) {
        stop();
        return;
      }
      pending.resolve();
      pending = undefined;
    });
    return process;
  }
  return {
    async check(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const deadline = AbortSignal.timeout(resolveTimeoutMs("desktop.windows-console", 10_000));
      const active = AbortSignal.any(
        signal ? [signal, stopped.signal, deadline] : [stopped.signal, deadline],
      );
      const run = tail.then(async () => {
        active.throwIfAborted();
        const probe = await (child ??= start());
        active.throwIfAborted();
        if (!probe.stdin) {
          throw unavailable();
        }
        const reply = createDeferredCore();
        pending = reply;
        probe.stdin.write("1", (error) => {
          if (error) {
            stop();
          }
        });
        await racePromiseWithAbortSignal(reply.promise, active);
        active.throwIfAborted();
      });
      tail = run.catch(stop);
      try {
        await racePromiseWithAbortSignal(run, active);
        active.throwIfAborted();
      } catch {
        stop();
        signal?.throwIfAborted();
        throw unavailable();
      }
    },
    async close() {
      stop();
      await cleanup;
    },
  };
}

const runWorker = String.raw`
$login = 0
if ($current -and $current -eq $console) {
  try { $login = [Desktop]::Login($current) } catch {}
}
if (!$login -or ($expectedLogin -and $expectedLogin -ne $login) -or $current -ne $console -or ![Environment]::UserInteractive -or ![Desktop]::Unlocked()) {
  $errorLine = [Text.Encoding]::UTF8.GetBytes('{"type":"error","message":"COMPUTER_DRIVER_UNAVAILABLE: Unlock the local Windows desktop as the Gateway user, close secure prompts and retry."}' + [char]10)
  $sink.Write($errorLine, 0, $errorLine.Length)
  $sink.Flush()
  if ($source -is [IO.Pipes.NamedPipeClientStream]) { $sink.WriteByte(0) }
  exit 1
}
$launch = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('@launch@')) | ConvertFrom-Json
$start = [Diagnostics.ProcessStartInfo]::new($launch.exe, ($launch.args + " --desktop-login=$current.$login"))
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$keep = '${windowsKeys.join(",")}'.Split(',')
foreach ($key in @($start.EnvironmentVariables.Keys)) {
  if ($key -notin $keep) { $start.EnvironmentVariables.Remove($key) }
}
foreach ($key in $launch.profile.psobject.Properties) { $start.EnvironmentVariables[$key.Name] = $key.Value }
$worker = [Diagnostics.Process]::Start($start)
try {
  if ($source -is [IO.Pipes.NamedPipeClientStream]) {
    $line = [Text.Encoding]::UTF8.GetBytes('{"type":"worker","pid":' + $worker.Id + '}' + [char]10)
    $sink.Write($line, 0, $line.Length)
    $sink.Flush()
  }
  $send = [Desktop]::ForwardInput($source, $worker.StandardInput.BaseStream)
  $receive = $worker.StandardOutput.BaseStream.CopyToAsync($sink)
  if ([Threading.Tasks.Task]::WaitAny($send, $receive) -eq 0) { $worker.StandardInput.Close() }
  if (!$receive.Wait(@drain@)) { throw 'Worker did not stop' }
  if (!$worker.WaitForExit(@exit@) -or $worker.ExitCode -ne 0) { throw 'Worker stopped' }
} finally {
  if (!$worker.HasExited) { $worker.Kill() }
  $worker.Dispose()
}
`;

const relay = String.raw`
if ($current -eq $console) { throw 'Console changed' }
$expectedLogin = [Desktop]::Login($console)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$name = '@task@'
$acl = [IO.Pipes.PipeSecurity]::new()
$acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-2'), 'FullControl', 'Deny'))
$acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid, 'FullControl', 'Allow'))
$pipe = [IO.Pipes.NamedPipeServerStream]::new($name, 'InOut', 1, 'Byte', 'Asynchronous', 65536, 65536, $acl)
try {
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $folder = $scheduler.GetFolder('\')
  $task = $scheduler.NewTask(0)
  $task.RegistrationInfo.Description = '@owner@'
  $task.Principal.UserId = $sid.Value
  $task.Principal.LogonType = 3
  $task.Principal.RunLevel = 0
  $task.Settings.AllowDemandStart = $true
  $task.Settings.DisallowStartIfOnBatteries = $false
  $task.Settings.StopIfGoingOnBatteries = $false
  $action = $task.Actions.Create(0)
  $action.Path = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  $client = @'
if ($identity.User.Value -ne '@user@' -or $current -ne @session@) { exit 1 }
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '@name@', 'InOut', 'Asynchronous', 'Identification')
$pipe.Connect(@connect@)
[uint32]$server = 0
if (![Desktop]::GetNamedPipeServerProcessId($pipe.SafePipeHandle.DangerousGetHandle(), [ref]$server) -or $server -ne @server@) { exit 1 }
$expectedLogin = @login@L
$source = $sink = $pipe
'@
  $script = $probe.ToString() + $client.Replace('@login@', [string]$expectedLogin).Replace('@user@', $sid.Value).Replace('@session@', [string]$console).Replace('@name@', $name).Replace('@server@', [string]$PID) + $body.ToString()
  $script += [Environment]::NewLine + '$pipe.WriteByte(0)'
  $action.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $registered = $folder.RegisterTaskDefinition($name, $task, 2, $sid.Value, $null, 3)
  try {
    $pending = $pipe.BeginWaitForConnection($null, $null)
    $requested = $true
    try {
      $null = $registered.RunEx($null, 4, $console, $null)
    } catch {
      $cause = $_.Exception.GetBaseException()
      if ($cause.HResult -in @(0x80041320, 0x80041326, 0x80041328)) { $requested = $false }
      throw
    }
    if (!$pending.AsyncWaitHandle.WaitOne(@accept@)) { throw 'Login unavailable' }
    $pipe.EndWaitForConnection($pending)
    [uint32]$clientSession = 0
    if (![Desktop]::GetNamedPipeClientSessionId($pipe.SafePipeHandle.DangerousGetHandle(), [ref]$clientSession) -or $clientSession -ne $console) { throw 'Console changed' }
  } finally { $folder.DeleteTask($name, 0) }
  $send = $source.CopyToAsync($pipe)
  $receive = [Desktop]::Relay($pipe, $sink)
  if ([Threading.Tasks.Task]::WaitAny($send, $receive) -ne 1) { throw 'Gateway disconnected' }
  $receive.GetAwaiter().GetResult() | Out-Null
  [Console]::WriteLine('{"type":"relayStopped"}')
} finally { $pipe.Dispose() }
`;

const incomplete = new Set<() => Promise<void>>();

export async function prepareWindowsComputerLaunch(
  { argv, env }: NativeComputerLaunch,
  signal?: AbortSignal,
): Promise<PreparedComputerLaunch> {
  for (const retry of incomplete) {
    signal?.throwIfAborted();
    await retry();
  }
  const task = "OpenClaw-Computer-" + randomUUID();
  const owner = randomUUID();
  const shell = getWindowsPowerShellExePath(env);
  const baseEnv = resolveDiagnosticProcessEnv(env, "win32");
  const [exe, ...args] = argv;
  if (!exe || argv.some((arg) => /["\r\n\0]/u.test(arg) || arg.endsWith("\\"))) {
    throw new Error("Invalid Windows computer worker path");
  }
  const route = await probeWindowsConsole(
    env,
    "if ($current -eq $console) { 'direct' } else { 'relay' }",
    signal,
  );
  if (route !== "direct" && route !== "relay") {
    throw new Error(
      "COMPUTER_DRIVER_UNAVAILABLE: Could not verify the Windows console. Sign in locally as the Gateway user and retry.",
    );
  }
  const profile = computerWorkerProfileEnv(env);
  if (profile.HOME) {
    profile.HOME = resolveOsHomeDir(env);
  }
  if (profile.OPENCLAW_HOME) {
    profile.OPENCLAW_HOME = resolveEffectiveHomeDir(env);
  }
  if (profile.OPENCLAW_STATE_DIR?.trim()) {
    profile.OPENCLAW_STATE_DIR = resolveStateDir(env);
  }
  if (profile.OPENCLAW_CONFIG_PATH?.trim()) {
    profile.OPENCLAW_CONFIG_PATH = resolveConfigPath(env);
  }
  if (profile.OPENCLAW_INCLUDE_ROOTS) {
    const roots = resolveIncludeRoots(env);
    if (roots.some((root) => root.includes(path.delimiter))) {
      throw new Error(
        "COMPUTER_DRIVER_UNAVAILABLE: Use config include directories without a path list separator.",
      );
    }
    profile.OPENCLAW_INCLUDE_ROOTS = roots.join(path.delimiter);
  }
  const launch = Buffer.from(
    JSON.stringify({ exe, args: args.map((arg) => `"${arg}"`).join(" "), profile }),
  ).toString("base64");
  const body = runWorker
    .replace("@launch@", launch)
    .replace("@drain@", String(resolveTimeoutMs("desktop.windows-drain", 10_000)))
    .replace("@exit@", String(resolveTimeoutMs("desktop.windows-exit", 5_000)));
  const scheduled = () =>
    relay
      .replace("@task@", task)
      .replace("@owner@", owner)
      .replace("@connect@", String(resolveTimeoutMs("desktop.windows-connect", 10_000)))
      .replace("@accept@", String(resolveTimeoutMs("desktop.windows-accept", 20_000)));
  const command = `
$source = [Console]::OpenStandardInput()
$sink = [Console]::OpenStandardOutput()
$requested = $false
try {
$probe = {
${consoleProbe}
}
$body = {
${body}
}
. $probe
if (!$console -or $console -eq [uint32]::MaxValue) { throw 'No console' }
${route === "direct" ? ". $body" : scheduled()}
} catch {
  ${route === "relay" ? `if (!$requested) { [Console]::WriteLine('{"type":"relayStopped"}') }` : ""}
  [Console]::WriteLine('{"type":"error","message":"COMPUTER_DRIVER_UNAVAILABLE: Sign in locally as the Gateway user, unlock Windows, close any secure prompt and retry. Check Task Scheduler and Windows PowerShell if this persists."}')
  exit 1
}`;
  const commandLine = [shell, ...buildEncodedPowerShellArgs(command)];
  if (commandLine.join(" ").length >= 32760) {
    throw new Error(
      "COMPUTER_DRIVER_UNAVAILABLE: Windows desktop launch paths exceed the command line limit.",
    );
  }
  if (route === "direct") {
    return { argv: commandLine, env: baseEnv };
  }
  let proof: { acknowledged: boolean; workerPid?: number } | undefined;
  const cleanup = async () => {
    const script = String.raw`
$ErrorActionPreference = 'Stop'
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
try { $entry = $folder.GetTask('${task}') } catch {
  $cause = $_.Exception.GetBaseException()
  if ($cause.HResult -eq -2147024894) { exit 0 }
  throw
}
if ($entry.Definition.RegistrationInfo.Description -ne '${owner}' -or $entry.Definition.Principal.UserId -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'Task ownership changed' }
if ($entry.State -eq 4) { $entry.Stop(0) }
$folder.DeleteTask('${task}', 0)
`;
    try {
      await runExec(shell, buildEncodedPowerShellArgs(script), {
        baseEnv,
        timeoutMs: resolveTimeoutMs("desktop.windows-cleanup", 10_000),
        logOutput: false,
      });
      if (
        proof &&
        !proof.acknowledged &&
        (!proof.workerPid || !isWindowsProcessDefinitelyExited(proof.workerPid))
      ) {
        throw new Error("Windows worker exit is unconfirmed");
      }
      incomplete.delete(cleanup);
    } catch {
      incomplete.add(cleanup);
      if (proof && !proof.acknowledged && proof.workerPid === undefined) {
        throw Object.assign(
          new Error(
            "COMPUTER_DRIVER_UNAVAILABLE: Could not confirm Windows desktop cleanup. Verify that the previous desktop helper has stopped, then restart the Gateway. If you cannot verify this, restart Windows instead.",
          ),
          { reason: "windowsCleanupUnconfirmed" },
        );
      }
      throw new Error(
        "COMPUTER_DRIVER_UNAVAILABLE: Could not confirm Windows desktop cleanup. Check the previous desktop helper and Task Scheduler before retrying.",
      );
    }
  };
  return {
    argv: commandLine,
    env: baseEnv,
    cleanup(exit) {
      proof ??= exit;
      return cleanup();
    },
  };
}

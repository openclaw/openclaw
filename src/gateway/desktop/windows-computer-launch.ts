import { randomUUID } from "node:crypto";
import path from "node:path";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../../config/gateway-env-selection.js";
import { resolveConfigPath, resolveIncludeRoots, resolveStateDir } from "../../config/paths.js";
import { resolveEffectiveHomeDir, resolveOsHomeDir } from "../../infra/home-dir.js";
import { resolveDiagnosticProcessEnv } from "../../infra/process-env.js";
import { getWindowsPowerShellExePath } from "../../infra/windows-install-roots.js";
import { buildEncodedPowerShellArgs } from "../../infra/windows-powershell-spawn.js";
import { runExec } from "../../process/exec.js";
import type { NativeComputerLaunch, PreparedComputerLaunch } from "./computer-launch.js";

const consoleProbe = String.raw`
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
$console = [Desktop]::WTSGetActiveConsoleSessionId()
$current = [Diagnostics.Process]::GetCurrentProcess().SessionId
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.IsSystem -or $identity.User.Value -in @('S-1-5-19','S-1-5-20')) { throw 'Interactive user required' }
if ($current -eq $console -and ![Desktop]::OwnsConsole($console)) { throw 'Different console user' }
`;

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
      timeoutMs: 10000,
      logOutput: false,
      signal,
    },
  ).catch(() => undefined);
  signal?.throwIfAborted();
  return result?.stdout.trim();
}

export async function assertWindowsComputerSession(
  env: NodeJS.ProcessEnv,
  id: string | undefined,
  signal?: AbortSignal,
) {
  if (id && /^[1-9][0-9]{0,9}$/u.test(id)) {
    const script = `if ($current -eq ${id} -and $current -eq $console -and [Environment]::UserInteractive -and [Desktop]::Unlocked()) { 'active' }`;
    if ((await probeWindowsConsole(env, script, signal)) === "active") {
      return;
    }
  }
  throw new Error(
    "COMPUTER_DRIVER_UNAVAILABLE: Start the desktop check in the signed-in Windows worker, unlock the Gateway computer and retry.",
  );
}

const runWorker = String.raw`
if (!$current -or $current -ne $console -or ![Environment]::UserInteractive -or ![Desktop]::Unlocked()) {
  $errorLine = [Text.Encoding]::UTF8.GetBytes('{"type":"error","message":"COMPUTER_DRIVER_UNAVAILABLE: Unlock the local Windows desktop as the Gateway user, close secure prompts and retry."}' + [char]10)
  $sink.Write($errorLine, 0, $errorLine.Length)
  $sink.Flush()
  exit 1
}
$launch = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('@launch@')) | ConvertFrom-Json
$start = [Diagnostics.ProcessStartInfo]::new($launch.exe, ($launch.args + " --desktop-login=$current"))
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
  $send = [Desktop]::ForwardInput($source, $worker.StandardInput.BaseStream)
  $receive = $worker.StandardOutput.BaseStream.CopyToAsync($sink)
  if ([Threading.Tasks.Task]::WaitAny($send, $receive) -eq 0) { $worker.StandardInput.Close() }
  if (!$receive.Wait(10000)) { throw 'Worker did not stop' }
  if (!$worker.WaitForExit(5000) -or $worker.ExitCode -ne 0) { throw 'Worker stopped' }
} finally {
  if (!$worker.HasExited) { $worker.Kill() }
  $worker.Dispose()
}
`;

const relay = String.raw`
if ($current -eq $console) { throw 'Console changed' }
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
$pipe.Connect(10000)
[uint32]$server = 0
if (![Desktop]::GetNamedPipeServerProcessId($pipe.SafePipeHandle.DangerousGetHandle(), [ref]$server) -or $server -ne @server@) { exit 1 }
$source = $sink = $pipe
'@
  $script = $probe.ToString() + $client.Replace('@user@', $sid.Value).Replace('@session@', [string]$console).Replace('@name@', $name).Replace('@server@', [string]$PID) + $body.ToString()
  $script += [Environment]::NewLine + '$pipe.WriteByte(0)'
  $action.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $registered = $folder.RegisterTaskDefinition($name, $task, 2, $sid.Value, $null, 3)
  try {
    $pending = $pipe.BeginWaitForConnection($null, $null)
    $null = $registered.RunEx($null, 4, $console, $null)
    if (!$pending.AsyncWaitHandle.WaitOne(20000)) { throw 'Login unavailable' }
    $pipe.EndWaitForConnection($pending)
    [uint32]$clientSession = 0
    if (![Desktop]::GetNamedPipeClientSessionId($pipe.SafePipeHandle.DangerousGetHandle(), [ref]$clientSession) -or $clientSession -ne $console) { throw 'Console changed' }
  } finally { $folder.DeleteTask($name, 0) }
  $send = $source.CopyToAsync($pipe)
  $receive = [Desktop]::Relay($pipe, $sink)
  if ([Threading.Tasks.Task]::WaitAny($send, $receive) -ne 1) { throw 'Gateway disconnected' }
  $receive.GetAwaiter().GetResult() | Out-Null
} finally { $pipe.Dispose() }
`;

export function computerWorkerProfileEnv(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    [
      "HOME",
      "OPENCLAW_HOME",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_PROFILE",
      "OPENCLAW_INCLUDE_ROOTS",
    ]
      .filter((key) => GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key) && env[key])
      .map((key) => [key, env[key]]),
  );
}

export async function prepareWindowsComputerLaunch(
  { argv, env }: NativeComputerLaunch,
  signal?: AbortSignal,
): Promise<PreparedComputerLaunch> {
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
  const body = runWorker.replace("@launch@", launch);
  const command = `
$source = [Console]::OpenStandardInput()
$sink = [Console]::OpenStandardOutput()
try {
$probe = {
${consoleProbe}
}
$body = {
${body}
}
. $probe
if (!$console -or $console -eq [uint32]::MaxValue) { throw 'No console' }
${route === "direct" ? ". $body" : relay.replace("@task@", task).replace("@owner@", owner)}
} catch {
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
  return {
    argv: commandLine,
    env: baseEnv,
    async cleanup() {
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
          timeoutMs: 10000,
          logOutput: false,
        });
      } catch {
        throw new Error(
          "COMPUTER_DRIVER_UNAVAILABLE: Could not confirm Windows desktop task cleanup. Retry after checking Task Scheduler.",
        );
      }
    },
  };
}

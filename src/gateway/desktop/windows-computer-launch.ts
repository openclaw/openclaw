import { getWindowsPowerShellExePath } from "../../infra/windows-install-roots.js";
import type { NativeComputerLaunch } from "./native-computer-launch.js";

const consoleProbe = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Desktop {
  [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("kernel32.dll")] public static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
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
if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) { throw 'Interactive user required' }
`;

const runWorker = String.raw`
if (!$current -or $current -ne $console -or ![Environment]::UserInteractive -or ![Desktop]::Unlocked()) {
  $errorLine = [Text.Encoding]::UTF8.GetBytes('{"type":"error","message":"COMPUTER_DRIVER_UNAVAILABLE: Unlock the local Windows desktop as the Gateway user, close secure prompts and retry."}' + [char]10)
  $sink.Write($errorLine, 0, $errorLine.Length)
  $sink.Flush()
  exit 1
}
$launch = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('@launch@')) | ConvertFrom-Json
$start = [Diagnostics.ProcessStartInfo]::new($launch.exe, $launch.args)
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
foreach ($key in $launch.profile.psobject.Properties) { $start.EnvironmentVariables[$key.Name] = $key.Value }
$worker = [Diagnostics.Process]::Start($start)
try {
  $send = $source.CopyToAsync($worker.StandardInput.BaseStream)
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
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$name = 'OpenClaw-Computer-' + [guid]::NewGuid().ToString('N')
$acl = [IO.Pipes.PipeSecurity]::new()
$acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-2'), 'FullControl', 'Deny'))
$acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid, 'FullControl', 'Allow'))
$pipe = [IO.Pipes.NamedPipeServerStream]::new($name, 'InOut', 1, 'Byte', 'Asynchronous', 65536, 65536, $acl)
try {
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $folder = $scheduler.GetFolder('\')
  $task = $scheduler.NewTask(0)
  $task.Principal.UserId = $sid.Value
  $task.Principal.LogonType = 3
  $task.Principal.RunLevel = 0
  $task.Settings.AllowDemandStart = $true
  $task.Settings.DisallowStartIfOnBatteries = $false
  $task.Settings.StopIfGoingOnBatteries = $false
  $action = $task.Actions.Create(0)
  $action.Path = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  $client = @'
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '@name@', 'InOut', 'Asynchronous', 'Identification')
$pipe.Connect(10000)
[uint32]$server = 0
if (![Desktop]::GetNamedPipeServerProcessId($pipe.SafePipeHandle.DangerousGetHandle(), [ref]$server) -or $server -ne @server@) { exit 1 }
$source = $sink = $pipe
'@
  $script = $probe.ToString() + $client.Replace('@name@', $name).Replace('@server@', [string]$PID) + $body.ToString()
  $action.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $registered = $folder.RegisterTaskDefinition($name, $task, 2, $sid.Value, $null, 3)
  try {
    $pending = $pipe.BeginWaitForConnection($null, $null)
    $null = $registered.RunEx($null, 4, $console, $null)
    if (!$pending.AsyncWaitHandle.WaitOne(20000)) { throw 'Login unavailable' }
    $pipe.EndWaitForConnection($pending)
  } finally { $folder.DeleteTask($name, 0) }
  $send = $source.CopyToAsync($pipe)
  $receive = $pipe.CopyToAsync($sink)
  if ([Threading.Tasks.Task]::WaitAny($send, $receive) -eq 1) { $receive.GetAwaiter().GetResult() | Out-Null }
} finally { $pipe.Dispose() }
`;

export function windowsComputerArgv({ argv, env }: NativeComputerLaunch): string[] {
  const [exe, ...args] = argv;
  if (!exe || argv.some((arg) => /["\r\n\0]/u.test(arg) || arg.endsWith("\\"))) {
    throw new Error("Invalid Windows computer worker path");
  }
  const profile = Object.fromEntries(
    ["OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_PROFILE"]
      .filter((key) => env[key])
      .map((key) => [key, env[key]]),
  );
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
if ($current -eq $console) {
  . $body
} else {
${relay}
}
} catch {
  [Console]::WriteLine('{"type":"error","message":"COMPUTER_DRIVER_UNAVAILABLE: Sign in locally as the Gateway user, unlock Windows, close any secure prompt and retry. Check Task Scheduler and Windows PowerShell if this persists."}')
  exit 1
}`;
  return [
    getWindowsPowerShellExePath(env),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(command, "utf16le").toString("base64"),
  ];
}

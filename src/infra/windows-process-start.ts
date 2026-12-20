import { spawnSync } from "node:child_process";
import path from "node:path";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { resolveDiagnosticProcessEnv, resolveEnvironmentValue } from "./process-env.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
export const WINDOWS_PROCESS_START_TIMEOUT_MS = 10_000;
const DEFAULT_WINDOWS_SYSTEM_ROOT = "C:\\Windows";
declare const SEALED_RUNTIME_BUILD: boolean;
function readNativeProcessStartTime(pid: number): number | null | undefined | "access-denied" {
  if (
    process.platform !== "win32" ||
    (typeof SEALED_RUNTIME_BUILD === "boolean" && SEALED_RUNTIME_BUILD)
  ) {
    return undefined;
  }
  try {
    const identity = readProcessIdentity(pid);
    return identity && !identity.exited ? Math.floor(identity.startTimeMicros / 1000) : null;
  } catch (error) {
    return error instanceof ProcSafeError && error.code === "access-denied"
      ? "access-denied"
      : undefined;
  }
}

export function isWindowsProcessDefinitelyExited(pid: number): boolean {
  return readNativeProcessStartTime(pid) === null;
}

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  const configured =
    resolveEnvironmentValue(env, "SystemRoot", "win32") ??
    resolveEnvironmentValue(env, "WINDIR", "win32");
  if (!configured) {
    return DEFAULT_WINDOWS_SYSTEM_ROOT;
  }
  const normalized = path.win32.normalize(configured);
  return /^[A-Za-z]:\\/.test(normalized) && !normalized.startsWith("\\\\")
    ? normalized
    : DEFAULT_WINDOWS_SYSTEM_ROOT;
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function windowsWmicPath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(windowsSystemRoot(env), "System32", "wbem", "wmic.exe");
}

export function decodeWindowsProcessOutput(output: Buffer | string): string {
  if (!Buffer.isBuffer(output)) {
    return output;
  }
  return output.length >= 2 && output[0] === 0xff && output[1] === 0xfe
    ? output.toString("utf16le")
    : output.toString("utf8");
}

function parseWindowsProcessStartTime(raw: Buffer | string): number | null {
  const lines = decodeWindowsProcessOutput(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const value =
    lines
      .find((line) => line.toLowerCase().startsWith("creationdate="))
      ?.slice("creationdate=".length)
      .trim() ??
    lines.find((line) => line.toLowerCase() !== "creationdate") ??
    "";
  const parsedIso = Date.parse(value);
  if (Number.isFinite(parsedIso)) {
    return parsedIso;
  }
  const dmtf = value.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-])(\d{3})$/);
  if (!dmtf) {
    return null;
  }
  const [, year, month, day, hour, minute, second, microseconds, offsetSign, offset] = dmtf;
  const localTimeMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Math.floor(Number(microseconds) / 1000),
  );
  const offsetMs = Number(offset) * 60_000 * (offsetSign === "+" ? 1 : -1);
  return localTimeMs - offsetMs;
}

function readHandleProcessStartTime(
  pid: number,
  deadline: number,
  env: NodeJS.ProcessEnv,
): number | null {
  const budgetMs = Math.ceil(deadline - performance.now());
  if (budgetMs <= 0) {
    return null;
  }
  const powershell = spawnSync(
    windowsPowerShellPath(env),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$process = [System.Diagnostics.Process]::GetProcessById(${pid}); try { [Console]::Out.Write($process.StartTime.ToUniversalTime().ToString("o")) } finally { $process.Dispose() }`,
    ],
    {
      encoding: "utf8",
      env: resolveDiagnosticProcessEnv(env, "win32"),
      timeout: Math.min(budgetMs, DEFAULT_TIMEOUT_MS),
      windowsHide: true,
    },
  );
  return !powershell.error && powershell.status === 0
    ? parseWindowsProcessStartTime(powershell.stdout)
    : null;
}

function readWmiProcessStartTime(
  pid: number,
  deadline: number,
  env: NodeJS.ProcessEnv,
): number | null {
  const remainingMs = Math.ceil(deadline - performance.now());
  if (remainingMs <= 0) {
    return null;
  }
  const wmic = spawnSync(
    windowsWmicPath(env),
    ["process", "where", `ProcessId=${pid}`, "get", "CreationDate", "/value"],
    {
      env: resolveDiagnosticProcessEnv(env, "win32"),
      timeout: remainingMs,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (!wmic.error && wmic.status === 0) {
    const startTime = parseWindowsProcessStartTime(wmic.stdout);
    if (startTime !== null) {
      return startTime;
    }
  }
  const cimBudgetMs = Math.ceil(deadline - performance.now());
  if (cimBudgetMs <= 0) {
    return null;
  }
  const cim = spawnSync(
    windowsPowerShellPath(env),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$process = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue; if ($process -ne $null) { [Console]::Out.Write($process.CreationDate.ToUniversalTime().ToString("o", [System.Globalization.CultureInfo]::InvariantCulture)) }`,
    ],
    {
      encoding: "utf8",
      env: resolveDiagnosticProcessEnv(env, "win32"),
      timeout: Math.min(cimBudgetMs, DEFAULT_TIMEOUT_MS),
      windowsHide: true,
    },
  );
  return !cim.error && cim.status === 0 ? parseWindowsProcessStartTime(cim.stdout) : null;
}

export function readWindowsProcessStartTimeSync(
  pid: number,
  timeoutMs = WINDOWS_PROCESS_START_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffff_ffff) {
    return null;
  }
  const deadline = performance.now() + timeoutMs;
  const nativeStartTime = readNativeProcessStartTime(pid);
  if (nativeStartTime !== undefined && nativeStartTime !== "access-denied") {
    return nativeStartTime;
  }
  if (nativeStartTime === "access-denied" && timeoutMs >= 2 * DEFAULT_TIMEOUT_MS) {
    return (
      readWmiProcessStartTime(pid, deadline - DEFAULT_TIMEOUT_MS, env) ??
      readHandleProcessStartTime(pid, deadline, env)
    );
  }
  return (
    readHandleProcessStartTime(pid, deadline, env) ?? readWmiProcessStartTime(pid, deadline, env)
  );
}

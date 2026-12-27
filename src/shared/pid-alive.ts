import childProcess from "node:child_process";
import fsSync from "node:fs";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { listProcesses } from "@openclaw/proc-safe/inspect";
import { resolveTimeoutMs } from "../config/timeout-defaults.ts";
import { isErrno } from "../infra/errno.ts";
import { resolveDiagnosticProcessEnv } from "../infra/process-env.ts";
import { readWindowsProcessStartTimeSync } from "../infra/windows-process-start.ts";
import { readFreeBsdProcessStartTime } from "./freebsd-process-identity.ts";

const getProcessStartTimeoutMs = () => resolveTimeoutMs("shared.pid-alive.process-start", 1000);
declare const SEALED_RUNTIME_BUILD: boolean;
function readDarwinNativeIdentity(
  pid: number,
): { startedAt: number; startTimeMicros: number } | null | undefined {
  if (
    process.platform !== "darwin" ||
    (typeof SEALED_RUNTIME_BUILD === "boolean" && SEALED_RUNTIME_BUILD)
  ) {
    return undefined;
  }
  try {
    const identity = readProcessIdentity(pid);
    return identity && !identity.exited
      ? {
          startedAt: Math.floor(identity.startTimeMicros / 1_000_000),
          startTimeMicros: identity.startTimeMicros,
        }
      : null;
  } catch {
    return undefined;
  }
}

type SignalProbe = "success" | "EPERM" | "ESRCH" | "unknown";

function probePid(pid: number): SignalProbe {
  try {
    process.kill(pid, 0);
    return "success";
  } catch (error) {
    const code = isErrno(error) ? error.code : undefined;
    return code === "EPERM" || code === "ESRCH" ? code : "unknown";
  }
}

function readNativeLiveness(pid: number, probe: SignalProbe): boolean | undefined {
  if (
    !["darwin", "win32", "freebsd"].includes(process.platform) ||
    (typeof SEALED_RUNTIME_BUILD === "boolean" && SEALED_RUNTIME_BUILD)
  ) {
    return undefined;
  }
  try {
    const identity = readProcessIdentity(pid);
    return identity !== null && !identity.exited;
  } catch (error) {
    if (!(error instanceof ProcSafeError)) {
      return true;
    }
    if (error.code === "helper-unavailable" || error.code === "unsupported-platform") {
      return undefined;
    }
    if (probe === "EPERM" && process.platform === "win32" && error.code === "access-denied") {
      try {
        return listProcesses({ pids: [pid], timeoutMs: getProcessStartTimeoutMs() }).length > 0;
      } catch {}
    }
    return true;
  }
}
export const MAX_ANCESTOR_WALK_DEPTH = 32;

let selfStartTime: number | null = null;

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

function hasLinuxProcfs(): boolean {
  return process.platform === "linux" || process.platform === "android";
}

function isOwnNamespaceStatus(status: string): boolean {
  return status.match(/^NSpid:[ \t]+(\d+)[ \t]*$/m)?.[1] === String(process.pid);
}

function hasOwnNamespaceProcfs(): boolean {
  if (!hasLinuxProcfs()) {
    return false;
  }
  try {
    return isOwnNamespaceStatus(fsSync.readFileSync("/proc/self/status", "utf8"));
  } catch {
    return false;
  }
}

function exitedLinuxStatus(pid: number, status: string): boolean | undefined {
  const state = status.match(/^State:\s+(\S)/m)?.[1];
  const threads = status.match(/^Threads:[ \t]+(\d+)[ \t]*$/m)?.[1];
  if (threads === "0") {
    return undefined;
  }
  const tgid = status.match(/^Tgid:[ \t]+(\d+)[ \t]*$/m)?.[1];
  return (
    (tgid !== undefined && Number(tgid) !== pid) ||
    ((state === "Z" || state === "X") && threads === "1")
  );
}

function isExitedLinuxProcess(pid: number): boolean {
  if (!hasLinuxProcfs()) {
    return false;
  }
  try {
    const exited = exitedLinuxStatus(pid, fsSync.readFileSync(`/proc/${pid}/status`, "utf8"));
    if (exited !== undefined) {
      return exited;
    }
  } catch {}
  return probePid(pid) === "ESRCH";
}

export async function isPidDefinitelyDeadAsync(pid: number): Promise<boolean> {
  if (!hasLinuxProcfs()) {
    return isPidDefinitelyDead(pid);
  }
  if (!isValidPid(pid)) {
    return true;
  }
  const probe = probePid(pid);
  if (probe !== "success" && probe !== "EPERM") {
    return probe === "ESRCH";
  }
  try {
    if (
      probe === "EPERM" &&
      !isOwnNamespaceStatus(await fsSync.promises.readFile("/proc/self/status", "utf8"))
    ) {
      return false;
    }
    const exited = exitedLinuxStatus(
      pid,
      await fsSync.promises.readFile(`/proc/${pid}/status`, "utf8"),
    );
    if (exited !== undefined) {
      return exited;
    }
  } catch {}
  return probePid(pid) === "ESRCH";
}

export function isPidAlive(pid: number): boolean {
  if (!isValidPid(pid)) {
    return false;
  }
  const probe = probePid(pid);
  if (probe === "unknown") {
    return false;
  }
  return readNativeLiveness(pid, probe) ?? (probe !== "ESRCH" && !isExitedLinuxProcess(pid));
}

export function isPidDefinitelyDead(pid: number): boolean {
  if (!isValidPid(pid)) {
    return true;
  }
  const probe = probePid(pid);
  if (
    probe === "unknown" ||
    (probe === "EPERM" && process.platform !== "win32" && !hasOwnNamespaceProcfs())
  ) {
    return false;
  }
  const native = readNativeLiveness(pid, probe);
  return native === undefined
    ? (probe === "ESRCH" && process.platform !== "freebsd") || isExitedLinuxProcess(pid)
    : !native;
}

function getDarwinProcessStartTime(
  pid: number,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): number | null {
  const started = performance.now();
  const native = readDarwinNativeIdentity(pid);
  if (native !== undefined) {
    return native?.startedAt ?? null;
  }
  const remainingMs =
    timeoutMs === undefined
      ? getProcessStartTimeoutMs()
      : Math.ceil(timeoutMs - (performance.now() - started));
  if (remainingMs <= 0) {
    return null;
  }
  try {
    const startedAt = childProcess
      .execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...resolveDiagnosticProcessEnv(env), LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: remainingMs,
        killSignal: "SIGKILL",
      })
      .trim();
    const startedAtMs = Date.parse(`${startedAt} UTC`);
    return Number.isFinite(startedAtMs) ? Math.floor(startedAtMs / 1000) : null;
  } catch {
    return null;
  }
}

export function parseLinuxProcessStat(
  pid: number,
  stat: string,
): { parentPid: number; startedAt: number } | null {
  const commEndIndex = stat.lastIndexOf(")");
  if (commEndIndex < 0 || !stat.startsWith(`${pid} (`)) {
    return null;
  }
  const afterComm = stat.slice(commEndIndex + 1).trimStart();
  const fields = afterComm.split(/\s+/);
  const firstFieldAfterComm = 3;
  const starttime = Number(fields[22 - firstFieldAfterComm]);
  const parentPid = Number(fields[4 - firstFieldAfterComm]);
  return Number.isSafeInteger(starttime) &&
    starttime >= 0 &&
    Number.isSafeInteger(parentPid) &&
    parentPid >= 0
    ? { parentPid, startedAt: starttime }
    : null;
}

export function readLinuxProcessStat(pid: number): { parentPid: number; startedAt: number } | null {
  if (!isValidPid(pid) || !hasLinuxProcfs()) {
    return null;
  }
  try {
    return parseLinuxProcessStat(pid, fsSync.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

export function getProcessStartTime(pid: number): number | null {
  return readLinuxProcessStat(pid)?.startedAt ?? null;
}

export function getProcessInstanceStartTime(pid: number): number | null {
  if (!isValidPid(pid)) {
    return null;
  }
  if (hasLinuxProcfs()) {
    const startedAt = getProcessStartTime(pid);
    return Number.isSafeInteger(startedAt) ? startedAt : null;
  }
  const native = readDarwinNativeIdentity(pid);
  if (!native) {
    return null;
  }
  const startedAt = native.startTimeMicros;
  return Number.isSafeInteger(startedAt) ? startedAt : null;
}

export function getFileLockProcessStartTime(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs?: number,
): number | null {
  if (!isValidPid(pid)) {
    return null;
  }
  const isSelf = pid === process.pid;
  if (isSelf && selfStartTime !== null) {
    return selfStartTime;
  }
  const startTime =
    process.platform === "darwin"
      ? getDarwinProcessStartTime(pid, env, timeoutMs)
      : process.platform === "win32"
        ? readWindowsProcessStartTimeSync(pid, timeoutMs, env)
        : process.platform === "freebsd"
          ? readFreeBsdProcessStartTime(pid)
          : getProcessStartTime(pid);
  if (isSelf && startTime !== null) {
    selfStartTime = startTime;
  }
  return startTime;
}

import type { ChildProcess } from "node:child_process";
import { hasErrnoCode } from "../infra/errno.js";
import { signalProcessTree } from "./kill-tree.js";
import { scheduleAdoptedChildZombieReapAfterExit } from "./scoped-child-reaper.js";
import {
  isProcessGroupGoneByCensus,
  isProcessGroupGoneByCensusAsync,
} from "./supervisor/service-child-group-ownership.js";

export function shouldDetachChildForProcessTree(): boolean {
  return process.platform !== "win32";
}

const LINUX_PID_MAX_LIMIT = 4_194_304;

export function isDeniedProcessGroupProbe(error: unknown, signal: NodeJS.Signals | 0 = 0): boolean {
  if (process.platform !== "linux" || !hasErrnoCode(error, "EPERM")) {
    return false;
  }
  try {
    process.kill(-(LINUX_PID_MAX_LIMIT + 1), signal);
    return false;
  } catch (canary) {
    return hasErrnoCode(canary, "EPERM");
  }
}

function probeProcessGroup(pgid: number): "gone" | "alive" | "denied" {
  try {
    process.kill(-pgid, 0);
    return "alive";
  } catch (error) {
    if (hasErrnoCode(error, "ESRCH")) {
      return "gone";
    }
    return isDeniedProcessGroupProbe(error) ? "denied" : "alive";
  }
}

export function isProcessGroupGoneByKernel(pgid: number): boolean {
  return probeProcessGroup(pgid) === "gone";
}

export function isProcessGroupGone(pgid: number): boolean {
  const probe = probeProcessGroup(pgid);
  return probe === "gone" || (probe === "denied" && isProcessGroupGoneByCensus(pgid));
}

export async function isProcessGroupGoneAsync(pgid: number): Promise<boolean> {
  const probe = probeProcessGroup(pgid);
  return probe === "gone" || (probe === "denied" && (await isProcessGroupGoneByCensusAsync(pgid)));
}

export async function isChildProcessTreeAliveAsync(
  child: Pick<ChildProcess, "pid">,
): Promise<boolean> {
  if (typeof child.pid !== "number" || child.pid <= 0) {
    return false;
  }
  return shouldDetachChildForProcessTree()
    ? !(await isProcessGroupGoneAsync(child.pid))
    : isChildProcessTreeAlive(child);
}

export function isChildProcessTreeAlive(child: Pick<ChildProcess, "pid">): boolean {
  if (typeof child.pid !== "number" || child.pid <= 0) {
    return false;
  }
  if (shouldDetachChildForProcessTree()) {
    return !isProcessGroupGone(child.pid);
  }
  try {
    process.kill(child.pid, 0);
    return true;
  } catch (error) {
    return !hasErrnoCode(error, "ESRCH");
  }
}

export function signalChildProcessTree(
  child: Pick<ChildProcess, "kill" | "pid" | "exitCode" | "signalCode" | "once">,
  signal: "SIGTERM" | "SIGKILL",
  onComplete?: () => void,
): void {
  if (typeof child.pid === "number" && child.pid > 0) {
    const usedProcessGroup = shouldDetachChildForProcessTree();
    signalProcessTree(child.pid, signal, {
      detached: usedProcessGroup,
      onComplete,
    });
    scheduleAdoptedChildZombieReapAfterExit(child, usedProcessGroup);
    return;
  }

  try {
    child.kill(signal);
  } finally {
    onComplete?.();
  }
}

export function forceKillChildProcessTree(
  child: Pick<ChildProcess, "kill" | "pid" | "exitCode" | "signalCode" | "once">,
): void {
  signalChildProcessTree(child, "SIGKILL");
}

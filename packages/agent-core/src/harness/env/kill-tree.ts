import { spawn, spawnSync } from "node:child_process";
import { opendirSync, readFileSync } from "node:fs";
import { resolvePackageTimeoutMs } from "@openclaw/normalization-core/timeout-defaults";

const MAX_GRACE_MS = 60_000;
const MAX_UNIX_PROCESS_TREE_PIDS = 4096;
const MAX_UNIX_PROCESS_TREE_DEPTH = 128;

type UnixProcessEntry = {
  pid: number;
  identity?: string;
};

type UnixProcessTree = readonly UnixProcessEntry[];

export type KillProcessTreeOptions = {
  graceMs?: number;
  detached?: boolean;
  force?: boolean;
};

export function killProcessTree(
  pid: number,
  opts?: KillProcessTreeOptions,
): { force: () => void; exited: () => boolean } | undefined {
  if (!Number.isFinite(pid) || pid <= 0) {
    return undefined;
  }

  if (process.platform === "win32") {
    if (opts?.force === true) {
      void signalProcessTreeWindowsAndWait(pid, "SIGKILL");
      return undefined;
    }
    const graceMs = normalizeGraceMs(opts?.graceMs);
    killProcessTreeWindows(pid, graceMs);
    return undefined;
  }

  const useGroupKill =
    opts?.detached === true || (opts?.detached !== false && isProcessGroupLeader(pid));
  const attachedLinuxTree =
    opts?.detached === false && !useGroupKill && process.platform === "linux";
  const processTree = attachedLinuxTree ? collectUnixProcessTree(pid) : undefined;
  if (attachedLinuxTree && !processTree) {
    signalProcessTreeUnix(pid, opts?.force === true ? "SIGKILL" : "SIGTERM", false);
    return undefined;
  }

  let forceRequested = false;
  const force = () => {
    if (forceRequested) {
      return;
    }
    forceRequested = true;
    const liveProcessTree = processTree?.filter(verifiedProcessInstanceAlive) ?? [];
    const stillAlive = useGroupKill
      ? isProcessAlive(-pid)
      : attachedLinuxTree
        ? liveProcessTree.length > 0
        : isProcessAlive(pid);
    if (!stillAlive) {
      return;
    }
    signalProcessTreeUnix(pid, "SIGKILL", useGroupKill, processTree ? liveProcessTree : undefined);
  };

  if (opts?.force === true) {
    if (processTree) {
      force();
    } else {
      signalProcessTreeUnix(pid, "SIGKILL", useGroupKill);
    }
    return undefined;
  }

  signalProcessTreeUnix(pid, "SIGTERM", useGroupKill, processTree);
  const graceMs = normalizeGraceMs(opts?.graceMs);
  const forceTimer = setTimeout(force, graceMs);
  if (!attachedLinuxTree) {
    forceTimer.unref();
  }
  let gone = false;
  const exited = () => {
    gone ||= useGroupKill
      ? !isProcessAlive(-pid)
      : processTree
        ? !processTree.some(capturedProcessInstanceMayBeAlive)
        : !isProcessAlive(pid);
    if (gone) {
      forceRequested = true;
      clearTimeout(forceTimer);
    }
    return gone;
  };
  return {
    force: () => {
      clearTimeout(forceTimer);
      force();
    },
    exited,
  };
}

export function signalProcessTree(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  opts?: { detached?: boolean; onComplete?: () => void },
): void {
  if (!Number.isFinite(pid) || pid <= 0) {
    opts?.onComplete?.();
    return;
  }

  if (process.platform === "win32") {
    void signalProcessTreeWindowsAndWait(pid, signal).then(opts?.onComplete);
    return;
  }

  const useGroupKill =
    opts?.detached === true || (opts?.detached !== false && isProcessGroupLeader(pid));
  const attachedLinuxTree =
    opts?.detached === false && !useGroupKill && process.platform === "linux";
  const processTree = attachedLinuxTree ? collectUnixProcessTree(pid) : undefined;
  signalProcessTreeUnix(pid, signal, useGroupKill, processTree);
  opts?.onComplete?.();
}

export function readUnixProcessGroupMembers(pid: number): number[] {
  if (process.platform === "win32" || !isProcessGroupLeader(pid)) {
    return [pid];
  }
  const output = readPsOutput(["-axo", "pid=,pgid="]);
  const members = new Set([pid]);
  for (const line of output?.split("\n") ?? []) {
    const [memberText, groupText] = line.trim().split(/\s+/);
    const member = parseProcessGroupId(memberText);
    if (member && parseProcessGroupId(groupText) === pid) {
      members.add(member);
    }
  }
  return [...members];
}

export function signalPtySessionTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    void signalProcessTreeWindowsAndWait(pid, signal);
    return;
  }
  const darwinTty = process.platform === "darwin" ? readDarwinPtyTty(pid) : undefined;
  if (process.platform === "darwin" && !darwinTty) {
    signalUnixTarget(-pid, signal);
    return;
  }
  const members = readProcessSessionMembers(pid, darwinTty);
  if (!members) {
    signalUnixTarget(-pid, signal);
    return;
  }
  const signalMembers = (snapshot: Array<{ pid: number; pgid: number }>) => {
    const groups = new Set(snapshot.map((member) => member.pgid));
    groups.delete(pid);
    for (const pgid of groups) {
      signalUnixTarget(-pgid, signal);
    }
    for (const member of snapshot) {
      if (member.pid !== pid) {
        signalUnixTarget(member.pid, signal);
      }
    }
  };
  signalMembers(members);
  const remaining = readProcessSessionMembers(pid, darwinTty);
  if (remaining) {
    signalMembers(remaining);
  }
  signalUnixTarget(-pid, signal);
  signalUnixTarget(pid, signal);
}

function normalizeGraceMs(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return Math.min(MAX_GRACE_MS, resolvePackageTimeoutMs("agent.process-terminate-grace", 3_000));
  }
  return Math.max(0, Math.min(MAX_GRACE_MS, Math.floor(value)));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "EPERM") {
      return false;
    }
    if (pid < 0 && process.platform === "linux") {
      const { members, complete } = readLinuxProcessGroupMembers(-pid);
      return members.length > 0 || !complete;
    }
  }
  if (pid < 0 || process.platform !== "linux") {
    return true;
  }
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const stateMatch = status.match(/^State:\s+(\S)/m);
    return !(stateMatch?.[1] === "Z" && /^Threads:[ \t]+1[ \t]*$/m.test(status));
  } catch {
    return true;
  }
}

function parseProcessGroupId(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    return undefined;
  }
  const pgid = Number(value.trim());
  return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
}

function readPsOutput(args: string[]): string | undefined {
  try {
    const result = spawnSync("ps", args, {
      encoding: "utf8",
      timeout: resolvePackageTimeoutMs("agent.process-list", 500),
    });
    return result.error || result.status !== 0 ? undefined : result.stdout;
  } catch {
    return undefined;
  }
}

function readProcStatFields(pid: number, onUnreadable?: () => void): string[] | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commEnd = stat.lastIndexOf(")");
    if (commEnd < 0) {
      onUnreadable?.();
      return undefined;
    }
    return stat
      .slice(commEnd + 1)
      .trim()
      .split(/\s+/);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "ENOENT" && code !== "ESRCH") {
      onUnreadable?.();
    }
    return undefined;
  }
}

function readDarwinPtyTty(sessionLeaderPid: number): string | undefined {
  const tty = readPsOutput(["-p", String(sessionLeaderPid), "-o", "tty="])?.trim();
  return tty && tty !== "?" && tty !== "??" ? tty : undefined;
}

function readProcessSessionMembers(
  sessionId: number,
  darwinTty?: string,
): Array<{ pid: number; pgid: number }> | undefined {
  const expectedSession = darwinTty ?? String(sessionId);
  const args = darwinTty
    ? ["-t", darwinTty, "-o", "pid=,pgid="]
    : process.platform === "linux"
      ? ["-s", expectedSession, "-o", "pid=,pgid=,sid="]
      : ["-axo", "pid=,pgid=,sid="];
  const output = readPsOutput(args);
  if (output === undefined) {
    return undefined;
  }
  const members: Array<{ pid: number; pgid: number }> = [];
  for (const line of output.split("\n")) {
    const [pidText, pgidText, session] = line.trim().split(/\s+/);
    const pid = parseProcessGroupId(pidText);
    const pgid = parseProcessGroupId(pgidText);
    if (pid && pgid && (darwinTty || session === expectedSession)) {
      members.push({ pid, pgid });
    }
  }
  return members;
}

function isProcessGroupLeader(pid: number): boolean {
  const procPgid =
    process.platform === "linux" ? parseProcessGroupId(readProcStatFields(pid)?.[2]) : undefined;
  const pgid = procPgid ?? parseProcessGroupId(readPsOutput(["-p", String(pid), "-o", "pgid="]));
  return pgid === pid;
}

function parsePositivePids(value: unknown): number[] {
  if (typeof value !== "string") {
    return [];
  }
  return value
    .trim()
    .split(/\s+/u)
    .map((entry) => Number(entry))
    .filter((entry) => Number.isSafeInteger(entry) && entry > 0);
}

function readUnixProcessIdentity(pid: number, deadlineMs?: number): string | undefined {
  return readUnixProcessInstance(pid, deadlineMs)?.identity;
}

function readUnixProcessInstance(
  pid: number,
  deadlineMs?: number,
): { identity: string; ppid: number } | undefined {
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
    return undefined;
  }
  if (process.platform !== "linux") {
    return undefined;
  }
  const fields = readProcStatFields(pid);
  const ppid = Number(fields?.[1]);
  const starttime = fields?.[19];
  if (!starttime || !/^\d+$/u.test(starttime) || !Number.isSafeInteger(ppid)) {
    return undefined;
  }
  return { identity: `${pid}:${starttime}`, ppid };
}

function verifiedProcessInstanceAlive(entry: UnixProcessEntry): boolean {
  if (!entry.identity || !isProcessAlive(entry.pid)) {
    return false;
  }
  return readUnixProcessIdentity(entry.pid) === entry.identity;
}

function capturedProcessInstanceMayBeAlive(entry: UnixProcessEntry): boolean {
  if (!entry.identity || !isProcessAlive(entry.pid)) {
    return false;
  }
  const identity = readUnixProcessIdentity(entry.pid);
  return identity === undefined || identity === entry.identity;
}

function* readUnixProcessChildren(pid: number, canReadTask: () => boolean): Generator<number> {
  let tasks: ReturnType<typeof opendirSync> | undefined;
  try {
    tasks = opendirSync(`/proc/${pid}/task`);
    while (canReadTask()) {
      const task = tasks.readSync();
      if (!task) {
        return;
      }
      const tid = parseProcessGroupId(task.name);
      if (!tid) {
        continue;
      }
      try {
        yield* parsePositivePids(readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8"));
      } catch {}
    }
  } catch {
  } finally {
    try {
      tasks?.closeSync();
    } catch {}
  }
}

function collectUnixProcessTree(rootPid: number): UnixProcessTree | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const descendants: UnixProcessEntry[] = [];
  const seen = new Set<number>([rootPid]);
  let taskReads = 0;
  const deadline = Date.now() + resolvePackageTimeoutMs("agent.process-tree-scan", 500);
  const rootIdentity = readUnixProcessIdentity(rootPid, deadline);
  if (!rootIdentity || Date.now() >= deadline) {
    return undefined;
  }

  const withinBounds = (depth: number): boolean =>
    Date.now() < deadline && depth <= MAX_UNIX_PROCESS_TREE_DEPTH;
  const hasCapacity = (): boolean => seen.size < MAX_UNIX_PROCESS_TREE_PIDS;

  const visit = (parentPid: number, parentIdentity: string, depth: number): void => {
    if (!withinBounds(depth) || !hasCapacity()) {
      return;
    }
    if (readUnixProcessIdentity(parentPid, deadline) !== parentIdentity) {
      return;
    }
    const children = readUnixProcessChildren(
      parentPid,
      () =>
        withinBounds(depth) &&
        hasCapacity() &&
        taskReads++ < MAX_UNIX_PROCESS_TREE_PIDS &&
        readUnixProcessIdentity(parentPid, deadline) === parentIdentity,
    );
    for (const childPid of children) {
      if (!withinBounds(depth + 1) || !hasCapacity()) {
        return;
      }
      if (seen.has(childPid) || childPid === process.pid) {
        continue;
      }
      seen.add(childPid);
      const instance = readUnixProcessInstance(childPid, deadline);
      if (!instance || instance.ppid !== parentPid || !withinBounds(depth + 1)) {
        continue;
      }
      visit(childPid, instance.identity, depth + 1);
      descendants.push({ pid: childPid, identity: instance.identity });
    }
  };

  visit(rootPid, rootIdentity, 0);
  return [...descendants, { pid: rootPid, identity: rootIdentity }];
}

function signalProcessTreeUnix(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  useGroupKill: boolean,
  processTree?: UnixProcessTree,
): void {
  if (useGroupKill) {
    if (!signalUnixGroup(pid, signal)) {
      for (const member of readLinuxProcessGroupMembers(pid).members) {
        if (member !== process.pid) {
          signalUnixTarget(member, signal);
        }
      }
    }
    return;
  }

  const targets = processTree ?? [{ pid }];
  for (const entry of targets) {
    if (processTree && !verifiedProcessInstanceAlive(entry)) {
      continue;
    }
    signalUnixTarget(entry.pid, signal);
  }
}

function signalUnixTarget(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch {}
}

function signalUnixGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    return code !== "EPERM";
  }
}

function readLinuxProcessGroupMembers(pgid: number): { members: number[]; complete: boolean } {
  const members: number[] = [];
  let complete = process.platform === "linux";
  if (!complete) {
    return { members, complete };
  }
  const readGroup = (pid: number) => {
    const fields = readProcStatFields(pid, () => {
      complete = false;
    });
    const group = parseProcessGroupId(fields?.[2]);
    if (fields && group === undefined) {
      complete = false;
    }
    return group;
  };
  let proc: ReturnType<typeof opendirSync> | undefined;
  try {
    proc = opendirSync("/proc");
    for (let entry = proc.readSync(); entry; entry = proc.readSync()) {
      const pid = parseProcessGroupId(entry.name);
      if (pid && pid !== pgid && readGroup(pid) === pgid) {
        members.push(pid);
      }
    }
  } catch {
    complete = false;
  } finally {
    try {
      proc?.closeSync();
    } catch {}
  }
  if (readGroup(pgid) === pgid) {
    members.push(pgid);
  }
  return { members, complete };
}

function runTaskkill(args: string[], onExit?: (code: number | null) => void): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(completionTimer);
      onExit?.(code);
      resolve();
    };
    const completionTimer = setTimeout(
      () => finish(null),
      resolvePackageTimeoutMs("agent.windows-taskkill", 3_000),
    );
    completionTimer.unref?.();
    try {
      const child = spawn("taskkill", args, {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      child.once("error", () => finish(null));
      child.once("close", (code) => finish(code));
    } catch {
      finish(null);
    }
  });
}

function killProcessTreeWindows(pid: number, graceMs: number): void {
  let forced = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const forceKill = () => {
    if (forced) {
      return;
    }
    forced = true;
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    if (!isProcessAlive(pid)) {
      return;
    }
    void signalProcessTreeWindowsAndWait(pid, "SIGKILL");
  };

  void signalProcessTreeWindowsAndWait(pid, "SIGTERM", (code) => {
    if (code !== null && code !== 0) {
      forceKill();
    }
  });

  graceTimer = setTimeout(forceKill, graceMs);
  graceTimer.unref();
}

function signalProcessTreeWindowsAndWait(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  onExit?: (code: number | null) => void,
): Promise<void> {
  const args =
    signal === "SIGKILL" ? ["/F", "/T", "/PID", String(pid)] : ["/T", "/PID", String(pid)];
  return runTaskkill(args, onExit);
}

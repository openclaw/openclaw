import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import {
  listProcesses,
  readProcessCommand,
  type ProcessSnapshot,
} from "@openclaw/proc-safe/inspect";

export type DarwinProcess = {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  owner: ProcessSnapshot["owner"];
  startedAt: string;
  startTimeMicros?: number;
};
type DarwinCensusProcess = Omit<DarwinProcess, "startedAt" | "startTimeMicros">;
type DarwinSnapshot = ProcessSnapshot &
  Required<Pick<ProcessSnapshot, "parentPid" | "processGroupId" | "state">>;

export class DarwinProcessInspectionError extends Error {
  readonly code: "ETIMEDOUT" | "EPERM" | "EIO";

  constructor(
    readonly reason: "deadline" | "permission" | "unavailable",
    options?: ErrorOptions,
  ) {
    super(`Darwin process inspection ${reason}`, options);
    this.name = "DarwinProcessInspectionError";
    this.code = reason === "deadline" ? "ETIMEDOUT" : reason === "permission" ? "EPERM" : "EIO";
  }
}

function failure(cause: unknown): DarwinProcessInspectionError {
  if (cause instanceof DarwinProcessInspectionError) {
    return cause;
  }
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  return new DarwinProcessInspectionError(
    code === "ETIMEDOUT" || code === "ABORT_ERR" || code === "timeout"
      ? "deadline"
      : ["EACCES", "EPERM", "ERR_ACCESS_DENIED", "access-denied"].includes(String(code))
        ? "permission"
        : "unavailable",
    { cause },
  );
}

function remaining(deadline: number): number {
  const ms = Math.floor(deadline - performance.now());
  if (ms <= 0) {
    throw new DarwinProcessInspectionError("deadline");
  }
  return ms;
}

const states = {
  running: "R",
  sleeping: "S",
  stopped: "T",
  zombie: "Z",
  idle: "I",
  unknown: "?",
} as const;

function hasReadableTopology(row: ProcessSnapshot): row is DarwinSnapshot {
  if (row.parentPid === undefined || row.processGroupId === undefined || row.state === undefined) {
    if (readProcessIdentity(row.pid) === null) {
      return false;
    }
    throw new DarwinProcessInspectionError("unavailable");
  }
  return true;
}

function topology(row: DarwinSnapshot): DarwinCensusProcess {
  return {
    pid: row.pid,
    ppid: row.parentPid,
    pgid: row.processGroupId,
    state: states[row.state],
    owner: row.owner,
  };
}

function startIdentity(identity: ProcessSnapshot["identity"]): string {
  if (!identity) {
    throw new DarwinProcessInspectionError("permission");
  }
  const date = new Date(Math.floor(identity.startTimeMicros / 1_000_000) * 1000);
  if (!Number.isFinite(date.getTime()) || identity.startTimeMicros <= 0) {
    throw new DarwinProcessInspectionError("unavailable");
  }
  const [day, dayOfMonth, month, year, time] = date.toUTCString().split(" ");
  return `${day!.slice(0, -1)} ${month} ${Number(dayOfMonth)} ${time} ${year}`;
}

function census(deadline: number, pids?: readonly number[]): DarwinSnapshot[] {
  try {
    const rows = listProcesses({
      timeoutMs: remaining(deadline),
      ...(pids ? { pids } : {}),
    }).filter(hasReadableTopology);
    remaining(deadline);
    return rows;
  } catch (cause) {
    remaining(deadline);
    throw failure(cause);
  }
}

export async function readDarwinProcessSnapshot(
  deadline: number,
  pids?: readonly number[],
): Promise<DarwinProcess[]> {
  if (pids?.some((pid) => !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff)) {
    throw new DarwinProcessInspectionError("unavailable");
  }
  if (pids?.length === 0) {
    return [];
  }
  const rows = census(deadline, pids).map((row) =>
    Object.assign(topology(row), {
      startedAt: startIdentity(row.identity),
      startTimeMicros: row.identity?.startTimeMicros,
    }),
  );
  remaining(deadline);
  return rows;
}

export async function readDarwinProcessTree(
  deadline: number,
  roots: readonly number[],
): Promise<DarwinProcess[]> {
  const tree = census(deadline).map((row) => ({
    process: topology(row),
    identity: row.identity,
  }));
  const selected = new Set(roots);
  const pending = [...roots];
  for (const parent of pending) {
    for (const { process: row } of tree) {
      if (row.ppid === parent && !selected.has(row.pid)) {
        selected.add(row.pid);
        pending.push(row.pid);
      }
    }
  }
  selected.add(process.pid);
  const result = tree
    .filter(({ process: row }) => selected.has(row.pid))
    .map(({ process: row, identity }) =>
      Object.assign(row, { startedAt: startIdentity(identity) }),
    );
  remaining(deadline);
  return result;
}

export function* readDarwinProcessCensus(
  timeoutMs: number,
  pids?: readonly number[],
): Generator<DarwinCensusProcess> {
  const deadline = performance.now() + timeoutMs;
  const rows = census(deadline, pids).map(topology);
  for (const row of rows) {
    remaining(deadline);
    yield row;
  }
  remaining(deadline);
}

const EXEC_ARGV_RETRY_MS = 10;

type SpawnedProcess = Pick<DarwinProcess, "pid" | "ppid" | "pgid" | "startTimeMicros">;

function requireSameSpawnedProcess(child: SpawnedProcess, deadline: number): void {
  const [current] = census(deadline, [child.pid]);
  if (
    !current?.identity ||
    current.pid !== child.pid ||
    current.identity.startTimeMicros !== child.startTimeMicros ||
    current.parentPid !== child.ppid ||
    current.processGroupId !== child.pgid ||
    current.identity.exited ||
    current.state === "zombie"
  ) {
    throw new DarwinProcessInspectionError("unavailable");
  }
}

function isNativeEio(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "operation-failed" &&
    cause.message.endsWith(`(os error ${constants.errno.EIO})`)
  );
}

export async function readDarwinProcessCommandLine(
  target: number | SpawnedProcess,
  deadline: number,
): Promise<string> {
  const pid = typeof target === "number" ? target : target.pid;
  let retryOwner: SpawnedProcess | undefined;
  for (;;) {
    remaining(deadline);
    let command: ReturnType<typeof readProcessCommand>;
    try {
      command = readProcessCommand(pid);
    } catch (cause) {
      const left = remaining(deadline);
      if (typeof target === "number" || !target.startTimeMicros || !isNativeEio(cause)) {
        throw failure(cause);
      }
      await delay(Math.min(EXEC_ARGV_RETRY_MS, left));
      requireSameSpawnedProcess(target, deadline);
      retryOwner = target;
      continue;
    }
    if (retryOwner) {
      requireSameSpawnedProcess(retryOwner, deadline);
    }
    remaining(deadline);
    return command?.argv.join(" ") ?? "";
  }
}

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import {
  isPidDefinitelyDead,
  isPidDefinitelyDeadAsync,
  parseLinuxProcessStat,
} from "../../shared/pid-alive.js";
import { readDarwinProcessCensus } from "../darwin-process-inspection.js";
import type { ReleasedProcess } from "./types.js";

export type ProcessCommand =
  | {
      argv: string[];
      executable?: string;
      serviceMarker?: string;
      serviceMarkerUnavailable?: true;
      uid?: number;
      owner?: "same" | "different" | "unknown";
    }
  | { argvUnavailable: true; uid: number; owner?: "same" | "different" | "unknown" }
  | { argvUnavailable: true; uid?: never; owner: "different" }
  | {
      argvUnavailable: true;
      executable: string;
      uid?: never;
      owner?: "same" | "different" | "unknown";
    };

export function assertProcessGroupControl(): void {
  if (process.platform !== "linux") {
    return;
  }
  try {
    process.kill(0, 0);
  } catch (cause) {
    throw new Error(
      "Process-group ownership is unavailable; use a matching Node host and worker with native process ownership. Cleanup cannot fall back to transport-only execution.",
      { cause },
    );
  }
}

function readLinuxProcessUid(pid: number): number | undefined {
  try {
    const lines = readFileSync(`/proc/${pid}/status`, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("Uid:"));
    const fields =
      lines.length === 1
        ? /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/.exec(lines[0]!)
        : null;
    const ids = fields?.slice(1).map(Number);
    const inspectorUid = process.getuid?.();
    return ids?.every((uid) => Number.isSafeInteger(uid) && uid <= 0xffff_ffff)
      ? (ids.find((uid) => uid === inspectorUid) ?? ids[0])
      : undefined;
  } catch {
    return undefined;
  }
}

export function isOwnedProcessGroupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "ESRCH") {
      return true;
    }
    if (code === "EPERM") {
      return false;
    }
    throw error;
  }
}

export function killOwnedProcessGroupMembers(): void {
  for (const { pid, pgid } of readProcessGroupMembers(1_000)) {
    if (pid === process.pid || pgid !== process.pid) {
      continue;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (extractErrorCode(error) !== "ESRCH") {
        throw error;
      }
    }
  }
}

type ProcessGroupMember = {
  pid: number;
  ppid?: number;
  pgid: number;
  state: string;
  command?: { ppid: number } & ProcessCommand;
};

function parseLinuxProcessGroupMember(pid: number, stat: string) {
  const match = /^(\d+) \([\s\S]*\) (\S) (\d+) (-1|\d+)(?:\s|$)/.exec(stat);
  if (!match || Number(match[1]) !== pid) {
    throw new Error("Process group census is unavailable");
  }
  return { pid, ppid: Number(match[3]), pgid: Number(match[4]), state: match[2]! };
}

export async function readLinuxProcessGroupMemberAsync(pid: number) {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
  return {
    ...parseLinuxProcessGroupMember(pid, stat),
    startedAt: parseLinuxProcessStat(pid, stat)?.startedAt ?? null,
  };
}

function currentDarwinGroupPids(budgetMs: number): number[] | undefined {
  const result = spawnSync("/usr/bin/pgrep", ["-a", "-g", String(process.pid)], {
    encoding: "utf8",
    timeout: Math.max(1, Math.floor(budgetMs / 2)),
  });
  if (
    result.error ||
    result.status !== 0 ||
    result.stderr ||
    !/^(?:[1-9]\d*\n)+$/.test(result.stdout)
  ) {
    return undefined;
  }
  const pids = result.stdout.trimEnd().split("\n").map(Number);
  return pids.includes(process.pid) && pids.every((pid) => pid <= 0x7fff_ffff) ? pids : undefined;
}

export function* readProcessGroupMembers(
  timeoutMs: number,
  {
    readDarwinCommand,
    darwinPids,
  }: {
    readDarwinCommand?: (
      pid: number,
      owner: "same" | "different" | "unknown",
    ) => ProcessCommand | undefined;
    darwinPids?: "current-group" | readonly number[];
  } = {},
): Generator<ProcessGroupMember> {
  const includeCommand = readDarwinCommand !== undefined;
  if (process.platform === "linux") {
    const deadline = Date.now() + timeoutMs;
    for (const name of readdirSync("/proc")) {
      if (Date.now() >= deadline) {
        throw new Error("Process group census exceeded its deadline");
      }
      if (!/^\d+$/.test(name)) {
        continue;
      }
      const pid = Number(name);
      let stat: string;
      let argv: string[] | undefined;
      let uid: number | undefined;
      let opaqueForeignOwner = false;
      try {
        stat = readFileSync(`/proc/${name}/stat`, "utf8");
        if (includeCommand) {
          uid = readLinuxProcessUid(pid);
          try {
            argv = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
          } catch (error) {
            const inspectorUid = process.getuid?.();
            opaqueForeignOwner =
              uid !== undefined &&
              inspectorUid !== undefined &&
              uid !== inspectorUid &&
              ["EACCES", "EPERM"].includes(extractErrorCode(error) ?? "");
            if (!opaqueForeignOwner) {
              throw error;
            }
          }
        }
      } catch (error) {
        if (pid !== process.pid && ["ENOENT", "ESRCH"].includes(extractErrorCode(error) ?? "")) {
          continue;
        }
        throw new Error(
          `Could not classify PID ${pid}: process command inspection failed (${extractErrorCode(error) ?? "unavailable"}).`,
          { cause: error },
        );
      }
      const member = parseLinuxProcessGroupMember(pid, stat);
      if (Date.now() >= deadline) {
        throw new Error("Process group census is unavailable");
      }
      if (argv?.length === 0) {
        const flags = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[6]);
        const kernelThread = Number.isInteger(flags) && (flags & 0x0020_0000) !== 0;
        if (!kernelThread && !isPidDefinitelyDead(pid)) {
          const inspectorUid = process.getuid?.();
          if (uid !== undefined && inspectorUid !== undefined && uid !== inspectorUid) {
            opaqueForeignOwner = true;
            argv = undefined;
          } else {
            throw new Error(
              `Could not classify PID ${pid}: live userspace process has no readable arguments.`,
            );
          }
        }
      }
      yield {
        pid,
        pgid: member.pgid,
        state: member.state,
        ...(argv
          ? { command: { ppid: member.ppid, argv, ...(uid === undefined ? {} : { uid }) } }
          : opaqueForeignOwner && uid !== undefined
            ? { command: { ppid: member.ppid, argvUnavailable: true, uid } }
            : {}),
      };
    }
    if (Date.now() >= deadline) {
      throw new Error("Process group census exceeded its deadline");
    }
    return;
  }
  if (process.platform === "darwin") {
    const deadline = performance.now() + timeoutMs;
    const pids = darwinPids === "current-group" ? currentDarwinGroupPids(timeoutMs) : darwinPids;
    for (const member of readDarwinProcessCensus(deadline - performance.now(), pids)) {
      const row = { pid: member.pid, pgid: member.pgid, state: member.state };
      let command: ProcessCommand | undefined;
      try {
        command = includeCommand
          ? member.state.startsWith("Z") || member.pid === 0
            ? { argv: [] }
            : readDarwinCommand(member.pid, member.owner)
          : undefined;
      } catch (error) {
        if (
          !(error instanceof ProcSafeError) ||
          (error.code !== "incomplete" && error.code !== "layout-mismatch")
        ) {
          throw error;
        }
        yield { ...row, ppid: member.ppid };
        continue;
      }
      if (includeCommand && !command) {
        continue;
      }
      yield {
        ...row,
        ...(command ? { command: { ppid: member.ppid, owner: member.owner, ...command } } : {}),
      };
    }
    return;
  }
  if (includeCommand) {
    throw new Error(`Exact process command census is unavailable on ${process.platform}.`);
  }
  const deadline = Date.now() + timeoutMs;
  const census = spawnSync("/bin/ps", ["-A", "-o", "pid=,pgid=,stat="], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (census.error || census.status !== 0) {
    throw new Error("Process group census is unavailable");
  }
  for (const line of census.stdout.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) {
      throw new Error("Process group census is unavailable");
    }
    const pid = Number(match[1]);
    if (pid !== census.pid) {
      yield { pid, pgid: Number(match[2]), state: match[3]! };
    }
  }
  if (includeCommand && Date.now() >= deadline) {
    throw new Error("Process group census exceeded its deadline");
  }
}

function isLiveCensusMember({ pid, state }: { pid: number; state: string }): boolean {
  return !state.startsWith("Z") || (process.platform === "linux" && !isPidDefinitelyDead(pid));
}

export function isOwnProcfs(): boolean {
  if (process.platform !== "linux") {
    return true;
  }
  try {
    return readlinkSync("/proc/self") === String(process.pid);
  } catch {
    return false;
  }
}

export function isProcessGroupGoneByCensus(pgid: number): boolean {
  if (!isOwnProcfs()) {
    return false;
  }
  try {
    for (const member of readProcessGroupMembers(1_000)) {
      if (member.pgid === pgid && isLiveCensusMember(member)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function readLiveProcessGroups(): Set<number> | undefined {
  if (!isOwnProcfs()) {
    return undefined;
  }
  try {
    const live = new Set<number>();
    for (const member of readProcessGroupMembers(1_000)) {
      if (!live.has(member.pgid) && isLiveCensusMember(member)) {
        live.add(member.pgid);
      }
    }
    return live;
  } catch {
    return undefined;
  }
}

export async function* readLinuxProcessGroupMembersAsync(
  timeoutMs: number,
): AsyncGenerator<ReturnType<typeof parseLinuxProcessGroupMember>> {
  if (process.platform !== "linux") {
    throw new Error("Asynchronous Linux process census requires Linux");
  }
  const deadline = Date.now() + timeoutMs;
  for (const name of await fs.readdir("/proc")) {
    if (Date.now() >= deadline) {
      throw new Error("Process group census exceeded its deadline");
    }
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number(name);
    let stat: string;
    try {
      stat = await fs.readFile(`/proc/${name}/stat`, "utf8");
    } catch (error) {
      if (pid !== process.pid && ["ENOENT", "ESRCH"].includes(extractErrorCode(error) ?? "")) {
        continue;
      }
      throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error("Process group census exceeded its deadline");
    }
    yield parseLinuxProcessGroupMember(pid, stat);
  }
  if (Date.now() >= deadline) {
    throw new Error("Process group census exceeded its deadline");
  }
}

export async function isOwnProcfsAsync(): Promise<boolean> {
  if (process.platform !== "linux") {
    return true;
  }
  try {
    return (await fs.readlink("/proc/self")) === String(process.pid);
  } catch {
    return false;
  }
}

export async function isProcessGroupGoneByCensusAsync(pgid: number): Promise<boolean> {
  if (!(await isOwnProcfsAsync())) {
    return false;
  }
  try {
    for await (const member of readLinuxProcessGroupMembersAsync(1_000)) {
      if (
        member.pgid === pgid &&
        (!member.state.startsWith("Z") || !(await isPidDefinitelyDeadAsync(member.pid)))
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function darwinPids(filter: "-g" | "-P", ids: number[], timeout: number) {
  if (timeout < 1) {
    return undefined;
  }
  const result = spawnSync("/usr/bin/pgrep", ["-a", filter, ids.join(",")], {
    encoding: "utf8",
    timeout: Math.min(1_000, Math.floor(timeout)),
  });
  if (result.error || result.stderr?.trim()) {
    return undefined;
  }
  if (result.status === 1 && !result.stdout) {
    return [];
  }
  if (result.status !== 0 || !/^\d+(?:\n\d+)*$/.test(result.stdout.trim())) {
    return undefined;
  }
  const pids = result.stdout.trim().split("\n").map(Number);
  return pids.every((pid) => Number.isSafeInteger(pid) && pid > 0) ? pids : undefined;
}

export function hasLiveOwnedProcessGroupMembers(timeoutMs = 1_000): boolean | undefined {
  let budget = Math.max(1, Math.min(1_000, timeoutMs));
  let observedOwner = false;
  try {
    if (process.platform === "darwin" && !process.versions.bun) {
      const started = performance.now();
      const group = darwinPids("-g", [process.pid], budget);
      if (group?.length === 1 && group[0] === process.pid) {
        return false;
      }
      budget -= Math.ceil(performance.now() - started);
      if (budget <= 0) {
        return undefined;
      }
    }
    for (const { pid, pgid, state } of readProcessGroupMembers(budget)) {
      if (pid === process.pid) {
        if (pgid !== process.pid) {
          return undefined;
        }
        observedOwner = true;
      } else if (pgid === process.pid && isLiveCensusMember({ pid, state })) {
        return true;
      }
    }
  } catch {
    return undefined;
  }
  return observedOwner ? false : undefined;
}

const MAX_RELEASED_COMMAND_CHARS = 200;

type ProcessRow = { pid: number; ppid: number; pgid: number; live: boolean; command?: string };

function readLinuxProcessRow(pid: number): ProcessRow | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .filter(Boolean)
      .join(" ");
    return {
      pid,
      ppid: Number(fields[1]),
      pgid: Number(fields[2]),
      live: fields[0] !== "Z" && fields[0] !== "X",
      command: command || undefined,
    };
  } catch {
    return undefined;
  }
}

function readProcessRows(timeoutMs = 1_000): ProcessRow[] {
  if (process.platform === "linux") {
    return readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .flatMap((name) => readLinuxProcessRow(Number(name)) ?? []);
  }
  const listing = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,command="], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (listing.status !== 0 || listing.error) {
    throw listing.error ?? new Error(`ps exited with status ${String(listing.status)}`);
  }
  return listing.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return match
      ? [
          {
            pid: Number(match[1]),
            ppid: Number(match[2]),
            pgid: Number(match[3]),
            live: !match[4]!.startsWith("Z"),
            command: match[5]!.trim() || undefined,
          },
        ]
      : [];
  });
}

function selectReleasedProcesses(
  rows: ProcessRow[],
  rootPid: number | undefined,
  adoptedPids: readonly number[],
): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const siblings = children.get(row.ppid);
    if (siblings) {
      siblings.push(row);
    } else {
      children.set(row.ppid, [row]);
    }
  }
  const closure = (seeds: Iterable<number>) => {
    const found = new Set<number>();
    const queue = [...seeds];
    for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
      if (found.has(pid)) {
        continue;
      }
      found.add(pid);
      queue.push(...(children.get(pid) ?? []).map((child) => child.pid));
    }
    return found;
  };
  const helpers = closure(
    (children.get(process.pid) ?? [])
      .filter((row) => row.pid !== rootPid && !adoptedPids.includes(row.pid))
      .map((row) => row.pid),
  );
  const seeds = rows
    .filter((row) => adoptedPids.includes(row.pid) || row.pgid === process.pid)
    .map((row) => row.pid)
    .filter((pid) => pid !== process.pid && !helpers.has(pid));
  const released = closure(seeds);
  return rows
    .filter((row) => row.live && released.has(row.pid) && !helpers.has(row.pid))
    .toSorted((left, right) => left.pid - right.pid);
}

export function describeReleasedProcesses(
  rootPid: number | undefined,
  adoptedPids: readonly number[] = [],
): ReleasedProcess[] | undefined {
  let rows: ProcessRow[];
  try {
    rows = readProcessRows();
  } catch {
    return undefined;
  }
  return rows.length
    ? selectReleasedProcesses(rows, rootPid, adoptedPids).map(describeRow)
    : undefined;
}

function darwinDescendantRows(deadline: number): ProcessRow[] | undefined {
  const group = darwinPids("-g", [process.pid], deadline - performance.now());
  if (!group?.includes(process.pid)) {
    return undefined;
  }
  const seen = new Set(group);
  let parents = group.filter((pid) => pid !== process.pid);
  while (parents.length) {
    const children = darwinPids("-P", parents, deadline - performance.now());
    if (!children) {
      return undefined;
    }
    parents = children.filter((pid) => !seen.has(pid));
    for (const pid of parents) {
      seen.add(pid);
    }
  }
  if (seen.size === group.length) {
    return [];
  }
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) {
    return undefined;
  }
  return Array.from(
    readDarwinProcessCensus(remaining, [...seen]),
    ({ pid, ppid, pgid, state }) => ({ pid, ppid, pgid, live: !state.startsWith("Z") }),
  );
}

export function findEscapedDescendants(rootPid: number | undefined): ReleasedProcess[] | undefined {
  if (process.platform === "darwin") {
    const deadline = performance.now() + 2_000;
    let rows: ProcessRow[] | undefined;
    try {
      rows = darwinDescendantRows(deadline);
    } catch {}
    // Targeted and fallback discovery share the budget before group signaling.
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) {
      return undefined;
    }
    if (rows === undefined) {
      try {
        rows = readProcessRows(Math.min(1_000, remaining));
      } catch {
        return undefined;
      }
      if (rows.length === 0) {
        return undefined;
      }
    }
    if (performance.now() >= deadline) {
      return undefined;
    }
    const escaped = selectReleasedProcesses(rows, rootPid, [])
      .filter((row) => row.pgid !== process.pid)
      .map(describeRow);
    return performance.now() < deadline ? escaped : undefined;
  }
  const descendants = new Set(describeReleasedProcesses(rootPid)?.map(({ pid }) => pid));
  return descendants.size
    ? describeLiveProcesses(({ pid, pgid }) => pgid !== process.pid && descendants.has(pid))
    : [];
}

function describeRow({ pid, command }: ProcessRow): ReleasedProcess {
  return command === undefined
    ? { pid }
    : {
        pid,
        command:
          command.length > MAX_RELEASED_COMMAND_CHARS
            ? `${command.slice(0, MAX_RELEASED_COMMAND_CHARS - 1)}…`
            : command,
      };
}

export function describeLiveProcesses(
  include: (row: { pid: number; pgid: number }) => boolean,
): ReleasedProcess[] | undefined {
  try {
    return readProcessRows()
      .filter((row) => row.live && include(row))
      .toSorted((left, right) => left.pid - right.pid)
      .map(describeRow);
  } catch {
    return undefined;
  }
}

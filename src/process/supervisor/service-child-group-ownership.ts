import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../../shared/monotonic-time.js";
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
      /** A JS runtime whose environment Darwin could not bound; argv still classifies. */
      serviceMarkerUnavailable?: true;
      uid?: number;
      owner?: "same" | "different" | "unknown";
    }
  | { argvUnavailable: true; uid: number; owner?: "same" | "different" | "unknown" }
  | { argvUnavailable: true; uid?: never; owner: "different" }
  /** A sealed Apple binary whose argument image Darwin redacts (no-read-procargs). */
  | {
      argvUnavailable: true;
      executable: string;
      uid?: never;
      owner?: "same" | "different" | "unknown";
    };

/** Reject a known unsupported legacy contract before launching application work. */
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
    // Any matching credential UID denotes our account; otherwise retain the real UID.
    return ids?.every((uid) => Number.isSafeInteger(uid) && uid <= 0xffff_ffff)
      ? (ids.find((uid) => uid === inspectorUid) ?? ids[0])
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * For the relay's own anchor group: only kernel absence, observed outside the owned group, confirms extinction.
 * Unlike `isProcessGroupGone`, EPERM deliberately stays "not gone" here (kernel-only proof).
 */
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

/** Stop in-group descendants without killing the anchor that observes their lineage. */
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

/** Membership and birth come from one row, immediately before a caller's signal. */
export async function readLinuxProcessGroupMemberAsync(pid: number) {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
  return {
    ...parseLinuxProcessGroupMember(pid, stat),
    startedAt: parseLinuxProcessStat(pid, stat)?.startedAt ?? null,
  };
}

/** The caller supplies command inspection; group cleanup only reads native topology. */
export function* readProcessGroupMembers(
  timeoutMs: number,
  commandInspection?: {
    readDarwinCommand: (
      pid: number,
      owner: "same" | "different" | "unknown",
    ) => ProcessCommand | undefined;
  },
): Generator<ProcessGroupMember> {
  const includeCommand = commandInspection !== undefined;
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
        // Foreign processes may disappear between enumeration and their stat read.
        if (pid !== process.pid && ["ENOENT", "ESRCH"].includes(extractErrorCode(error) ?? "")) {
          continue;
        }
        throw new Error(
          `Could not classify PID ${pid}: process command inspection failed (${extractErrorCode(error) ?? "unavailable"}).`,
          { cause: error },
        );
      }
      // comm can contain spaces, newlines and parentheses; pgrp follows PPID
      // after its final closing parenthesis (Linux procfs stat fields 1..5).
      // A task reaped during do_task_stat can retain the kernel's pgid=-1 sentinel.
      const member = parseLinuxProcessGroupMember(pid, stat);
      if (Date.now() >= deadline) {
        throw new Error("Process group census is unavailable");
      }
      if (argv?.length === 0) {
        // Empty cmdline is normal for kernel threads, but cannot identify a live
        // userspace process (including a zombie leader with surviving threads).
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
    for (const member of readDarwinProcessCensus(timeoutMs)) {
      const row = { pid: member.pid, pgid: member.pgid, state: member.state };
      let command: ProcessCommand | undefined;
      try {
        command = includeCommand
          ? member.state.startsWith("Z") || member.pid === 0
            ? { argv: [] }
            : commandInspection?.readDarwinCommand(member.pid, member.owner)
          : undefined;
      } catch (error) {
        // One unparseable argument image (Intel layout-mismatch) leaves only that PID unknown.
        if (
          !(error instanceof ProcSafeError) ||
          (error.code !== "incomplete" && error.code !== "layout-mismatch")
        ) {
          throw error;
        }
        // Preserve unknown custody for this PID without dropping later observations.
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

// A zombie leader may retain live Linux threads; share the existing check.
function isLiveCensusMember({ pid, state }: { pid: number; state: string }): boolean {
  return !state.startsWith("Z") || (process.platform === "linux" && !isPidDefinitelyDead(pid));
}

/**
 * Whether the process table is this PID namespace's. A nested PID namespace with the parent's
 * /proc mounted still lists processes under the parent's numbers, so a pid row proves nothing;
 * only /proc/self naming this pid does. Other platforms read a host-wide table.
 */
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

/**
 * Denied-probe fallback for groups whose members we only observe; callers reach it through
 * `isProcessGroupGone`. A failed census, or a procfs that is not this PID namespace's, keeps the
 * group alive. Accepted edge case: hidepid or a restricted `/proc` can still hide a member, so an
 * otherwise empty census reads as gone.
 */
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

/**
 * One census answering `isProcessGroupGoneByCensus` for many groups: the groups that still have
 * a live member, or undefined when that census cannot be trusted.
 */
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

/** Runtime group cleanup needs topology; command inspection retains its synchronous contract. */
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
      // Foreign processes may disappear between enumeration and their stat read.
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

/** Runtime denied-probe observation; no synchronous procfs fallback. */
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

/** Advisory retirement timing only; the host owns kernel group-disappearance proof. */
export function hasLiveOwnedProcessGroupMembers(timeoutMs = 1_000): boolean | undefined {
  let observedOwner = false;
  try {
    for (const { pid, pgid, state } of readProcessGroupMembers(
      Math.max(1, Math.min(1_000, timeoutMs)),
    )) {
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

function readProcessRows(): ProcessRow[] {
  if (process.platform === "linux") {
    return readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .flatMap((name) => readLinuxProcessRow(Number(name)) ?? []);
  }
  const listing = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,command="], {
    encoding: "utf8",
    timeout: 1_000,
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

/**
 * Name every live process a command left behind: members of the owner's group,
 * caller-observed children (adopted orphans), and all of their descendants, even
 * those that started a new session. The owner's own helpers (its direct children
 * other than the command root) and their descendants are not the command's.
 * `earlier` is a previous census: each of its processes that still runs the same
 * command stays named, even after the parent that tied it to the command exited.
 * Undefined when the process table cannot be read: the caller must then stop the
 * tree instead of releasing processes it cannot account for.
 */
function describeReleasedProcesses(
  rootPid: number | undefined,
  adoptedPids: readonly number[] = [],
  earlier: readonly ReleasedProcess[] = [],
): ReleasedProcess[] | undefined {
  let rows: ProcessRow[];
  try {
    rows = readProcessRows();
  } catch {
    return undefined;
  }
  if (rows.length === 0) {
    return undefined;
  }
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
  // Only children the owner itself started are helpers (a source loader's compiler, for
  // example). Orphans the Linux subreaper adopted are the command's, not the owner's.
  const helpers = closure(
    (children.get(process.pid) ?? [])
      .filter((row) => row.pid !== rootPid && !adoptedPids.includes(row.pid))
      .map((row) => row.pid),
  );
  const known = new Map(earlier.map(({ pid, command }) => [pid, command]));
  const seeds = rows
    .filter(
      (row) =>
        adoptedPids.includes(row.pid) ||
        row.pgid === process.pid ||
        (known.has(row.pid) && known.get(row.pid) === truncateCommand(row.command)),
    )
    .map((row) => row.pid)
    .filter((pid) => pid !== process.pid && !helpers.has(pid));
  const released = closure(seeds);
  return rows
    .filter((row) => row.live && released.has(row.pid) && !helpers.has(row.pid))
    .toSorted((left, right) => left.pid - right.pid)
    .map(describeRow);
}

function describeRow({ pid, command }: ProcessRow): ReleasedProcess {
  return command === undefined ? { pid } : { pid, command: truncateCommand(command) };
}

/**
 * Name the live processes `include` selects, such as a durable command's leftovers.
 * Undefined when the process table cannot be read.
 */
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

function truncateCommand(command: string | undefined): string | undefined {
  return command && command.length > MAX_RELEASED_COMMAND_CHARS
    ? `${command.slice(0, MAX_RELEASED_COMMAND_CHARS - 1)}…`
    : command;
}

// A process the command leaves running is a service only if it still runs this long after root exit.
const RELEASE_SETTLE_MS = 2_000;
const RELEASE_SETTLE_POLL_MS = 100;

/**
 * After root exit, only what still runs at the end of the settle window was left
 * running on purpose: helpers that are still exiting (git, cp, tee) are not services.
 * Each census keeps the earlier survivors, so none escapes by outliving its parent.
 * A root that still runs is handed off at once. Undefined when the census fails or
 * `releasing` turns false (cancellation then owns the tree).
 */
export async function settleSurvivors(
  rootPid: number | undefined,
  subreaper: { children(): readonly number[] } | undefined,
  releasing: () => boolean,
): Promise<ReleasedProcess[] | undefined> {
  const deadline = monotonicDeadlineAfter(RELEASE_SETTLE_MS);
  let survivors = describeReleasedProcesses(rootPid, subreaper?.children());
  while (
    survivors?.length &&
    !survivors.some(({ pid }) => pid === rootPid) &&
    remainingMonotonicMs(deadline) > 0 &&
    releasing()
  ) {
    await delay(Math.min(RELEASE_SETTLE_POLL_MS, remainingMonotonicMs(deadline)));
    survivors = describeReleasedProcesses(rootPid, subreaper?.children(), survivors);
  }
  return releasing() ? survivors : undefined;
}

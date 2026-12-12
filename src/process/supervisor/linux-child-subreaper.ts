import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import {
  becomeChildSubreaper,
  inspectChildWaitState,
  isChildSubreaper,
  reapChild,
} from "@openclaw/proc-safe/reaper";
import { runtimeHasSourceLoader } from "../../../cli-invocation.mjs";
import { hasErrnoCode, ignoreMissingPath } from "../../infra/errno.ts";
import { getProcessInstanceStartTime } from "../../shared/pid-alive.ts";
import { sendReservedProcessSignal, type ProcessSignalReservation } from "./process-signals.ts";

function childPids(): number[] {
  const children = new Set<number>();
  let sawChildrenFile = false;
  for (const thread of readdirSync("/proc/self/task")) {
    let value: string;
    try {
      value = readFileSync("/proc/self/task/" + thread + "/children", "utf8");
      sawChildrenFile = true;
    } catch (error) {
      // A thread can retire during enumeration. This is not extinction evidence.
      ignoreMissingPath(error);
      continue;
    }
    for (const pid of value.trim().split(/\s+/u).filter(Boolean)) {
      if (!/^\d+$/u.test(pid) || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) {
        throw new Error("Linux process owner could not enumerate its children");
      }
      children.add(Number(pid));
    }
  }
  if (!sawChildrenFile) {
    // Kernels built without CONFIG_PROC_CHILDREN expose no per-thread children
    // files at all, so the owner would adopt orphans it can never enumerate,
    // retain their zombies, and never drain. The stat parent map below is the
    // enumeration for those kernels instead of a silently empty set.
    return childPidsFromProcStat();
  }
  return [...children];
}

/** Parent-id enumeration from /proc stat files, the kernel-independent floor. */
function childPidsFromProcStat(): number[] {
  const children: number[] = [];
  let sawStatFile = false;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) {
      continue;
    }
    let stat: string;
    try {
      stat = readFileSync("/proc/" + entry + "/stat", "utf8");
    } catch (error) {
      // A foreign process can retire between the listing and its stat read; the
      // kernel reports ESRCH when the task is gone by the read despite the open
      // having succeeded. This is not extinction evidence. The owner's own
      // entry must stay readable, so its failures are never dismissed here.
      if (
        Number(entry) !== process.pid &&
        (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH"))
      ) {
        continue;
      }
      throw error;
    }
    sawStatFile = true;
    // A comm value may contain spaces or parentheses; fields follow its last ')'.
    // PID 1 legitimately reports parent 0; a non-matching parent is simply not ours.
    const [, parentText] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const parent = Number(parentText);
    if (!/^\d+$/u.test(parentText ?? "") || !Number.isSafeInteger(parent)) {
      throw new Error("Linux process owner could not enumerate its children");
    }
    if (parent === process.pid) {
      children.push(Number(entry));
    }
  }
  // A readable /proc always lists this process itself, so reading zero stat
  // files proves a broken enumeration, never a childless owner.
  if (!sawStatFile) {
    throw new Error("Linux process owner could not enumerate its children");
  }
  return children;
}

/** One dedicated process acquires adoption before launching any application work. */
export function acquireLinuxChildSubreaper(
  reservations = new Map<number, ProcessSignalReservation>(),
) {
  if (process.platform !== "linux") {
    throw new Error("Linux child ownership requires Linux");
  }
  if (runtimeHasSourceLoader()) {
    throw new Error("Linux child ownership requires a process owner without source-loader hooks");
  }
  becomeChildSubreaper();
  if (!isChildSubreaper()) {
    throw new Error("Linux child ownership admission verification failed");
  }
  const spawnedChildren = new Set<number>();
  let observingChildExits = false;
  const retainSpawnedChild = (pid: number, child: Pick<ChildProcess, "pid" | "once">) => {
    if (child.pid !== pid || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new Error("Linux child ownership requires a spawned root");
    }
    spawnedChildren.add(pid);
    if (!observingChildExits) {
      process.on("SIGCHLD", reapExitedChildren);
      observingChildExits = true;
    }
    // The runtime reaps before emitting exit, in this same event-loop turn. Retire the
    // signal reservation here so a newly adopted reuse of this PID gets its own signal.
    child.once("exit", () => {
      spawnedChildren.delete(pid);
      reservations.delete(pid);
    });
  };
  // A loader thread can reap its compiler concurrently with this thread. That
  // would invalidate numeric-PID pinning. Admit only the dedicated built owner,
  // before its one runtime-owned application root has been spawned.
  if (childPids().length > 0) {
    throw new Error("Linux child ownership requires a dedicated owner without existing children");
  }
  let closed = false;
  const owner = {
    retainSpawnedChild,
    /** Current direct and adopted children; observation only, never signal authority. */
    children: childPids,
    signalTarget(
      pid: number,
      reservation: ProcessSignalReservation,
      signal: "SIGTERM" | "SIGKILL",
    ) {
      if (closed || reservations.get(pid) !== reservation) {
        return { result: "gone" as const };
      }
      const state = inspectChildWaitState(pid);
      if (state.kind === "none") {
        return reservation.native
          ? { result: "gone" as const }
          : { failed: "Original process owner does not yet have kernel custody of this target" };
      }
      const startTime = getProcessInstanceStartTime(pid);
      if (state.kind === "exited" || (startTime !== null && startTime !== reservation.startTime)) {
        return { result: "gone" as const };
      }
      if (startTime === null) {
        return { failed: "process identity unavailable" };
      }
      reservation.native = true;
      return sendReservedProcessSignal(pid, reservation, signal);
    },
    /** Discovery selects candidates; a retained kernel wait pins every signal target. */
    drain(signal?: "SIGTERM" | "SIGKILL"): boolean {
      if (closed) {
        return true;
      }
      let failure: string | undefined;
      for (const pid of childPids()) {
        // WNOWAIT retains wait ownership until the synchronous signal/reap completes.
        const state = inspectChildWaitState(pid);
        if (state.kind === "none") {
          continue;
        }
        if (state.kind === "running" && signal) {
          let reservation = reservations.get(pid);
          if (!reservation?.native) {
            const startTime = getProcessInstanceStartTime(pid) ?? undefined;
            if (reservation && startTime === undefined) {
              continue;
            }
            if (!reservation || reservation.startTime !== startTime) {
              reservation = { startTime };
              reservations.set(pid, reservation);
            }
            reservation.native = true;
          }
          const result = sendReservedProcessSignal(pid, reservation, signal);
          if ("failed" in result) {
            failure ??= result.failed;
          }
        }
        if (state.kind === "exited" && !spawnedChildren.has(pid) && reapChild(pid)) {
          reservations.delete(pid);
        }
      }
      // Only ECHILD proves extinction; running and retained exit statuses do not.
      if (inspectChildWaitState().kind !== "none") {
        if (failure) {
          throw new Error(failure);
        }
        return false;
      }
      closed = true;
      process.off("SIGCHLD", reapExitedChildren);
      return true;
    },
  };
  // The live root can itself be waiting for an adopted child's process group to disappear.
  const reapExitedChildren = () => {
    try {
      owner.drain();
    } catch {
      // The final explicit drain remains authoritative if this observation fails.
    }
  };
  return owner;
}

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

function childPids(): number[] {
  const children = new Set<number>();
  let sawChildrenFile = false;
  for (const thread of readdirSync("/proc/self/task")) {
    let value: string;
    try {
      value = readFileSync("/proc/self/task/" + thread + "/children", "utf8");
      sawChildrenFile = true;
    } catch (error) {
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
    return childPidsFromProcStat();
  }
  return [...children];
}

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
      if (
        Number(entry) !== process.pid &&
        (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH"))
      ) {
        continue;
      }
      throw error;
    }
    sawStatFile = true;
    const [, parentText] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const parent = Number(parentText);
    if (!/^\d+$/u.test(parentText ?? "") || !Number.isSafeInteger(parent)) {
      throw new Error("Linux process owner could not enumerate its children");
    }
    if (parent === process.pid) {
      children.push(Number(entry));
    }
  }
  if (!sawStatFile) {
    throw new Error("Linux process owner could not enumerate its children");
  }
  return children;
}

function outsideProcessGroup(pid: number, group: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    return Number.isSafeInteger(pgid) && pgid > 0 && pgid !== group;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH")) {
      return false;
    }
    throw error;
  }
}

export function acquireLinuxChildSubreaper() {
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
  const signaledChildren = new Map<number, "SIGTERM" | "SIGKILL">();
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
    child.once("exit", () => {
      spawnedChildren.delete(pid);
      signaledChildren.delete(pid);
    });
  };
  if (childPids().length > 0) {
    throw new Error("Linux child ownership requires a dedicated owner without existing children");
  }
  let closed = false;
  const owner = {
    retainSpawnedChild,
    children: childPids,
    isEmpty: () => inspectChildWaitState().kind === "none",
    drain(signal?: "SIGTERM" | "SIGKILL", gracefulGroup?: number): boolean {
      if (closed) {
        return true;
      }
      for (const pid of childPids()) {
        const state = inspectChildWaitState(pid);
        if (state.kind === "none") {
          continue;
        }
        const previousSignal = signaledChildren.get(pid);
        if (
          state.kind === "running" &&
          signal &&
          previousSignal !== signal &&
          previousSignal !== "SIGKILL" &&
          (signal === "SIGKILL" ||
            gracefulGroup === undefined ||
            outsideProcessGroup(pid, gracefulGroup))
        ) {
          try {
            process.kill(pid, signal);
          } catch (error) {
            if (!hasErrnoCode(error, "ESRCH")) {
              throw error;
            }
          }
          signaledChildren.set(pid, signal);
        }
        if (state.kind === "exited" && !spawnedChildren.has(pid) && reapChild(pid)) {
          signaledChildren.delete(pid);
        }
      }
      if (inspectChildWaitState().kind !== "none") {
        return false;
      }
      closed = true;
      process.off("SIGCHLD", reapExitedChildren);
      return true;
    },
  };
  const reapExitedChildren = () => {
    try {
      owner.drain();
    } catch {}
  };
  return owner;
}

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
  const deniedChildren = new Set<number>();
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
      deniedChildren.delete(pid);
    });
  };
  if (childPids().length > 0) {
    throw new Error("Linux child ownership requires a dedicated owner without existing children");
  }
  let closed = false;
  const owner = {
    retainSpawnedChild,
    children: childPids,
    /** Adopted children that are still present and answered EPERM to a signal. */
    denied(): number[] {
      const present = new Set(childPids());
      return [...deniedChildren].filter((pid) => present.has(pid));
    },
    /** The denied children, only when every remaining adopted child is one; otherwise empty. */
    deniedOnly(): number[] {
      const denied = owner.denied();
      return denied.length > 0 && childPids().every((pid) => denied.includes(pid)) ? denied : [];
    },
    drain(signal?: "SIGTERM" | "SIGKILL", gracefulGroup?: number): boolean {
      if (closed) {
        return true;
      }
      for (const pid of childPids()) {
        const state = inspectChildWaitState(pid);
        if (state.kind === "none") {
          deniedChildren.delete(pid);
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
            // Only the latest signal result counts: a child that refused SIGTERM
            // but took SIGKILL is signalable now, so it is waited for and reaped
            // like any other instead of being treated as denied.
            deniedChildren.delete(pid);
          } catch (error) {
            // A subreaper adopts every orphaned descendant, including one that
            // changed uid (sudo, a setuid helper, a sandbox that drops
            // privileges). Signalling it answers EPERM. Like ESRCH, that is not
            // a cleanup failure: the loop keeps waiting for the child to exit,
            // and denied() names it so a bounded caller can report it.
            if (hasErrnoCode(error, "EPERM")) {
              deniedChildren.add(pid);
            } else if (!hasErrnoCode(error, "ESRCH")) {
              throw error;
            }
          }
          signaledChildren.set(pid, signal);
        }
        if (state.kind === "exited" && !spawnedChildren.has(pid) && reapChild(pid)) {
          signaledChildren.delete(pid);
          deniedChildren.delete(pid);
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

/**
 * Drains with SIGKILL until every adopted child is gone. A child the kernel
 * denies signals to (it changed uid) is waited for like any other, but only for
 * `budgetMs`: when the budget is spent and every remaining child is such a
 * child, the drain stops and names them, so the caller reports cleanup as
 * unconfirmed instead of polling and holding its descriptors without bound.
 */
export async function drainWithinBudget(
  owner: Pick<ReturnType<typeof acquireLinuxChildSubreaper>, "deniedOnly" | "drain">,
  budgetMs: number,
  sleep: (ms: number) => Promise<unknown> = (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
  now: () => number = () => performance.now(),
): Promise<{ extinct: true } | { extinct: false; denied: number[] }> {
  const startedAt = now();
  while (!owner.drain("SIGKILL")) {
    const denied = now() - startedAt >= budgetMs ? owner.deniedOnly() : [];
    if (denied.length > 0) {
      return { extinct: false, denied };
    }
    await sleep(10);
  }
  return { extinct: true };
}

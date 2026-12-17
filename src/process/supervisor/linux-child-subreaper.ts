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
import { createServiceChildCleanupTrace } from "./service-child-cleanup-trace.ts";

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

type NativeDiagnostic = Record<string, string | number | boolean | null | undefined>;

function errno(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "unknown";
}

function createNativeCleanupDiagnostic() {
  const enabled = Boolean(process.env.OPENCLAW_UI_E2E_DIAGNOSTIC_DIR);
  let fields: NativeDiagnostic = {};
  const trace = createServiceChildCleanupTrace(() => fields);
  const record = (phase: string, values: NativeDiagnostic) => {
    if (!enabled) {
      return;
    }
    fields = values;
    trace("native-" + phase, typeof values.signal === "string" ? values.signal : undefined);
  };
  const proc = (targetPid: number, drainSequence: number, signal: string) => {
    if (!enabled) {
      return;
    }
    const started = process.hrtime.bigint();
    const sample = (path: string, taskId?: number) => {
      const values: NativeDiagnostic = { targetPid, taskId, drainSequence, signal };
      try {
        const stat = readFileSync(path + "/stat", "utf8");
        const parts = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        values.kernelState = parts[0];
        values.kernelParentPid = Number(parts[1]);
        values.kernelGroup = Number(parts[2]);
        values.startTicks = parts[19];
        const status = readFileSync(path + "/status", "utf8");
        for (const line of status.split("\n")) {
          const match =
            /^(Tgid|Pid|PPid|TracerPid|Threads|SigPnd|ShdPnd|SigBlk|SigIgn|SigCgt|voluntary_ctxt_switches|nonvoluntary_ctxt_switches):\s*([0-9a-f]+)$/u.exec(
              line,
            );
          if (match) {
            values[match[1]!] = match[2];
          }
        }
        const wchan = readFileSync(path + "/wchan", "utf8").trim();
        if (/^[a-zA-Z0-9_+.-]{1,128}$/u.test(wchan)) {
          values.wchan = wchan;
        }
        values.procPresent = true;
      } catch (error) {
        values.procError = errno(error);
      }
      record("proc", values);
    };
    sample(`/proc/${targetPid}`);
    try {
      const tasks = readdirSync(`/proc/${targetPid}/task`).filter((entry) => /^\d+$/u.test(entry));
      record("tasks", { targetPid, drainSequence, signal, taskCount: tasks.length, taskLimit: 32 });
      for (const task of tasks.slice(0, 32)) {
        sample(`/proc/${targetPid}/task/${task}`, Number(task));
      }
    } catch (error) {
      record("tasks-error", {
        targetPid,
        drainSequence,
        signal,
        errno: errno(error),
      });
    }
    record("proc-finished", {
      targetPid,
      drainSequence,
      signal,
      elapsedNs: (process.hrtime.bigint() - started).toString(),
    });
  };
  return { enabled, record, proc };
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
  const diagnostic = createNativeCleanupDiagnostic();
  let drainSequence = 0;
  let lastSampleAt = 0;
  let lastSampleSignal: string | undefined;
  let lastDrainAt: bigint | undefined;
  const spawnedChildren = new Set<number>();
  const signaledChildren = new Map<number, "SIGTERM" | "SIGKILL">();
  let observingChildExits = false;
  const retainSpawnedChild = (pid: number, child: Pick<ChildProcess, "pid" | "once">) => {
    if (child.pid !== pid || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new Error("Linux child ownership requires a spawned root");
    }
    spawnedChildren.add(pid);
    diagnostic.record("root-retained", { targetPid: pid });
    if (!observingChildExits) {
      process.on("SIGCHLD", reapExitedChildren);
      observingChildExits = true;
    }
    child.once("exit", () => {
      diagnostic.record("root-exit-callback", { targetPid: pid });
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
    drain(signal?: "SIGTERM" | "SIGKILL", gracefulGroup?: number): boolean {
      if (closed) {
        return true;
      }
      const iteration = ++drainSequence;
      const started = process.hrtime.bigint();
      diagnostic.record("drain-start", {
        drainSequence: iteration,
        signal,
        sincePreviousNs: lastDrainAt === undefined ? undefined : (started - lastDrainAt).toString(),
      });
      lastDrainAt = started;
      const children = childPids();
      diagnostic.record("enumerated", {
        drainSequence: iteration,
        signal,
        childCount: children.length,
        elapsedNs: (process.hrtime.bigint() - started).toString(),
      });
      for (const pid of children) {
        diagnostic.record("wait-before", { drainSequence: iteration, targetPid: pid, signal });
        const state = inspectChildWaitState(pid);
        diagnostic.record("wait-after", {
          drainSequence: iteration,
          targetPid: pid,
          signal,
          waitKind: state.kind,
          spawned: spawnedChildren.has(pid),
          previousSignal: signaledChildren.get(pid),
        });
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
          diagnostic.record("signal-before", { drainSequence: iteration, targetPid: pid, signal });
          try {
            process.kill(pid, signal);
            diagnostic.record("signal-result", {
              drainSequence: iteration,
              targetPid: pid,
              signal,
              accepted: true,
            });
          } catch (error) {
            diagnostic.record("signal-result", {
              drainSequence: iteration,
              targetPid: pid,
              signal,
              accepted: false,
              errno: errno(error),
            });
            if (!hasErrnoCode(error, "ESRCH")) {
              throw error;
            }
          }
          signaledChildren.set(pid, signal);
        }
        if (state.kind === "exited" && !spawnedChildren.has(pid) && reapChild(pid)) {
          diagnostic.record("reaped", { drainSequence: iteration, targetPid: pid });
          signaledChildren.delete(pid);
        }
      }
      if (
        diagnostic.enabled &&
        signal &&
        (lastSampleSignal !== signal || Date.now() - lastSampleAt >= 100)
      ) {
        lastSampleSignal = signal;
        lastSampleAt = Date.now();
        const observed = [...new Set([...spawnedChildren, ...children])];
        diagnostic.record("sample-start", {
          drainSequence: iteration,
          signal,
          observedCount: observed.length,
          processLimit: 8,
        });
        for (const pid of observed.slice(0, 8)) {
          diagnostic.proc(pid, iteration, signal);
        }
      }
      diagnostic.record("wait-any-before", { drainSequence: iteration, signal });
      const anyState = inspectChildWaitState();
      diagnostic.record("drain-end", {
        drainSequence: iteration,
        signal,
        waitKind: anyState.kind,
        elapsedNs: (process.hrtime.bigint() - started).toString(),
      });
      if (anyState.kind !== "none") {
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

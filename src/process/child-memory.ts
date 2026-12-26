import { AsyncLocalStorage } from "node:async_hooks";
import { readFile as readFileCallback, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import { hasErrnoCode } from "../infra/errno.js";
import { readCgroupV2MemoryLimits } from "../infra/host-memory.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readSmallKernelFile, supportsKernelReadBuffer } from "./small-kernel-file.js";

const rssField = Buffer.from("\nVmRSS:");
const swapField = Buffer.from("\nVmSwap:");
const rollupRssField = Buffer.from("\nRss:");
const pssField = Buffer.from("\nPss:");
const swapPssField = Buffer.from("\nSwapPss:");
const quietIntervalMs = 5000;
const rssRankingMargin = 0.1;

function readStatusNumber(buffer: Buffer, field: Buffer): number {
  const start = buffer.indexOf(field);
  if (start < 0) {
    return 0;
  }
  let offset = start + field.length;
  while (buffer[offset] === 32 || buffer[offset] === 9) {
    offset++;
  }
  let value = 0;
  while (true) {
    const digit = buffer[offset++];
    if (digit === undefined || digit < 48 || digit > 57) {
      return value;
    }
    value = value * 10 + digit - 48;
  }
}

export type HostExecMemoryBudget = { memoryBytes: number; swapBytes: number };
export type HostExecMemoryUsage = HostExecMemoryBudget;

function constrainToCgroupAncestors(capacity: HostExecMemoryBudget): void {
  const limits = readCgroupV2MemoryLimits(["memory.max", "memory.high", "memory.swap.max"]);
  for (const [file, value] of Object.entries(limits)) {
    const dimension = file === "memory.swap.max" ? "swapBytes" : "memoryBytes";
    capacity[dimension] = Math.min(capacity[dimension], value);
  }
}

function resolveHostExecMemoryBudget(): HostExecMemoryBudget | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const constrained = process.constrainedMemory();
  const capacity = {
    memoryBytes: constrained > 0 ? Math.min(os.totalmem(), constrained) : os.totalmem(),
    swapBytes: 0,
  };
  try {
    capacity.swapBytes =
      Number(/^SwapTotal:\s+(\d+)/mu.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) * 1024;
  } catch {}
  constrainToCgroupAncestors(capacity);
  const total = capacity.memoryBytes;
  const gatewayRss = process.memoryUsage.rss();
  const hostReserve = Math.max(256 * 1024 ** 2, total / 8);
  const gatewayReserve = Math.max(total / 8, gatewayRss * 1.5);
  const singleCommandAllowance = Math.min(total / 4, (total - gatewayRss) / 2);
  const memoryBytes = Math.max(
    1,
    Math.floor(Math.max(total - hostReserve - gatewayReserve, singleCommandAllowance)),
  );
  return {
    memoryBytes:
      memoryBytes < 1024 ** 2 ? memoryBytes : Math.floor(memoryBytes / 1024 ** 2) * 1024 ** 2,
    swapBytes: Math.floor(Math.min(capacity.swapBytes, total / 4)),
  };
}

type SampledMemory = HostExecMemoryUsage & {
  exact?: boolean;
  rssBytes?: number;
  sharedSwap?: boolean;
};
type Census = {
  memory: (pid: number) => Promise<SampledMemory>;
  proportional?: (pid: number) => Promise<SampledMemory | undefined>;
  children: (pid: number) => Promise<number[]>;
};
type Snapshot = { pids: ReadonlyMap<number, SampledMemory>; extra: HostExecMemoryUsage };
const emptySnapshot: Snapshot = { pids: new Map(), extra: { memoryBytes: 0, swapBytes: 0 } };
type Watch = {
  due: number;
  recheck?: boolean;
  rssOvercount?: number;
  sharedSwap?: boolean;
  snapshot: Snapshot;
  usage: HostExecMemoryUsage;
  cancelling: boolean;
  confirmFailed?: boolean;
  sample: (census: Census, preserveDue?: number) => Promise<void>;
  limit: (observed: HostExecMemoryUsage, budget: HostExecMemoryBudget) => Promise<void>;
};
const owner = resolveGlobalSingleton(
  Symbol.for("openclaw.hostExecMemory"),
  (): {
    budget?: HostExecMemoryBudget;
    watches: Set<Watch>;
    pidWatches: Map<number, Set<Watch>>;
    total: HostExecMemoryUsage;
    timer?: NodeJS.Timeout;
    timerDue?: number;
    rankDue?: number;
    recheckDue?: number;
    sampling: boolean;
    assessmentPending: boolean;
  } => ({
    watches: new Set(),
    pidWatches: new Map(),
    total: { memoryBytes: 0, swapBytes: 0 },
    sampling: false,
    assessmentPending: false,
  }),
);

export function getHostExecMemoryBudget(): HostExecMemoryBudget | undefined {
  return (owner.budget = resolveHostExecMemoryBudget());
}

function formatLimit(observed: HostExecMemoryUsage, budget: HostExecMemoryBudget): string {
  const mib = (bytes: number) => Math.ceil(bytes / 1024 ** 2);
  return `Command killed because the shared host exec memory budget was exceeded (RAM ${mib(observed.memoryBytes)}/${mib(budget.memoryBytes)} MiB; swap ${mib(observed.swapBytes)}/${mib(budget.swapBytes)} MiB). Reduce concurrent work or input size. Check completed side effects before retrying; commands are never automatically replayed.`;
}

function shareReads<T>(read: (pid: number) => Promise<T>): (pid: number) => Promise<T> {
  const reads = new Map<number, Promise<T>>();
  return (pid) => {
    let pending = reads.get(pid);
    if (!pending) {
      pending = read(pid);
      reads.set(pid, pending);
    }
    return pending;
  };
}

function needsProportionalCheck(
  pid: number,
  estimate: HostExecMemoryUsage,
  budget: HostExecMemoryBudget,
): boolean {
  const pressure = nearBudget(owner.total, budget);
  const swapPressure = estimate.swapBytes > 0 && estimate.swapBytes >= budget.swapBytes / 2;
  if (!pressure && !swapPressure) {
    return false;
  }
  const watches = owner.pidWatches.get(pid);
  if (!watches) {
    return false;
  }
  for (const watch of watches) {
    const charge = watch.snapshot.pids.get(pid);
    if (
      charge?.exact &&
      ((pressure && charge.memoryBytes > estimate.memoryBytes) ||
        charge.swapBytes !== estimate.swapBytes)
    ) {
      return true;
    }
  }
  return false;
}

async function readStatus(pid: number): Promise<SampledMemory | undefined> {
  const status = await readSmallKernelFile(`/proc/${pid}/status`);
  if (!status.includes(rssField)) {
    return undefined;
  }
  return {
    memoryBytes: readStatusNumber(status, rssField) * 1024,
    swapBytes: readStatusNumber(status, swapField) * 1024,
    exact: false,
  };
}

function createCensus(): { regular: Census; exact: Census } {
  const readRollup = shareReads(async (pid: number): Promise<SampledMemory | undefined> => {
    try {
      const rollup = await readSmallKernelFile(`/proc/${pid}/smaps_rollup`);
      if (rollup.includes(pssField)) {
        return {
          memoryBytes: readStatusNumber(rollup, pssField) * 1024,
          swapBytes: readStatusNumber(rollup, swapPssField) * 1024,
          rssBytes: rollup.includes(rollupRssField)
            ? readStatusNumber(rollup, rollupRssField) * 1024
            : undefined,
          exact: true,
        };
      }
    } catch {}
    return undefined;
  });
  const exactMemory = shareReads(async (pid: number): Promise<SampledMemory> => {
    const rollup = await readRollup(pid);
    if (rollup) {
      return rollup;
    }
    const status = await readStatus(pid);
    return status
      ? { ...status, rssBytes: status.memoryBytes, exact: true }
      : { memoryBytes: 0, swapBytes: 0, rssBytes: 0, exact: true };
  });
  const memory = shareReads(async (pid: number): Promise<SampledMemory> => {
    const budget = owner.budget;
    if (budget && !exceededDimension(owner.total, budget)) {
      try {
        const status = await readStatus(pid);
        if (
          status &&
          !exceededDimension(status, budget) &&
          !needsProportionalCheck(pid, status, budget)
        ) {
          return status;
        }
        const measured = await exactMemory(pid);
        return status && status.swapBytes > measured.swapBytes
          ? { ...measured, sharedSwap: true }
          : measured;
      } catch (statusError) {
        const rollup = await readRollup(pid);
        if (rollup) {
          return rollup;
        }
        throw statusError;
      }
    }
    return await exactMemory(pid);
  });
  const children = shareReads(readChildren);
  return {
    regular: { memory, proportional: readRollup, children },
    exact: { memory: exactMemory, children },
  };
}

export async function readCgroupMemoryUsage(directory: string): Promise<HostExecMemoryUsage> {
  const [memory, swap] = await Promise.all([
    readSmallKernelFile(`${directory}/memory.current`),
    readSmallKernelFile(`${directory}/memory.swap.current`),
  ]);
  const memoryBytes = Number(memory.toString().trim());
  const swapBytes = Number(swap.toString().trim());
  if (
    !Number.isFinite(memoryBytes) ||
    memoryBytes < 0 ||
    !Number.isFinite(swapBytes) ||
    swapBytes < 0
  ) {
    throw new Error("Host exec cgroup memory usage is unavailable");
  }
  return { memoryBytes, swapBytes };
}

async function readChildren(pid: number): Promise<number[]> {
  const taskDirectory = `/proc/${pid}/task`;
  const tids = await readdir(taskDirectory);
  const options = supportsKernelReadBuffer ? { buffer: Buffer.allocUnsafe(4096) } : undefined;
  const pids: number[] = [];
  return new Promise((resolve, reject) => {
    let index = 0;
    let file: string;
    const onRead = (error: NodeJS.ErrnoException | null, children: Buffer) => {
      if (error) {
        if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ESRCH")) {
          reject(error);
          return;
        }
      } else {
        let childPid = 0;
        for (let offset = 0; offset <= children.length; offset++) {
          const digit = children[offset];
          if (digit !== undefined && digit >= 48 && digit <= 57) {
            childPid = childPid * 10 + digit - 48;
          } else if (childPid > 0) {
            pids.push(childPid);
            childPid = 0;
          }
        }
      }
      next();
    };
    const onBufferedRead: typeof onRead = (error, children) => {
      if (hasErrnoCode(error, "ERR_INVALID_ARG_VALUE")) {
        readFileCallback(file, onRead);
      } else {
        onRead(error, children);
      }
    };
    const next = () => {
      if (index === tids.length) {
        resolve(pids);
        return;
      }
      file = `${taskDirectory}/${tids[index++]}/children`;
      if (options) {
        readFileCallback(file, options, onBufferedRead);
      } else {
        readFileCallback(file, undefined, onRead);
      }
    };
    next();
  });
}

async function readTreeMemory(
  rootPid: number,
  stopped: () => boolean,
  census: Census,
  watch: Watch,
): Promise<Snapshot> {
  const pids = new Map<number, SampledMemory>();
  const seen = new Set([rootPid]);
  let swapBytes = 0;
  for (const pid of seen) {
    if (stopped()) {
      break;
    }
    try {
      const usage = await census.memory(pid);
      if (stopped()) {
        break;
      }
      for (const child of await census.children(pid)) {
        seen.add(child);
      }
      pids.set(pid, usage);
      swapBytes += usage.swapBytes;
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ESRCH")) {
        throw error;
      }
    }
  }
  if (
    watch.sharedSwap &&
    census.proportional &&
    owner.budget &&
    swapBytes > owner.budget.swapBytes
  ) {
    for (const [pid, usage] of pids) {
      if (stopped()) {
        break;
      }
      if (!usage.exact && usage.swapBytes > 0) {
        const rollup = await census.proportional(pid);
        if (rollup) {
          pids.set(pid, { ...rollup, exact: false });
        }
      }
    }
    watch.recheck = true;
  }
  return { pids, extra: emptySnapshot.extra };
}

function updatePidCharge(
  watch: Watch,
  pid: number,
  previous: HostExecMemoryUsage | undefined,
  next: HostExecMemoryUsage | undefined,
) {
  if (previous?.memoryBytes === next?.memoryBytes && previous?.swapBytes === next?.swapBytes) {
    return;
  }
  const pidWatches = owner.pidWatches.get(pid);
  let memoryBytes = 0;
  let swapBytes = 0;
  if (pidWatches) {
    for (const peer of pidWatches) {
      if (peer !== watch) {
        const usage = peer.snapshot.pids.get(pid)!;
        memoryBytes = Math.max(memoryBytes, usage.memoryBytes);
        swapBytes = Math.max(swapBytes, usage.swapBytes);
      }
    }
  }
  owner.total.memoryBytes +=
    Math.max(memoryBytes, next?.memoryBytes ?? 0) -
    Math.max(memoryBytes, previous?.memoryBytes ?? 0);
  owner.total.swapBytes +=
    Math.max(swapBytes, next?.swapBytes ?? 0) - Math.max(swapBytes, previous?.swapBytes ?? 0);
  if (!next) {
    pidWatches?.delete(watch);
    if (!pidWatches?.size) {
      owner.pidWatches.delete(pid);
    }
  } else if (!previous) {
    if (pidWatches) {
      pidWatches.add(watch);
    } else {
      owner.pidWatches.set(pid, new Set([watch]));
    }
  }
}

function replaceSnapshot(watch: Watch, snapshot: Snapshot, rootPid?: number): boolean {
  const previous = watch.snapshot;
  owner.total.memoryBytes += snapshot.extra.memoryBytes - previous.extra.memoryBytes;
  owner.total.swapBytes += snapshot.extra.swapBytes - previous.extra.swapBytes;
  for (const pid of previous.pids.keys()) {
    if (!snapshot.pids.has(pid)) {
      updatePidCharge(watch, pid, previous.pids.get(pid), undefined);
    }
  }
  const { usage } = watch;
  usage.memoryBytes = snapshot.extra.memoryBytes;
  usage.swapBytes = snapshot.extra.swapBytes;
  let rssBytes: number | undefined = watch.rssOvercount ? 0 : undefined;
  let newDescendant = false;
  let sharedSwap = false;
  for (const [pid, charge] of snapshot.pids) {
    const oldCharge = previous.pids.get(pid);
    newDescendant ||= !oldCharge && pid !== rootPid;
    if (watch.sharedSwap && oldCharge && charge.swapBytes !== oldCharge.swapBytes) {
      watch.sharedSwap = false;
    }
    sharedSwap ||= charge.sharedSwap === true;
    usage.memoryBytes += charge.memoryBytes;
    usage.swapBytes += charge.swapBytes;
    if (rssBytes !== undefined) {
      rssBytes = charge.rssBytes === undefined ? undefined : rssBytes + charge.rssBytes;
    }
    updatePidCharge(watch, pid, oldCharge, charge);
  }
  if (rssBytes !== undefined) {
    watch.rssOvercount = Math.max(0, rssBytes - usage.memoryBytes);
  }
  watch.sharedSwap ||= sharedSwap;
  watch.snapshot = snapshot;
  return newDescendant;
}

function nearBudget(usage: HostExecMemoryUsage, budget: HostExecMemoryBudget): boolean {
  return (
    usage.memoryBytes >= budget.memoryBytes / 2 ||
    (usage.swapBytes > 0 && usage.swapBytes >= budget.swapBytes / 2)
  );
}

function exceededDimension(
  usage: HostExecMemoryUsage,
  budget: HostExecMemoryBudget,
): keyof HostExecMemoryUsage | undefined {
  return usage.memoryBytes > budget.memoryBytes
    ? "memoryBytes"
    : usage.swapBytes > budget.swapBytes
      ? "swapBytes"
      : undefined;
}

function assess() {
  if (owner.assessmentPending) {
    return;
  }
  owner.assessmentPending = true;
  queueMicrotask(() => {
    owner.assessmentPending = false;
    const budget = owner.budget;
    if (!budget) {
      return;
    }
    const rankDue = owner.rankDue;
    owner.rankDue = undefined;
    const { total } = owner;
    if (!nearBudget(total, budget)) {
      if (rankDue !== undefined) {
        schedule();
      }
      return;
    }
    owner.recheckDue = Math.min(owner.recheckDue ?? Infinity, performance.now() + quietIntervalMs);
    const isApproximateWatch = (watch: Watch) => {
      for (const usage of watch.snapshot.pids.values()) {
        if (usage.exact === false) {
          return true;
        }
      }
      return false;
    };
    const approximateWatches = Array.from(owner.watches).filter(isApproximateWatch);
    const confirmApproximate = (targets: Watch[]) => {
      if (targets.length === 0) {
        return;
      }
      const { exact } = createCensus();
      for (const watch of targets) {
        const previousDue = watch.due;
        watch.due = Infinity;
        void watch.sample(exact, previousDue).catch(() => {});
      }
    };
    let dimension = exceededDimension(total, budget);
    for (const watch of owner.watches) {
      if (Number.isFinite(watch.due)) {
        watch.due = Math.min(watch.due, performance.now() + 1000);
      }
    }
    schedule();
    if (!dimension) {
      return;
    }
    const confirmedWatchCharge = (watch: Watch, dim: keyof HostExecMemoryUsage) => {
      let bytes = watch.snapshot.extra[dim];
      for (const usage of watch.snapshot.pids.values()) {
        if (usage.exact !== false) {
          bytes += usage[dim];
        }
      }
      return bytes;
    };
    let confirmedOnly = false;
    let reportedTotal: HostExecMemoryUsage = total;
    if (approximateWatches.length > 0) {
      const confirmedMemoryPids = new Map<number, number>();
      const confirmedSwapPids = new Map<number, number>();
      let provenMemory = 0;
      let provenSwap = 0;
      for (const watch of owner.watches) {
        provenMemory += watch.snapshot.extra.memoryBytes;
        provenSwap += watch.snapshot.extra.swapBytes;
        for (const [pid, usage] of watch.snapshot.pids) {
          if (usage.exact === false) {
            continue;
          }
          confirmedMemoryPids.set(
            pid,
            Math.max(confirmedMemoryPids.get(pid) ?? 0, usage.memoryBytes),
          );
          confirmedSwapPids.set(pid, Math.max(confirmedSwapPids.get(pid) ?? 0, usage.swapBytes));
        }
      }
      for (const bytes of confirmedMemoryPids.values()) {
        provenMemory += bytes;
      }
      for (const bytes of confirmedSwapPids.values()) {
        provenSwap += bytes;
      }
      const proven = { memoryBytes: provenMemory, swapBytes: provenSwap };
      const confirmedDimension = exceededDimension(proven, budget);
      const idleApproximate = approximateWatches.filter(
        (watch) => Number.isFinite(watch.due) && !watch.confirmFailed,
      );
      let needsRankConfirmation = false;
      if (confirmedDimension && (rankDue === undefined || performance.now() < rankDue)) {
        let confirmedWinner: Watch | undefined;
        let confirmedLargest = 0;
        for (const watch of owner.watches) {
          const charge = confirmedWatchCharge(watch, confirmedDimension);
          if (charge > confirmedLargest) {
            confirmedLargest = charge;
            confirmedWinner = watch;
          }
        }
        needsRankConfirmation = approximateWatches.some((watch) => {
          if (watch.confirmFailed || watch === confirmedWinner) {
            return false;
          }
          const estimate = watch.usage[confirmedDimension];
          if (confirmedDimension === "swapBytes") {
            return estimate > confirmedLargest;
          }
          const lowerBound = confirmedLargest * (1 - rssRankingMargin);
          return (
            estimate > lowerBound ||
            (lowerBound <= budget.memoryBytes && estimate >= confirmedLargest / 2)
          );
        });
      }
      if (!confirmedDimension || needsRankConfirmation) {
        if (needsRankConfirmation) {
          // An in-flight tree can still win. Give it one sampling interval, without
          // extending the deadline on every peer update or starting a second read.
          owner.rankDue = rankDue ?? performance.now() + 1000;
          schedule(owner.rankDue);
        }
        confirmApproximate(idleApproximate);
        return;
      }
      dimension = confirmedDimension;
      confirmedOnly = true;
      reportedTotal = proven;
    }
    let victim: Watch | undefined;
    let largest = 0;
    for (const watch of owner.watches) {
      if (watch.cancelling) {
        return;
      }
      const bytes = confirmedOnly ? confirmedWatchCharge(watch, dimension) : watch.usage[dimension];
      if (bytes > largest) {
        largest = bytes;
        victim = watch;
      }
    }
    if (victim) {
      const selected = victim;
      selected.cancelling = true;
      void selected.limit(reportedTotal, budget).catch(() => {
        selected.cancelling = false;
        process.emitWarning(
          "Host exec memory cancellation failed; shared memory protection is degraded",
        );
      });
    }
  });
}

function nextDue() {
  let due = owner.rankDue ?? Infinity;
  for (const watch of owner.watches) {
    due = Math.min(due, watch.due);
  }
  return due;
}

function schedule(addedDue?: number) {
  if (owner.sampling) {
    return;
  }
  // A new deadline can only move an armed timer earlier. Rescan after a batch,
  // a budget change or removal of the earliest watch.
  const due = addedDue === undefined ? nextDue() : Math.min(addedDue, owner.timerDue ?? Infinity);
  if (due === owner.timerDue) {
    return;
  }
  clearTimeout(owner.timer);
  owner.timer = undefined;
  owner.timerDue = undefined;
  if (!Number.isFinite(due)) {
    return;
  }
  owner.timer = runInDetachedAsyncContext(() =>
    setTimeout(() => sample(), Math.max(0, Math.ceil(due - performance.now()))),
  );
  owner.timerDue = due;
  owner.timer.unref();
}

function sample() {
  owner.timer = undefined;
  owner.timerDue = undefined;
  owner.sampling = true;
  if (owner.rankDue !== undefined && owner.rankDue <= performance.now()) {
    assess();
  }
  const now = performance.now();
  const { budget, total, watches } = owner;
  const recheck = owner.recheckDue !== undefined && owner.recheckDue <= now;
  if (recheck) {
    owner.recheckDue = undefined;
  }
  const due: Watch[] = [];
  let overcount = 0;
  let sharedTrees = 0;
  for (const watch of watches) {
    if (watch.due <= now + 999) {
      due.push(watch);
    }
    if (recheck) {
      watch.recheck = true;
    }
    if (watch.rssOvercount) {
      overcount += watch.rssOvercount;
      sharedTrees++;
    }
  }
  const headroom = (budget?.memoryBytes ?? 0) - total.memoryBytes;
  const { regular, exact } = createCensus();
  for (const watch of due) {
    if (
      watch.rssOvercount &&
      (overcount <= headroom || watch.rssOvercount <= headroom / sharedTrees)
    ) {
      watch.rssOvercount = undefined;
    }
    const swapPressure = watch.sharedSwap && budget && nearBudget(total, budget);
    const census = watch.recheck || watch.rssOvercount || swapPressure ? exact : regular;
    watch.recheck = false;
    watch.due = Infinity;
    void watch.sample(census).catch(() => {});
  }
  owner.sampling = false;
  schedule();
}

export function watchHostExecMemory(
  params: (
    | { pid: number; readUsage?: never }
    | {
        pid?: never;
        readUsage: () => Promise<HostExecMemoryUsage>;
      }
  ) & {
    onLimit: () => void | Promise<void>;
    onDiagnostic: (text: string) => void;
  },
): () => void {
  if (!getHostExecMemoryBudget()) {
    return () => {};
  }
  let warned = false;
  const watch: Watch = {
    due: performance.now() + 1000,
    snapshot: emptySnapshot,
    usage: { memoryBytes: 0, swapBytes: 0 },
    cancelling: false,
    limit: AsyncLocalStorage.bind(async (observed, budget) => {
      try {
        params.onDiagnostic(`\n${formatLimit(observed, budget)}\n`);
      } finally {
        await params.onLimit();
      }
    }),
    sample: AsyncLocalStorage.bind(async (census, preserveDue) => {
      if (!owner.watches.has(watch)) {
        return;
      }
      let intervalMs = 1000;
      try {
        const snapshot = params.readUsage
          ? { pids: emptySnapshot.pids, extra: await params.readUsage() }
          : await readTreeMemory(params.pid, () => !owner.watches.has(watch), census, watch);
        if (!owner.watches.has(watch)) {
          return;
        }
        watch.confirmFailed = false;
        const { memoryBytes, swapBytes } = watch.usage;
        const previousSize = watch.snapshot.pids.size;
        const newDescendant = replaceSnapshot(watch, snapshot, params.pid);
        if (newDescendant || previousSize !== snapshot.pids.size) {
          watch.rssOvercount = undefined;
          watch.sharedSwap = false;
        } else if (preserveDue !== undefined) {
          watch.rssOvercount = Math.max(0, memoryBytes - watch.usage.memoryBytes);
          watch.sharedSwap = swapBytes > watch.usage.swapBytes;
          watch.recheck ||= watch.sharedSwap;
        }
        intervalMs = newDescendant || watch.recheck ? 1000 : quietIntervalMs;
        assess();
      } catch {
        if (preserveDue !== undefined && owner.watches.has(watch)) {
          watch.confirmFailed = true;
          assess();
        }
        if (owner.watches.has(watch) && !warned) {
          warned = true;
          params.onDiagnostic(
            "\nWarning: OpenClaw could not read workload memory usage; shared memory protection is degraded. Check procfs and cgroup permissions.\n",
          );
        }
      } finally {
        if (owner.watches.has(watch)) {
          const scheduledDue = performance.now() + intervalMs;
          watch.due =
            preserveDue !== undefined ? Math.min(preserveDue, scheduledDue) : scheduledDue;
          schedule(watch.due);
        }
      }
    }),
  };
  if (
    !owner.watches.size &&
    owner.recheckDue !== undefined &&
    performance.now() - owner.recheckDue > quietIntervalMs
  ) {
    owner.recheckDue = undefined;
  }
  owner.watches.add(watch);
  schedule(watch.due);
  return () => {
    if (owner.watches.delete(watch)) {
      replaceSnapshot(watch, emptySnapshot);
      if (owner.rankDue !== undefined) {
        assess();
      }
      if (watch.due === owner.timerDue || !owner.watches.size) {
        schedule();
      }
    }
  };
}

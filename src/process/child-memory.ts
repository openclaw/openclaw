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
const pssField = Buffer.from("\nPss:");
const swapPssField = Buffer.from("\nSwapPss:");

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

export type HostExecMemoryUsage = { memoryBytes: number; swapBytes: number };
export type HostExecMemoryBudget = HostExecMemoryUsage & { throttleBytes: number };

// Co-tenant reserve: host memory held back for consumers outside the gateway
// (inference engines, desktop sessions). Zero (default) preserves stock
// behaviour exactly. When set, the exec budget is reduced by the reserve and
// re-evaluated against current MemAvailable on every assessment, so it shrinks
// as co-tenants grow instead of assuming the whole host is discretionary.
let hostExecMemoryReserveBytes = 0;

export function configureHostExecMemoryReserve(bytes: number): void {
  hostExecMemoryReserveBytes = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
}

export function getHostExecMemoryReserve(): number {
  return hostExecMemoryReserveBytes;
}

export function readHostMemAvailableBytes(): number | undefined {
  try {
    const match = /^MemAvailable:\s+(\d+)/mu.exec(readFileSync("/proc/meminfo", "utf8"));
    return match ? Number(match[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

export type HostExecBudgetInputs = {
  totalBytes: number;
  swapTotalBytes: number;
  gatewayRssBytes: number;
  reserveBytes: number;
  memAvailableBytes: number | undefined;
};

const MIN_DYNAMIC_BUDGET_BYTES = 256 * 1024 ** 2;

export function computeHostExecMemoryBudget(inputs: HostExecBudgetInputs): HostExecMemoryBudget {
  const {
    totalBytes: total,
    swapTotalBytes,
    gatewayRssBytes: gatewayRss,
    reserveBytes,
    memAvailableBytes,
  } = inputs;
  const hostReserve = Math.max(256 * 1024 ** 2, total / 8);
  const gatewayReserve = Math.max(total / 8, gatewayRss * 1.5) + reserveBytes;
  const singleCommandAllowance = Math.min(total / 4, (total - gatewayRss) / 2);
  const staticMemoryBytes = Math.max(total - hostReserve - gatewayReserve, singleCommandAllowance);
  let memoryBytes = staticMemoryBytes;
  if (reserveBytes > 0) {
    // Co-tenant-aware cap: current discretionary headroom, never above the
    // static design budget, floored so the budget cannot collapse to zero.
    const headroom =
      memAvailableBytes != null
        ? Math.max(0, memAvailableBytes - reserveBytes - hostReserve)
        : staticMemoryBytes;
    memoryBytes = Math.max(Math.min(staticMemoryBytes, headroom), MIN_DYNAMIC_BUDGET_BYTES);
  }
  const wholeMiB = (bytes: number) =>
    bytes < 1024 ** 2 ? bytes : Math.floor(bytes / 1024 ** 2) * 1024 ** 2;
  return {
    memoryBytes: wholeMiB(Math.max(1, Math.floor(memoryBytes))),
    swapBytes: Math.floor(Math.min(swapTotalBytes, total / 4)),
    throttleBytes: wholeMiB(Math.max(memoryBytes, total - gatewayReserve)),
  };
}

function constrainToCgroupAncestors(capacity: HostExecMemoryUsage): void {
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
  return computeHostExecMemoryBudget({
    totalBytes: capacity.memoryBytes,
    swapTotalBytes: capacity.swapBytes,
    gatewayRssBytes: process.memoryUsage.rss(),
    reserveBytes: hostExecMemoryReserveBytes,
    memAvailableBytes: hostExecMemoryReserveBytes > 0 ? readHostMemAvailableBytes() : undefined,
  });
}

export function getHostExecMemoryTotal(): HostExecMemoryUsage {
  return { memoryBytes: owner.total.memoryBytes, swapBytes: owner.total.swapBytes };
}

type SampledMemory = HostExecMemoryUsage & { exact?: boolean };
type Census = {
  memory: (pid: number) => Promise<SampledMemory>;
  children: (pid: number) => Promise<number[]>;
};
type Snapshot = { pids: ReadonlyMap<number, SampledMemory>; extra: HostExecMemoryUsage };
const emptySnapshot: Snapshot = { pids: new Map(), extra: { memoryBytes: 0, swapBytes: 0 } };
type Watch = {
  due: number;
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

function createCensus(forceExact = false): Census {
  const readStatus = async (pid: number): Promise<SampledMemory | undefined> => {
    const status = await readSmallKernelFile(`/proc/${pid}/status`);
    if (!status.includes(rssField)) {
      return undefined;
    }
    return {
      memoryBytes: readStatusNumber(status, rssField) * 1024,
      swapBytes: readStatusNumber(status, swapField) * 1024,
      exact: false,
    };
  };
  const readRollup = async (pid: number): Promise<SampledMemory | undefined> => {
    const rollup = await readSmallKernelFile(`/proc/${pid}/smaps_rollup`);
    if (rollup.includes(pssField)) {
      return {
        memoryBytes: readStatusNumber(rollup, pssField) * 1024,
        swapBytes: readStatusNumber(rollup, swapPssField) * 1024,
        exact: true,
      };
    }
    return undefined;
  };
  const memory = shareReads(async (pid: number): Promise<SampledMemory> => {
    const budget = owner.budget;
    let status: SampledMemory | undefined;
    if (!forceExact && budget && !nearBudget(owner.total, budget)) {
      try {
        status = await readStatus(pid);
      } catch (statusError) {
        const rollup = await readRollup(pid).catch(() => undefined);
        if (rollup) {
          return rollup;
        }
        throw statusError;
      }
      if (status && !nearBudget(status, budget)) {
        return status;
      }
    }
    try {
      const rollup = await readRollup(pid);
      if (rollup) {
        return rollup;
      }
    } catch (error) {
      if (status && hasErrnoCode(error, "ENOENT")) {
        return status;
      }
      if (hasErrnoCode(error, "ESRCH")) {
        status = undefined;
      }
    }
    status ??= await readStatus(pid);
    return status ? { ...status, exact: true } : { memoryBytes: 0, swapBytes: 0, exact: true };
  });
  return { memory, children: shareReads(readChildren) };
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
): Promise<Snapshot> {
  const pids = new Map<number, SampledMemory>();
  const seen = new Set([rootPid]);
  for (const pid of seen) {
    if (stopped()) {
      break;
    }
    try {
      const children = await census.children(pid);
      if (stopped()) {
        break;
      }
      for (const child of children) {
        seen.add(child);
      }
      pids.set(pid, await census.memory(pid));
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ESRCH")) {
        throw error;
      }
    }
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
  let newDescendant = false;
  for (const [pid, charge] of snapshot.pids) {
    const oldCharge = previous.pids.get(pid);
    newDescendant ||= !oldCharge && pid !== rootPid;
    usage.memoryBytes += charge.memoryBytes;
    usage.swapBytes += charge.swapBytes;
    updatePidCharge(watch, pid, oldCharge, charge);
  }
  watch.snapshot = snapshot;
  return newDescendant;
}

function nearBudget(usage: HostExecMemoryUsage, budget: HostExecMemoryBudget): boolean {
  return (
    usage.memoryBytes >= budget.memoryBytes / 2 ||
    (usage.swapBytes > 0 && usage.swapBytes >= budget.swapBytes / 2)
  );
}

function assess() {
  if (owner.assessmentPending) {
    return;
  }
  owner.assessmentPending = true;
  queueMicrotask(() => {
    owner.assessmentPending = false;
    if (hostExecMemoryReserveBytes > 0) {
      owner.budget = resolveHostExecMemoryBudget();
    }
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
      const exactCensus = createCensus(true);
      for (const watch of targets) {
        const previousDue = watch.due;
        watch.due = Infinity;
        void watch.sample(exactCensus, previousDue).catch(() => {});
      }
    };
    let dimension: keyof HostExecMemoryUsage | undefined =
      total.memoryBytes > budget.memoryBytes
        ? "memoryBytes"
        : total.swapBytes > budget.swapBytes
          ? "swapBytes"
          : undefined;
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
      const confirmedDimension: keyof HostExecMemoryUsage | undefined =
        provenMemory > budget.memoryBytes
          ? "memoryBytes"
          : provenSwap > budget.swapBytes
            ? "swapBytes"
            : undefined;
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
        needsRankConfirmation = approximateWatches.some(
          (watch) =>
            !watch.confirmFailed &&
            watch !== confirmedWinner &&
            watch.usage[confirmedDimension] > confirmedLargest,
        );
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
      reportedTotal = { memoryBytes: provenMemory, swapBytes: provenSwap };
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
  const due = Array.from(owner.watches).filter((watch) => watch.due <= performance.now() + 999);
  const census = createCensus(false);
  for (const watch of due) {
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
          : await readTreeMemory(params.pid, () => !owner.watches.has(watch), census);
        if (!owner.watches.has(watch)) {
          return;
        }
        watch.confirmFailed = false;
        intervalMs = replaceSnapshot(watch, snapshot, params.pid) ? 1000 : 5000;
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

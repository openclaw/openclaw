import { AsyncLocalStorage } from "node:async_hooks";
import { readFile as readFileCallback, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import { parseNodeReleaseVersion } from "../../node-version.mjs";
import type { GatewayConfig } from "../config/types.gateway.js";
import { hasErrnoCode } from "../infra/errno.js";
import { readCgroupV2MemoryLimits } from "../infra/host-memory.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const rssField = Buffer.from("\nVmRSS:");
const swapField = Buffer.from("\nVmSwap:");
const pssField = Buffer.from("\nPss:");
const swapPssField = Buffer.from("\nSwapPss:");

// Reuse the buffer API where available; Node 26.8+'s native one-shot reader is
// faster and exposes only the final file size to V8. Leave Bun's reader intact.
const nodeVersion = parseNodeReleaseVersion(process.versions.node);
const reuseReadBuffer =
  !process.versions.bun &&
  nodeVersion &&
  ((nodeVersion.major === 24 && nodeVersion.minor >= 19) ||
    (nodeVersion.major === 26 && nodeVersion.minor >= 4 && nodeVersion.minor < 8));
const nativeReadFile: (file: string) => Promise<Buffer> = promisify(readFileCallback);
const readKernelFile: (file: string, scratch?: Buffer<ArrayBuffer>) => Promise<Buffer> =
  reuseReadBuffer ? readSmallKernelFile : nativeReadFile;

// procfs reports size zero: readFile allocates 64 KiB even for empty children.
// Each traversal owns its scratch buffer; independent watches never share it.
function readSmallKernelFile(file: string, buffer = Buffer.allocUnsafe(4096)): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    readFileCallback(file, { buffer }, (error, content) => {
      if (hasErrnoCode(error, "ERR_INVALID_ARG_VALUE")) {
        // A large thread child list must remain complete; Node already closed it.
        nativeReadFile(file).then(resolve, reject);
      } else if (error) {
        reject(error);
      } else {
        resolve(content);
      }
    });
  });
}

function readStatusNumber(buffer: Buffer, field: Buffer): number {
  // status starts with Name, so these fields always follow a newline.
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

/** Reserve physical RAM for the host and Gateway; swap is a separate, finite allowance. */
type HostExecConfig = NonNullable<GatewayConfig["resources"]>["hostExec"];

function resolveHostExecMemoryBudget(config: HostExecConfig): HostExecMemoryBudget | undefined {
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
  } catch {
    // Without swap facts, do not promise additional capacity.
  }
  constrainToCgroupAncestors(capacity);
  const total = capacity.memoryBytes;
  const gatewayRss = process.memoryUsage.rss();
  const hostReserve = Math.max(256 * 1024 ** 2, total / 8);
  const gatewayReserve = Math.max(total / 8, gatewayRss * 1.5);
  // Extra growth reserves must not make a formerly fitting command unusable on
  // a small host. This floor is shared by all commands, rather than multiplied.
  const singleCommandAllowance = Math.min(total / 4, (total - gatewayRss) / 2);
  const autoMemoryBytes = Math.max(
    1,
    Math.floor(Math.max(total - hostReserve - gatewayReserve, singleCommandAllowance)),
  );
  const memoryBytes =
    config?.ramMiB === undefined ? autoMemoryBytes : Math.min(total, config.ramMiB * 1024 ** 2);
  const swapLimit = config?.swapMiB === undefined ? total / 4 : config.swapMiB * 1024 ** 2;
  return {
    // Whole MiB survive cgroup page rounding, avoiding repeated memory.high
    // writes (and writer-side reclaim on older kernels) for an unchanged budget.
    memoryBytes:
      memoryBytes < 1024 ** 2 ? memoryBytes : Math.floor(memoryBytes / 1024 ** 2) * 1024 ** 2,
    swapBytes: Math.floor(Math.min(capacity.swapBytes, swapLimit)),
  };
}

type Census = {
  memory: (pid: number) => Promise<HostExecMemoryUsage>;
  children: (pid: number) => Promise<number[]>;
};
type Snapshot = { pids: ReadonlyMap<number, HostExecMemoryUsage>; extra: HostExecMemoryUsage };
const emptySnapshot: Snapshot = { pids: new Map(), extra: { memoryBytes: 0, swapBytes: 0 } };
type Watch = {
  due: number;
  snapshot: Snapshot;
  usage: HostExecMemoryUsage;
  cancelling: boolean;
  sample: (census: Census) => Promise<void>;
  limit: (observed: HostExecMemoryUsage, budget: HostExecMemoryBudget) => Promise<void>;
};
const owner = resolveGlobalSingleton(
  Symbol.for("openclaw.hostExecMemory"),
  (): {
    config?: HostExecConfig;
    budget?: HostExecMemoryBudget;
    watches: Set<Watch>;
    pidWatches: Map<number, Set<Watch>>;
    total: HostExecMemoryUsage;
    timer?: NodeJS.Timeout;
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

/** Gateway startup supplies the validated host policy; never accept it from a command. */
export function initializeHostExecMemoryBudget(config: HostExecConfig): void {
  owner.config = config;
  owner.budget = undefined;
}

/** Keep the resolved allowance stable until the Gateway restarts. */
export function getHostExecMemoryBudget(): HostExecMemoryBudget | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  return (owner.budget ??= resolveHostExecMemoryBudget(owner.config));
}

function formatLimit(observed: HostExecMemoryUsage, budget: HostExecMemoryBudget): string {
  const mib = (bytes: number) => Math.ceil(bytes / 1024 ** 2);
  return `Command killed because the shared host exec memory budget was exceeded (RAM ${mib(observed.memoryBytes)}/${mib(budget.memoryBytes)} MiB; swap ${mib(observed.swapBytes)}/${mib(budget.swapBytes)} MiB). Reduce concurrent work or input size. Check completed side effects before retrying; commands are never automatically replayed.`;
}

/** Share parsed facts within a tick, without retaining procfs buffers or thread directories. */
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

async function readMemory(pid: number): Promise<HostExecMemoryUsage> {
  try {
    const rollup = await readKernelFile(`/proc/${pid}/smaps_rollup`);
    if (rollup.includes(pssField)) {
      return {
        memoryBytes: readStatusNumber(rollup, pssField) * 1024,
        swapBytes: readStatusNumber(rollup, swapPssField) * 1024,
      };
    }
  } catch {
    // Old kernels and non-dumpable processes keep the full resident charge.
  }
  const status = await readKernelFile(`/proc/${pid}/status`);
  return {
    memoryBytes: readStatusNumber(status, rssField) * 1024,
    swapBytes: readStatusNumber(status, swapField) * 1024,
  };
}

/** Durable units retain descendants even after their MainPID exits. */
export async function readCgroupMemoryUsage(directory: string): Promise<HostExecMemoryUsage> {
  const [memory, swap] = await Promise.all([
    readKernelFile(`${directory}/memory.current`),
    readKernelFile(`${directory}/memory.swap.current`),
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
  const pids: number[] = [];
  const buffer = reuseReadBuffer ? Buffer.allocUnsafe(4096) : undefined;
  // Complete one PID's shared discovery even if a consumer stops.
  for (const tid of await readdir(`/proc/${pid}/task`)) {
    try {
      const children = await readKernelFile(`/proc/${pid}/task/${tid}/children`, buffer);
      let childPid = 0;
      for (let offset = 0; offset <= children.length; offset++) {
        const digit = children[offset];
        if (digit !== undefined && digit >= 48 && digit <= 57) {
          childPid = childPid * 10 + digit - 48;
        } else {
          if (childPid > 0) {
            pids.push(childPid);
          }
          childPid = 0;
        }
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ESRCH")) {
        throw error;
      }
    }
  }
  return pids;
}

/** Follow every thread's children, including native-worker subprocesses. */
async function readTreeMemory(
  rootPid: number,
  stopped: () => boolean,
  census: Census,
): Promise<Snapshot> {
  const pids = new Map<number, HostExecMemoryUsage>();
  const seen = new Set([rootPid]);
  for (const pid of seen) {
    if (stopped()) {
      break;
    }
    try {
      pids.set(pid, await census.memory(pid));
      if (stopped()) {
        break;
      }
      for (const child of await census.children(pid)) {
        seen.add(child);
      }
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
  // Retained roots can have sampled this PID at different times. Sum the
  // change to the two maxima, considering only the watches that overlap here.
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
    const budget = getHostExecMemoryBudget();
    if (!budget) {
      return;
    }
    const { total } = owner;
    if (nearBudget(total, budget)) {
      for (const watch of owner.watches) {
        if (Number.isFinite(watch.due)) {
          watch.due = Math.min(watch.due, performance.now() + 1000);
        }
      }
      schedule();
    }
    const dimension =
      total.memoryBytes > budget.memoryBytes
        ? "memoryBytes"
        : total.swapBytes > budget.swapBytes
          ? "swapBytes"
          : undefined;
    // Retain the victim's charge until its native cleanup owner unregisters it.
    // One cancellation in flight avoids killing peers before that cleanup settles.
    if (!dimension) {
      return;
    }
    let victim: Watch | undefined;
    let largest = 0;
    for (const watch of owner.watches) {
      if (watch.cancelling) {
        return;
      }
      const bytes = watch.usage[dimension];
      if (bytes > largest) {
        largest = bytes;
        victim = watch;
      }
    }
    if (victim) {
      const selected = victim;
      selected.cancelling = true;
      void selected.limit(total, budget).catch(() => {
        // A failed manager request did not settle native cleanup. Retain the
        // charge and retry on the next ordinary sample instead of blocking peers.
        selected.cancelling = false;
        process.emitWarning(
          "Host exec memory cancellation failed; shared memory protection is degraded",
        );
      });
    }
  });
}

function schedule() {
  clearTimeout(owner.timer);
  if (owner.sampling || !owner.watches.size) {
    return;
  }
  const due = Math.min(...Array.from(owner.watches, (watch) => watch.due));
  if (!Number.isFinite(due)) {
    return;
  }
  owner.timer = runInDetachedAsyncContext(() =>
    setTimeout(() => sample(), Math.max(0, Math.ceil(due - performance.now()))),
  );
  owner.timer.unref();
}

function sample() {
  owner.sampling = true;
  const due = Array.from(owner.watches).filter((watch) => watch.due <= performance.now() + 999);
  const census = { memory: shareReads(readMemory), children: shareReads(readChildren) };
  for (const watch of due) {
    watch.due = Infinity;
    void watch.sample(census).catch(() => {});
  }
  // Pending trees settle independently; one stalled read cannot block peers.
  owner.sampling = false;
  schedule();
}

/** One installation owner accounts ordinary trees and disjoint durable cgroups. */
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
    sample: AsyncLocalStorage.bind(async (census) => {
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
        intervalMs = replaceSnapshot(watch, snapshot, params.pid) ? 1000 : 5000;
        assess();
      } catch {
        if (owner.watches.has(watch) && !warned) {
          warned = true;
          params.onDiagnostic(
            "\nWarning: OpenClaw could not read workload memory usage; shared memory protection is degraded. Check procfs and cgroup permissions.\n",
          );
        }
      } finally {
        watch.due = performance.now() + intervalMs;
        schedule();
      }
    }),
  };
  owner.watches.add(watch);
  schedule();
  return () => {
    if (owner.watches.delete(watch)) {
      replaceSnapshot(watch, emptySnapshot);
      schedule();
    }
  };
}

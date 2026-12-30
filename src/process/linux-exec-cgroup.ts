import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { sleep } from "../utils/sleep.js";
import { getHostExecMemoryBudget } from "./child-memory.js";
import { EXEC_CGROUP_CONTROLLERS } from "./linux-exec-cgroup-controllers.js";
import { readSmallKernelFile } from "./small-kernel-file.js";

declare const WORKER_DEPLOY_BUILD: boolean;

const cgroupMount = "/sys/fs/cgroup";

type ExecCgroupPolicy = { directory: string; sessions: boolean };
let service: {
  resolved?: boolean;
  root?: string;
  relative?: string;
  policy?: ExecCgroupPolicy | null;
  budget?: { bytes: number; applied: Promise<void> };
} = {};

export function reloadGatewayExecCgroup(): void {
  service = {};
}

export type ProcessExecutionIntent = "agent-tool" | "gateway-internal";

function sessionExecCgroup(directory: string, scopeKey: string): string {
  return path.join(
    directory,
    `session-${createHash("sha256").update(scopeKey).digest("hex").slice(0, 32)}`,
  );
}

export function usesAgentExecHostMemoryBudget(input: {
  executionIntent?: ProcessExecutionIntent;
  cleanupOwnership?: "external";
  workerMemoryBoundary?: "sandbox";
}): boolean {
  return (
    process.platform === "linux" &&
    input.executionIntent === "agent-tool" &&
    input.cleanupOwnership !== "external" &&
    !(
      typeof WORKER_DEPLOY_BUILD === "boolean" &&
      WORKER_DEPLOY_BUILD &&
      input.workerMemoryBoundary === "sandbox"
    )
  );
}

export function prepareAgentExecCgroupScope(directory: string, scopeKey?: string): string {
  const scope = scopeKey?.trim();
  return prepareAgentExecCgroupDirectory(
    scope ? sessionExecCgroup(directory, scope) : path.join(directory, "unscoped"),
  );
}

function prepareAgentExecCgroupDirectory(leaf: string): string {
  fs.mkdirSync(leaf, { recursive: true });
  const aggregateLimits = fs.readFileSync(path.join(path.dirname(leaf), "io.max"), "utf8").trim();
  for (const line of aggregateLimits.split("\n")) {
    const [device, ...fields] = line.split(/\s+/u);
    if (!device) {
      continue;
    }
    const limits = fields.map((field) => {
      const [key, value] = field.split("=");
      const limit = Number(value);
      return `${key}=${limit > 0 && Number.isFinite(limit) ? Math.max(1, Math.floor(limit / 2)) : value}`;
    });
    fs.writeFileSync(path.join(leaf, "io.max"), [device, ...limits].join(" "));
  }
  return leaf;
}

function joinAgentExecCgroup(directory: string): void {
  try {
    fs.writeFileSync(path.join(directory, "cgroup.procs"), "0");
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT") || !path.basename(directory).startsWith("session-")) {
      throw error;
    }
    prepareAgentExecCgroupDirectory(directory);
    fs.writeFileSync(path.join(directory, "cgroup.procs"), "0");
  }
}

let execCgroupCleanup = Promise.resolve();
const sessionLeaf = /^session-[a-f0-9]{32}$/u;
const sessionWatchers = new Map<string, fs.FSWatcher>();
let watcherEvents = new Map<string, fs.FSWatcher>();
let watcherBatch: NodeJS.Immediate | undefined;
let sweepAfter = "";
let cleanupLifetime:
  | {
      signal: AbortSignal;
      log: { info: (message: string) => void };
    }
  | undefined;

export function startAgentExecCgroupCleanup(
  signal: AbortSignal,
  log: { info: (message: string) => void },
): void {
  cleanupLifetime = { signal, log };
  sweepAfter = "";
  const stop = () => {
    for (const watcher of sessionWatchers.values()) {
      watcher.close();
    }
    sessionWatchers.clear();
    watcherEvents.clear();
    clearImmediate(watcherBatch);
    watcherBatch = undefined;
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
}

function unwatchSessionCgroup(directory: string): void {
  sessionWatchers.get(directory)?.close();
  sessionWatchers.delete(directory);
  watcherEvents.delete(directory);
}

function watchSessionCgroup(directory: string): void {
  if (sessionWatchers.has(directory) || sessionWatchers.size >= 256) {
    return;
  }
  const watcher = fs.watch(path.join(directory, "cgroup.events"), { persistent: false }, () => {
    if (sessionWatchers.get(directory) !== watcher) {
      return;
    }
    watcherEvents.set(directory, watcher);
    watcherBatch ??= setImmediate(() => {
      watcherBatch = undefined;
      const batch = watcherEvents;
      watcherEvents = new Map();
      if (batch.size > 0) {
        void enqueueCgroupCleanup({ source: "watcher", watchers: batch });
      }
    });
  });
  sessionWatchers.set(directory, watcher);
  watcher.on("error", (error) => {
    if (sessionWatchers.get(directory) === watcher) {
      unwatchSessionCgroup(directory);
    }
    if (!hasErrnoCode(error, "ENOENT")) {
      process.emitWarning(`Agent exec cgroup watcher failed: ${String(error)}`);
    }
  });
}

type CgroupCleanupBatch =
  | { source: "completion" | "sweep"; directories: string[] }
  | { source: "watcher"; watchers: ReadonlyMap<string, fs.FSWatcher> };

const pendingCleanups = new Map<string, Set<CgroupCleanupBatch>>();

function takePendingCleanup(directory: string, batch: CgroupCleanupBatch): boolean {
  const pending = pendingCleanups.get(directory);
  if (!pending?.delete(batch)) {
    return false;
  }
  if (pending.size === 0) {
    pendingCleanups.delete(directory);
  }
  return true;
}

function enqueueCgroupCleanup(batch: CgroupCleanupBatch): Promise<void> {
  if (batch.source !== "watcher") {
    for (const directory of batch.directories) {
      const pending = pendingCleanups.get(directory) ?? new Set<CgroupCleanupBatch>();
      pending.add(batch);
      pendingCleanups.set(directory, pending);
    }
  }
  execCgroupCleanup = execCgroupCleanup.then(async () => {
    const { source } = batch;
    const directories =
      source === "watcher"
        ? batch.watchers.keys()
        : batch.directories.filter((directory) => takePendingCleanup(directory, batch));
    const isCurrent = (directory: string) =>
      source !== "watcher" || batch.watchers.get(directory) === sessionWatchers.get(directory);
    let attempted = false;
    const counts = { reclaimed: 0, removed: 0, skippedPopulated: 0, errors: 0 };
    const buffer = Buffer.allocUnsafe(4096);
    const read = async (directory: string, file: string) =>
      (await readSmallKernelFile(path.join(directory, file), buffer)).toString("utf8");
    const isIdle = async (directory: string) =>
      /^populated 0$/mu.test(await read(directory, "cgroup.events")) &&
      !(await read(directory, "cgroup.procs")).trim();
    for (const directory of directories) {
      if (cleanupLifetime?.signal.aborted) {
        break;
      }
      // An earlier cleanup can retire the watcher while this event waits. A new
      // command may already be preparing a different leaf at the same path.
      if (!isCurrent(directory)) {
        continue;
      }
      attempted = true;
      try {
        try {
          watchSessionCgroup(directory);
        } catch (error) {
          if (!hasErrnoCode(error, "ENOENT")) {
            counts.errors++;
            process.emitWarning(`Agent exec cgroup watcher unavailable: ${String(error)}`);
          }
        }
        let idle = false;
        const deadline = performance.now() + 250;
        let reclaimed = false;
        while (!cleanupLifetime?.signal.aborted) {
          const current =
            performance.now() < deadline
              ? (await read(directory, "memory.current")).trim()
              : undefined;
          if (cleanupLifetime?.signal.aborted) {
            break;
          }
          idle = await isIdle(directory);
          if (
            !idle ||
            current === undefined ||
            Number(current) <= 1024 ** 2 ||
            !isCurrent(directory) ||
            cleanupLifetime?.signal.aborted ||
            performance.now() >= deadline
          ) {
            break;
          }
          try {
            await fs.promises.writeFile(path.join(directory, "memory.reclaim"), current, {
              flag: fs.constants.O_WRONLY,
            });
            reclaimed = true;
          } catch (error) {
            if (hasErrnoCode(error, "ENOENT")) {
              process.emitWarning(
                "Agent exec memory.reclaim unavailable; removing the empty session cgroup without reclaiming its cache.",
              );
              break;
            }
            if (!hasErrnoCode(error, "EAGAIN")) {
              throw error;
            }
          }
          await sleep(50);
        }
        if (reclaimed) {
          counts.reclaimed++;
        }
        if (cleanupLifetime?.signal.aborted) {
          break;
        }
        if (!isCurrent(directory)) {
          continue;
        }
        if (!idle) {
          counts.skippedPopulated++;
          continue;
        }
        await fs.promises.rmdir(directory);
        pendingCleanups.delete(directory);
        counts.removed++;
        unwatchSessionCgroup(directory);
      } catch (error) {
        if (hasErrnoCode(error, "EBUSY") || hasErrnoCode(error, "ENOTEMPTY")) {
          counts.skippedPopulated++;
        } else {
          unwatchSessionCgroup(directory);
          if (!hasErrnoCode(error, "ENOENT")) {
            counts.errors++;
            process.emitWarning(`Agent exec cgroup cleanup failed: ${String(error)}`);
          }
        }
      }
    }
    if (source === "watcher" && !attempted) {
      return;
    }
    cleanupLifetime?.log.info(
      `agent exec cgroup cleanup: source=${source} reclaimed=${counts.reclaimed} removed=${counts.removed} skippedPopulated=${counts.skippedPopulated} errors=${counts.errors} watching=${sessionWatchers.size}`,
    );
  });
  return execCgroupCleanup;
}

export function reclaimAgentExecCgroup(directory: string | undefined): Promise<void> {
  if (process.platform !== "linux" || !directory || !sessionLeaf.test(path.basename(directory))) {
    return Promise.resolve();
  }
  return enqueueCgroupCleanup({ source: "completion", directories: [directory] });
}

export async function sweepAgentExecCgroups(): Promise<void> {
  if (process.platform !== "linux" || cleanupLifetime?.signal.aborted) {
    return;
  }
  try {
    const root = resolveGatewayServiceCgroupDirectory();
    if (!service.relative?.endsWith(".service/gateway")) {
      return;
    }
    if (!root) {
      return;
    }
    const aggregate = path.join(root, "agent-exec");
    const names = (await fs.promises.readdir(aggregate))
      .filter((name) => sessionLeaf.test(name))
      .toSorted();
    const start = Math.max(
      0,
      names.findIndex((name) => name > sweepAfter),
    );
    const selected = names.slice(start, start + 256);
    sweepAfter = start + selected.length < names.length ? selected.at(-1)! : "";
    await enqueueCgroupCleanup({
      source: "sweep",
      directories: selected.map((name) => path.join(aggregate, name)),
    });
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      process.emitWarning(`Agent exec cgroup sweep failed: ${String(error)}`);
      cleanupLifetime?.log.info(
        "agent exec cgroup cleanup: source=sweep reclaimed=0 removed=0 skippedPopulated=0 errors=1",
      );
    }
  }
}

export async function releaseAgentExecCgroupScope(scopeKey?: string): Promise<void> {
  const scope = scopeKey?.trim();
  if (process.platform !== "linux" || !scope) {
    return;
  }
  try {
    const root = resolveGatewayServiceCgroupDirectory();
    if (root) {
      await reclaimAgentExecCgroup(sessionExecCgroup(path.join(root, "agent-exec"), scope));
    }
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      process.emitWarning(`Agent exec cgroup cleanup failed: ${String(error)}`);
    }
  }
}

export function resolveGatewayServiceCgroupDirectory(): string | undefined {
  if (service.resolved) {
    return service.root;
  }
  service.resolved = true;
  const relative = (service.relative = /^0::(.+)$/mu.exec(
    fs.readFileSync("/proc/self/cgroup", "utf8"),
  )?.[1]);
  const match =
    relative &&
    /^(\/(?:[^/]+\/)*[^/]+\.service)\/(?:gateway|agent-exec(?:\/(?:session-[a-f0-9]{32}|unscoped))?)$/u.exec(
      relative,
    );
  if (!match) {
    return undefined;
  }
  const root = path.join(cgroupMount, match[1]!);
  fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK);
  fs.accessSync(path.join(root, "cgroup.subtree_control"), fs.constants.W_OK);
  fs.accessSync(path.join(root, "gateway", "cgroup.procs"), fs.constants.W_OK);
  const available = new Set(
    fs.readFileSync(path.join(root, "cgroup.controllers"), "utf8").trim().split(/\s+/u),
  );
  if (!EXEC_CGROUP_CONTROLLERS.every((controller) => available.has(controller))) {
    throw new Error("the service has not delegated cpu, io, and memory controllers");
  }
  if (fs.readFileSync(path.join(root, "cgroup.procs"), "utf8").trim()) {
    throw new Error(
      "the service root still contains processes; move its launcher into the gateway leaf",
    );
  }
  return (service.root = root);
}

export async function applyAgentExecMemoryBudget(): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  try {
    const root = resolveGatewayServiceCgroupDirectory();
    if (!root || service.relative !== `${root.slice(cgroupMount.length)}/gateway`) {
      return;
    }
    const policy = resolveAgentExecCgroupPolicy();
    if (!policy) {
      return;
    }
    const budget = getHostExecMemoryBudget();
    if (!budget) {
      return;
    }
    const state = service;
    if (state.budget?.bytes !== budget.throttleBytes) {
      const applied = fs.promises
        .writeFile(path.join(policy.directory, "memory.high"), String(budget.throttleBytes), {
          flag: fs.constants.O_WRONLY | fs.constants.O_NONBLOCK,
        })
        .catch((error: unknown) => {
          state.budget = undefined;
          throw error;
        });
      state.budget = { bytes: budget.throttleBytes, applied };
    }
    await state.budget.applied;
  } catch (error) {
    process.emitWarning(
      `Agent exec cache protection unavailable; continuing with shared sampled memory protection: ${String(error)}`,
    );
  }
}

function resolveAgentExecCgroupPolicy(): ExecCgroupPolicy | null {
  if (service.policy !== undefined) {
    return service.policy;
  }
  service.policy = null;
  try {
    const root = resolveGatewayServiceCgroupDirectory();
    if (!root) {
      return null;
    }
    const enabled = new Set(
      fs.readFileSync(path.join(root, "cgroup.subtree_control"), "utf8").trim().split(/\s+/u),
    );
    const directory = path.join(root, "agent-exec");
    fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
    fs.accessSync(path.join(directory, "cgroup.procs"), fs.constants.W_OK);
    // Startup publishes cpu.weight=10 last; io.max stays empty without a state block device.
    const cpuWeight = fs.readFileSync(path.join(directory, "cpu.weight"), "utf8").trim();
    if (
      EXEC_CGROUP_CONTROLLERS.every((controller) => enabled.has(controller)) &&
      cpuWeight === "10"
    ) {
      const delegated = new Set(
        fs
          .readFileSync(path.join(directory, "cgroup.subtree_control"), "utf8")
          .trim()
          .split(/\s+/u),
      );
      service.policy = {
        directory,
        sessions: EXEC_CGROUP_CONTROLLERS.every((controller) => delegated.has(controller)),
      };
    }
  } catch {}
  return service.policy;
}

export function getAgentExecCgroup(scopeKey?: string): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const policy = resolveAgentExecCgroupPolicy();
  if (!policy) {
    return undefined;
  }
  const { directory, sessions } = policy;
  if (!sessions) {
    return directory;
  }
  try {
    return prepareAgentExecCgroupScope(directory, scopeKey);
  } catch (error) {
    process.emitWarning(
      `Session exec IO policy unavailable; using the shared exec budget: ${String(error)}`,
    );
    return path.join(directory, "unscoped");
  }
}

export function enterAgentExecCgroup(scopeKey?: string): void {
  const directory = getAgentExecCgroup(scopeKey);
  if (directory) {
    try {
      joinAgentExecCgroup(directory);
    } catch (error) {
      process.emitWarning(`Agent exec cgroup placement failed: ${String(error)}`);
    }
  }
}

export function spawnInAgentExecCgroup<T>(directory: string | undefined, spawn: () => T): T {
  if (!directory || process.platform !== "linux") {
    return spawn();
  }
  let moved = false;
  try {
    joinAgentExecCgroup(directory);
    moved = true;
  } catch (error) {
    process.emitWarning(`Agent exec cgroup placement failed: ${String(error)}`);
  }
  try {
    return spawn();
  } finally {
    if (moved) {
      try {
        const aggregate =
          path.basename(path.dirname(directory)) === "agent-exec"
            ? path.dirname(directory)
            : directory;
        fs.writeFileSync(path.join(path.dirname(aggregate), "gateway", "cgroup.procs"), "0");
      } catch (error) {
        process.emitWarning(
          `Spawn broker could not return to the Gateway cgroup: ${String(error)}`,
        );
      }
    }
  }
}

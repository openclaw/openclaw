import "../../worker-heap-flag.mjs";
import { channel } from "node:diagnostics_channel";
import { isMainThread, MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerRetirementReason } from "@openclaw/worker-runtime";
import { createRetainedOperation } from "@openclaw/worker-runtime/lifecycle";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readProcessInstance } from "./current-process-instance.js";
import type { DiagnosticMemoryUsage, WorkerMemorySample } from "./diagnostic-process-types.js";
import { freezeOwnedDiagnosticSnapshot } from "./diagnostic-value-snapshot.js";
import type { GcSample } from "./gc-observer.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import { resolveProcessRuntimeWorkerFile } from "./runtime-worker-process-generation.js";
import * as sqliteReaderMetrics from "./sqlite-reader-metrics.js";
import { buildWorkerCensus, type WorkerPoolPolicy } from "./worker-census.js";
import type { WorkerCpuHandle, WorkerMemoryMessage } from "./worker-cpu-types.js";
import {
  MAX_DIAGNOSTIC_WORKER_SLOTS,
  withWorkerRoleName,
  workerScriptName,
} from "./worker-diagnostic-script.js";
import {
  canObserveWorkerMessages,
  recordWorkerMessage,
  observeWorkerMessage,
  workerMessagePayloadBytes,
} from "./worker-message-metrics.js";
import type { WorkerPoolClass } from "./worker-pool-sizing.js";
import {
  collectPostgresBridgeCounters,
  summarizePostgresBridgeCounters,
  readPostgresBridgeCounters,
  type PostgresBridgeCounter,
} from "./worker-postgres-bridge-census.js";

const gcStorm = channel("openclaw.code-mode.gc-storm");

type WorkerSource = {
  script: string;
  internalMessages?: true;
  requestClass?: () => string | undefined;
  lifecycleMessages?: boolean;
  poolId?: number;
  policy?: WorkerPoolPolicy;
  taskMetrics?: NonNullable<DiagnosticMemoryUsage["workerTaskMetrics"]>[number];
  workerSlot?: number;
  hostedEndpoints?: () => number;
  started?: boolean;
  retirementReason?: WorkerRetirementReason;
  cpuUsage: () => Promise<NodeJS.CpuUsage | undefined>;
  heap?: {
    value: Omit<WorkerMemorySample, "arrayBuffers" | "gc"> & { arrayBuffers?: number };
    sampledAt: number;
  };
  heapPending?: boolean;
  memoryPort?: MessagePort;
  memoryReceive?: (record: WorkerMemoryMessage) => void;
  postgresBridgeCounters?: readonly PostgresBridgeCounter[];
  memoryPending?: boolean;
  memoryUnavailable?: boolean;
  memoryFlush?: ReturnType<typeof createRetainedOperation<void>>;
};

export type { WorkerRetirementReason } from "@openclaw/worker-runtime";

const trackedWorkers = resolveGlobalSingleton(Symbol.for("openclaw.workerCpuSources"), () => {
  process.on("worker", trackWorker);
  return {
    // SAFETY: The optional callback starts unset and only receives the typed observer below.
    gcObserver: undefined as
      | ((samples: GcSample[], thread: string, workerSlot?: number) => void)
      | undefined,
    postgresBridgeCount: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    postgresPoolSelfRootCount: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    postgresBridgeObservers: new Set<() => void>(),
    revision: 0,
    // SAFETY: Starts empty; only registry-owned snapshots are assigned below.
    cpuSources: undefined as ReturnType<typeof getTrackedWorkerCpuSources> | undefined,
    nextPoolId: 0,
    poolIds: new WeakMap<object, number>(),
    workers: new Map<WorkerCpuHandle, WorkerSource>(),
    lifecycle: new Map<string, { started: number; retired: Map<WorkerRetirementReason, number> }>(),
    taskMetrics: new Map<string, NonNullable<DiagnosticMemoryUsage["workerTaskMetrics"]>[number]>(),
  };
});

export function createCpuTrackedWorker(
  filename: ConstructorParameters<typeof Worker>[0],
  options?: ConstructorParameters<typeof Worker>[1],
  requestClass?: () => string | undefined,
): Worker {
  // Workers inherit a snapshot. Seed the process identity before a retained
  // host can outlive startup and create its own database workers.
  readProcessInstance();
  const worker = runWithMainThreadTask(
    `worker:${workerScriptName(filename, options?.eval)}`,
    () =>
      new Worker(
        options?.eval ? filename : resolveProcessRuntimeWorkerFile(filename),
        withWorkerRoleName(filename, options),
      ),
  );
  trackNativeWorkerForCpu(worker, filename, options?.eval);
  Object.assign(trackedWorkers.workers.get(worker)!, { internalMessages: true, requestClass });
  return worker;
}

export function trackNativeWorkerForCpu(
  worker: WorkerCpuHandle,
  filename: string | URL,
  evalSource = false,
): void {
  trackWorker(worker);
  const source = trackedWorkers.workers.get(worker)!;
  const script = workerScriptName(filename, evalSource);
  if (source.script !== script) {
    if (source.script === "bridge.worker.js") {
      Atomics.sub(trackedWorkers.postgresBridgeCount, 0, 1);
    }
    if (script === "bridge.worker.js") {
      Atomics.add(trackedWorkers.postgresBridgeCount, 0, 1);
    }
    source.script = script;
  }
  if (source.script === "sqlite-store.worker.js") {
    attributeWorkerMetrics(source, "writer");
  }
  if (source.script === "code-mode-node.worker.js" && source.workerSlot === undefined) {
    const occupied = new Set([...trackedWorkers.workers.values()].map((entry) => entry.workerSlot));
    for (let slot = 1; slot <= MAX_DIAGNOSTIC_WORKER_SLOTS; slot++) {
      if (!occupied.has(slot)) {
        source.workerSlot = slot;
        break;
      }
    }
  }
  source.lifecycleMessages =
    source.script === "openclaw-state-lease-heartbeat.worker.js" ||
    source.script === "gateway-state-owner-heartbeat.worker.js";
}

export function getTrackedPostgresBridgeCounters(): PostgresBridgeCounter[] {
  return collectPostgresBridgeCounters(
    trackedWorkers.postgresBridgeCount,
    trackedWorkers.workers.values(),
    trackedWorkers.postgresPoolSelfRootCount,
  );
}

export function recordPostgresPoolSelfRoot(): boolean {
  return Atomics.compareExchange(trackedWorkers.postgresPoolSelfRootCount, 0, 0, 1) === 0;
}

export function observeTrackedPostgresBridgeCounters(observer: () => void): () => void {
  trackedWorkers.postgresBridgeObservers.add(observer);
  return () => trackedWorkers.postgresBridgeObservers.delete(observer);
}

function publishPostgresBridgeCounters(): void {
  for (const observer of trackedWorkers.postgresBridgeObservers) {
    observer();
  }
}

function receivePostgresBridgeCounters(source: WorkerSource, value: unknown): void {
  const next = readPostgresBridgeCounters(value);
  const previous = source.postgresBridgeCounters;
  if (
    next.length === (previous?.length ?? 0) &&
    next.every((counter, index) => counter.threadId === previous?.[index]?.threadId)
  ) {
    return;
  }
  source.postgresBridgeCounters = next;
  publishPostgresBridgeCounters();
}

export function setTrackedWorkerHostedEndpoints(worker: WorkerCpuHandle, count: () => number) {
  const source = trackedWorkers.workers.get(worker);
  if (source) {
    source.hostedEndpoints = count;
  }
}

export function getWorkerPoolId(pool: object): number {
  let poolId = trackedWorkers.poolIds.get(pool);
  if (poolId === undefined) {
    poolId = ++trackedWorkers.nextPoolId;
    trackedWorkers.poolIds.set(pool, poolId);
  }
  return poolId;
}

export function forEachTrackedWorker(visit: (script: string, poolId?: number) => void): void {
  pruneExitedWorkers();
  trackedWorkers.workers.forEach((source) => visit(source.script, source.poolId));
}

export function findTrackedWorker(threadId: number) {
  pruneExitedWorkers();
  for (const [worker, source] of trackedWorkers.workers) {
    if (worker.threadId === threadId) {
      return { worker, script: source.script, retiring: source.retirementReason !== undefined };
    }
  }
  return undefined;
}

export function attributeWorkerToPool(
  worker: WorkerCpuHandle,
  pool: object,
  workerClass?: WorkerPoolClass,
  policy?: WorkerPoolPolicy,
): void {
  const source = trackedWorkers.workers.get(worker);
  if (!source) {
    return;
  }
  source.poolId = getWorkerPoolId(pool);
  source.policy = policy;
  attributeWorkerMetrics(source, workerClass, 0);
}

function attributeWorkerMetrics(
  source: WorkerSource,
  workerClass: WorkerPoolClass | undefined,
  tasksCompleted?: number,
): void {
  const boundedClass =
    workerClass === "reader" ||
    workerClass === "file-reader" ||
    workerClass === "compute" ||
    workerClass === "writer" ||
    workerClass === "singleton"
      ? workerClass
      : "other";
  const key = `${boundedClass}:${source.script}`;
  let metrics = trackedWorkers.taskMetrics.get(key);
  if (!metrics) {
    metrics = {
      workerClass: boundedClass,
      script: source.script,
      tasksCompleted,
      heapUsedHighWaterBytes: 0,
      gc: [],
    };
    trackedWorkers.taskMetrics.set(key, metrics);
  }
  source.taskMetrics = metrics;
}

export function getTrackedWorkerPoolSnapshot() {
  pruneExitedWorkers();
  return {
    ...buildWorkerCensus(trackedWorkers.workers.values()),
    ...summarizePostgresBridgeCounters(getTrackedPostgresBridgeCounters()),
  };
}

function forgetWorker(worker: WorkerCpuHandle): void {
  const source = trackedWorkers.workers.get(worker);
  if (!source) {
    return;
  }
  const counts = countWorkerStart(source);
  const reason = source.retirementReason ?? "exit";
  counts.retired.set(reason, (counts.retired.get(reason) ?? 0) + 1);
  if (source.script === "bridge.worker.js") {
    Atomics.sub(trackedWorkers.postgresBridgeCount, 0, 1);
  }
  source.memoryFlush?.resolve();
  drainWorkerMemoryPort(source);
  sqliteReaderMetrics.retire(source);
  source.memoryPort?.close();
  trackedWorkers.workers.delete(worker);
  trackedWorkers.revision++;
  trackedWorkers.cpuSources = undefined;
  if (source.postgresBridgeCounters) {
    publishPostgresBridgeCounters();
  }
}

function countWorkerStart(source: WorkerSource) {
  let counts = trackedWorkers.lifecycle.get(source.script);
  if (!counts) {
    counts = { started: 0, retired: new Map<WorkerRetirementReason, number>() };
    trackedWorkers.lifecycle.set(source.script, counts);
  }
  if (!source.started) {
    source.started = true;
    counts.started++;
  }
  return counts;
}

export function markWorkerRetirement(
  worker: WorkerCpuHandle,
  reason: WorkerRetirementReason,
): void {
  const source = trackedWorkers.workers.get(worker);
  if (source) {
    source.retirementReason ??= reason;
  }
}

export function flushWorkerDiagnostics(worker: WorkerCpuHandle, reason: WorkerRetirementReason) {
  const source = trackedWorkers.workers.get(worker);
  if (source?.memoryFlush) {
    return source.memoryFlush.operation;
  }
  const port = source?.memoryPort;
  if (
    !source?.taskMetrics ||
    !port ||
    !trackedWorkers.gcObserver ||
    ["failure", "cancelled", "crash", "gc-thrash", "gc-storm", "exit"].includes(reason)
  ) {
    return undefined;
  }
  const deadline = performance.now() + 100;
  const completion = createRetainedOperation<void>(() => {
    drainWorkerMemoryPort(source);
    if (performance.now() >= deadline) {
      completion.resolve();
    }
  });
  source.memoryFlush = completion;
  const timeout = setTimeout(() => completion.resolve(), 100);
  void completion.operation.result.then(() => clearTimeout(timeout));
  try {
    port.postMessage({ flush: true });
    recordWorkerMessage("memory", "to_worker", 1);
  } catch {
    completion.resolve();
  }
  return completion.operation;
}

function trackWorker(worker: WorkerCpuHandle): void {
  if (trackedWorkers.workers.has(worker)) {
    return;
  }
  if (isMainThread && worker instanceof Worker) {
    recordWorkerMessage("lifecycle", "to_worker");
  }
  if (isMainThread && worker instanceof Worker && canObserveWorkerMessages(worker)) {
    const nativePrototype = Object.getPrototypeOf(worker) === Worker.prototype;
    const postMessage =
      // oxlint-disable-next-line typescript/unbound-method -- call preserves custom own/subclass methods and the receiver.
      !nativePrototype || Object.hasOwn(worker, "postMessage") ? worker.postMessage : undefined;
    worker.postMessage = function (value, transferList) {
      const bytes = source.internalMessages ? workerMessagePayloadBytes(value) : undefined;
      // oxlint-disable-next-line typescript/unbound-method -- Preserve later prototype instrumentation and the receiver.
      (postMessage ?? Worker.prototype.postMessage).call(this, value, transferList);
      if (source.lifecycleMessages) {
        recordWorkerMessage("lifecycle", "to_worker", bytes);
      } else if (source.internalMessages) {
        observeWorkerMessage(value, "to_worker", "other", bytes ?? null, source.requestClass?.());
      } else {
        recordWorkerMessage("other", "to_worker");
      }
    };
    // oxlint-disable-next-line typescript/unbound-method -- call preserves custom own/subclass methods and the receiver.
    const emit = !nativePrototype || Object.hasOwn(worker, "emit") ? worker.emit : undefined;
    worker.emit = function (this: Worker, event: string | symbol, ...args: unknown[]) {
      if (event === "error" && source.script === "code-mode-node.worker.js") {
        const error = args[0];
        source.retirementReason ??=
          isRecord(error) && error.code === "ERR_CODE_MODE_GC_THRASH" ? "gc-thrash" : "crash";
      }
      if (event === "message") {
        if (source.lifecycleMessages) {
          recordWorkerMessage("lifecycle", "from_worker", workerMessagePayloadBytes(args[0]));
        } else if (source.internalMessages) {
          observeWorkerMessage(args[0], "from_worker", "other", undefined, source.requestClass?.());
        } else {
          recordWorkerMessage("other", "from_worker");
        }
      }
      // oxlint-disable-next-line typescript/unbound-method -- Preserve later prototype instrumentation and the receiver.
      return (emit ?? Worker.prototype.emit).call(this, event, ...args);
    };
  }
  let pending = false;
  const finishCpuUsage = (usage: NodeJS.CpuUsage | undefined) => {
    pending = false;
    return usage;
  };
  const failCpuUsage = () => finishCpuUsage(undefined);
  const source: WorkerSource = {
    script: "other",
    cpuUsage() {
      if (pending) {
        return Promise.resolve(undefined);
      }
      pending = true;
      try {
        return worker.cpuUsage().then(finishCpuUsage, failCpuUsage);
      } catch {
        return Promise.resolve(failCpuUsage());
      }
    },
  };
  trackedWorkers.workers.set(worker, source);
  queueMicrotask(() => countWorkerStart(source));
  trackedWorkers.revision++;
  trackedWorkers.cpuSources = undefined;
  worker.once("exit", () => forgetWorker(worker));
}

function pruneExitedWorkers(): void {
  for (const worker of trackedWorkers.workers.keys()) {
    if (worker.threadId === -1) {
      forgetWorker(worker);
    }
  }
}

export function getTrackedWorkerCpuSources(): {
  readonly revision: number;
  readonly currentRevision: () => number;
  readonly workers: readonly { cpuUsage: () => Promise<NodeJS.CpuUsage | undefined> }[];
} {
  const revision = getTrackedWorkerCpuRevision();
  return (trackedWorkers.cpuSources ??= {
    revision,
    currentRevision: getTrackedWorkerCpuRevision,
    workers: [...trackedWorkers.workers.values()],
  });
}

function getTrackedWorkerCpuRevision(): number {
  pruneExitedWorkers();
  return trackedWorkers.revision;
}

function recordWorkerHeap({ taskMetrics }: WorkerSource, heapUsed: number): void {
  if (taskMetrics) {
    taskMetrics.heapUsedHighWaterBytes = Math.max(taskMetrics.heapUsedHighWaterBytes, heapUsed);
  }
}

async function refreshWorkerHeap(worker: WorkerCpuHandle, source: WorkerSource): Promise<void> {
  source.heapPending = true;
  const previous = source.heap;
  try {
    const heap = await worker.getHeapStatistics();
    if (source.heap === previous) {
      recordWorkerHeap(source, heap.used_heap_size);
      source.heap = {
        value: {
          heapUsed: heap.used_heap_size,
          heapTotal: heap.total_heap_size,
          external: heap.external_memory,
          heapSizeLimitBytes: process.versions.bun ? undefined : heap.heap_size_limit,
        },
        sampledAt: performance.now(),
      };
      source.memoryUnavailable = false;
    }
  } catch {
    source.memoryUnavailable = true;
  } finally {
    source.heapPending = false;
  }
}

export function setTrackedWorkerGcObserver(
  observer: ((samples: GcSample[], thread: string, workerSlot?: number) => void) | undefined,
): void {
  const wasEnabled = Boolean(trackedWorkers.gcObserver);
  trackedWorkers.gcObserver = observer;
  const enabled = Boolean(observer);
  if (wasEnabled !== enabled) {
    for (const source of trackedWorkers.workers.values()) {
      if (source.memoryPort) {
        source.memoryPort.postMessage({ gc: enabled }, []);
        recordWorkerMessage("memory", "to_worker", 1);
      }
    }
  }
}

export function isWorkerGcObservationEnabled(): boolean {
  return Boolean(trackedWorkers.gcObserver);
}

function recordWorkerGc(source: WorkerSource, samples: GcSample[]): void {
  const metrics = source.taskMetrics;
  if (metrics) {
    for (const sample of samples) {
      if (
        !sample ||
        !["scavenge", "mark_sweep_compact", "incremental", "weak_processing"].includes(
          sample.kind,
        ) ||
        !Number.isFinite(sample.durationMs) ||
        sample.durationMs < 0
      ) {
        continue;
      }
      let totals = metrics.gc.find((entry) => entry.kind === sample.kind);
      if (!totals) {
        totals = { kind: sample.kind, count: 0, durationMs: 0, reclaimedBytes: 0 };
        metrics.gc.push(totals);
      }
      totals.count++;
      totals.durationMs += sample.durationMs;
      if (Number.isFinite(sample.reclaimedBytes) && sample.reclaimedBytes! >= 0) {
        totals.reclaimedBytes += sample.reclaimedBytes!;
      }
      metrics.heapUsedHighWaterBytes = Math.max(
        metrics.heapUsedHighWaterBytes,
        Number.isFinite(sample.heapUsedBeforeBytes) ? sample.heapUsedBeforeBytes! : 0,
      );
    }
  }
  trackedWorkers.gcObserver?.(samples, source.script, source.workerSlot);
}

function drainWorkerMemoryPort({ memoryPort: port, memoryReceive: receive }: WorkerSource): void {
  if (!port || !receive) {
    return;
  }
  for (let next = receiveMessageOnPort(port); next; next = receiveMessageOnPort(port)) {
    receive(next.message);
  }
}

export function receiveWorkerMemoryPort(worker: WorkerCpuHandle, message: unknown): boolean {
  if (
    isRecord(message) &&
    (message.status === "ok" || message.status === "failed") &&
    message.diagnostics === true
  ) {
    const source = trackedWorkers.workers.get(worker);
    if (source?.taskMetrics?.tasksCompleted !== undefined) {
      source.taskMetrics.tasksCompleted++;
    }
    return false;
  }
  if (!isRecord(message) || message.status !== "memory" || !(message.port instanceof MessagePort)) {
    return false;
  }
  const port = message.port;
  const source = trackedWorkers.workers.get(worker);
  if (!source || source.memoryPort || worker.threadId === -1) {
    port.close();
    return true;
  }
  receivePostgresBridgeCounters(source, message.postgresBridgeCounters);
  source.memoryPort = port;
  source.memoryPending = true;
  const close = () => {
    source.memoryPort = undefined;
    source.memoryReceive = undefined;
    source.memoryPending = false;
    source.memoryUnavailable = true;
    source.memoryFlush?.resolve();
    port.close();
  };
  source.memoryReceive = (record) => {
    if ("sqliteReaderCounter" in record) {
      sqliteReaderMetrics.receive(source, record.sqliteReaderCounter);
      recordWorkerMessage("memory", "from_worker", 16);
      return;
    }
    if ("postgresBridgeCounters" in record) {
      receivePostgresBridgeCounters(source, record.postgresBridgeCounters);
      recordWorkerMessage("memory", "from_worker");
      return;
    }
    if ("flushed" in record) {
      recordWorkerMessage("memory", "from_worker", 8);
      recordWorkerHeap(source, record.heapUsed);
      source.memoryFlush?.resolve();
      return;
    }
    if ("retireWorkerId" in record) {
      recordWorkerMessage("memory", "from_worker");
      gcStorm.publish(record.retireWorkerId);
      return;
    }
    if ("gcStorm" in record) {
      recordWorkerMessage("memory", "from_worker");
      const workerThreadId = worker.threadId;
      const workerSlot = source.workerSlot;
      void import("../logging/diagnostic-worker-gc-profile.js").then(
        async ({ reportWorkerGcStorm }) => {
          const storm = await reportWorkerGcStorm(record.gcStorm, workerThreadId, workerSlot);
          if (storm && source.memoryPort === port) {
            port.postMessage({ captureGcProfile: storm });
          }
        },
      );
      return;
    }
    recordWorkerMessage(
      "memory",
      "from_worker",
      ("heapUsed" in record ? 32 + (record.heapSizeLimitBytes === undefined ? 0 : 8) : 0) +
        ("heapUsed" in record && record.oldGenerationAfterGcBytes !== undefined ? 8 : 0) +
        ("heapUsed" in record ? (record.heapSpaces?.length ?? 0) * 8 : 0) +
        ("heapUsed" in record
          ? (record.retainedData?.reduce(
              (bytes, entry) =>
                bytes +
                16 +
                (entry.stringBytes === undefined ? 0 : 8) +
                (entry.objects === undefined ? 0 : 8) +
                (entry.generations === undefined ? 0 : 8) +
                (entry.providers === undefined ? 0 : 8) +
                (entry.accounts === undefined ? 0 : 8) +
                (entry.truncated === undefined ? 0 : 1),
              0,
            ) ?? 0)
          : 0) +
        (record.gc?.length ?? 0) * 8,
    );
    if (record.gc) {
      recordWorkerGc(source, record.gc);
    }
    if (!("heapUsed" in record)) {
      return;
    }
    recordWorkerHeap(source, record.heapUsed);
    delete record.gc;
    if (record.heapSpaces) {
      freezeOwnedDiagnosticSnapshot(record.heapSpaces);
    }
    if (record.retainedData) {
      freezeOwnedDiagnosticSnapshot(record.retainedData);
    }
    source.heap = { value: record, sampledAt: performance.now() };
    source.memoryPending = false;
    source.memoryUnavailable = false;
  };
  port.on("message", source.memoryReceive);
  port.once("close", close);
  port.once("messageerror", close);
  port.unref();
  if (trackedWorkers.gcObserver) {
    port.postMessage({ gc: true });
    recordWorkerMessage("memory", "to_worker", 1);
  }
  return true;
}

export function getTrackedWorkerLifecycleSnapshot() {
  pruneExitedWorkers();
  return {
    workerCount: trackedWorkers.workers.size,
    sqliteReaderMetrics: sqliteReaderMetrics.snapshotSqliteReaderMetrics(),
    ...summarizePostgresBridgeCounters(getTrackedPostgresBridgeCounters()),
    workerLifecycle: [...trackedWorkers.lifecycle].map(([script, counts]) => ({
      script,
      started: counts.started,
      retired: [...counts.retired].map(([reason, count]) => ({ reason, count })),
    })),
    workerTaskMetrics: [...trackedWorkers.taskMetrics.values()].map((entry) => ({
      workerClass: entry.workerClass,
      script: entry.script,
      tasksCompleted: entry.tasksCompleted,
      heapUsedHighWaterBytes: entry.heapUsedHighWaterBytes,
      gc: entry.gc.map((totals) => Object.assign({}, totals)),
    })),
  };
}

export function sampleTrackedWorkerMemory(options?: { refresh?: boolean }) {
  const workerHeaps: NonNullable<DiagnosticMemoryUsage["workerHeaps"]> = [];
  const workerMemoryMissing: NonNullable<DiagnosticMemoryUsage["workerMemoryMissing"]> = [];
  const memory = {
    ...getTrackedWorkerLifecycleSnapshot(),
    workerHeapSampledCount: 0,
    workerHeapTotalBytes: 0,
    workerHeapUsedBytes: 0,
    workerExternalBytes: 0,
    workerArrayBuffersBytes: 0,
    workerArrayBuffersSampledCount: 0,
    workerMemoryScope: "direct" as const,
    workerMemoryMissing,
    workerHeaps,
  };
  for (const [worker, source] of trackedWorkers.workers) {
    const sampleAgeMs = source.heap ? performance.now() - source.heap.sampledAt : undefined;
    if (source.heap && sampleAgeMs !== undefined && sampleAgeMs < 60_000) {
      memory.workerHeapSampledCount++;
      memory.workerHeapTotalBytes += source.heap.value.heapTotal;
      memory.workerHeapUsedBytes += source.heap.value.heapUsed;
      memory.workerExternalBytes += source.heap.value.external;
      if (source.heap.value.arrayBuffers !== undefined) {
        memory.workerArrayBuffersSampledCount++;
        memory.workerArrayBuffersBytes += source.heap.value.arrayBuffers;
      }
      memory.workerHeaps.push({
        script: source.script,
        threadId: worker.threadId,
        workerSlot: source.workerSlot,
        ...source.heap.value,
        sampleAgeMs: Math.round(sampleAgeMs),
      });
    } else {
      memory.workerMemoryMissing.push({
        script: source.script,
        threadId: worker.threadId,
        reason: source.heap ? "stale" : source.memoryUnavailable ? "unavailable" : "pending",
      });
    }
    if (options?.refresh === false) {
      continue;
    }
    if (source.memoryPort) {
      if (!source.memoryPending) {
        source.memoryPending = true;
        try {
          source.memoryPort.postMessage(undefined, []);
          recordWorkerMessage("memory", "to_worker", 0);
        } catch {
          source.memoryPort.close();
          source.memoryPort = undefined;
          source.memoryReceive = undefined;
          source.memoryPending = false;
          source.memoryUnavailable = true;
        }
      }
    }
    if (
      !source.heapPending &&
      (!source.memoryPort ||
        source.heap?.value.arrayBuffers === undefined ||
        (sampleAgeMs !== undefined && sampleAgeMs >= 60_000))
    ) {
      void refreshWorkerHeap(worker, source);
    }
  }
  const heapUnavailable = memory.workerCount > 0 && memory.workerHeapSampledCount === 0;
  const buffersUnavailable = memory.workerCount > 0 && memory.workerArrayBuffersSampledCount === 0;
  const workerMemoryCoverage: NonNullable<DiagnosticMemoryUsage["workerMemoryCoverage"]> =
    heapUnavailable
      ? "unavailable"
      : memory.workerArrayBuffersSampledCount < memory.workerCount
        ? "partial"
        : "complete";
  return {
    ...memory,
    workerMemoryCoverage,
    workerHeapTotalBytes: heapUnavailable ? undefined : memory.workerHeapTotalBytes,
    workerHeapUsedBytes: heapUnavailable ? undefined : memory.workerHeapUsedBytes,
    workerExternalBytes: heapUnavailable ? undefined : memory.workerExternalBytes,
    workerArrayBuffersBytes: buffersUnavailable ? undefined : memory.workerArrayBuffersBytes,
  };
}

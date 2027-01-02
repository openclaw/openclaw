import type { HeapSpaceInfo } from "node:v8";
import type { getSessionRowSelectionMetrics } from "./gateway-work-metrics.js";
import type { GcSample } from "./gc-observer.js";
import type { WorkerMessageMetric } from "./worker-message-metrics.js";
import type { WorkerPoolClass } from "./worker-pool-sizing.js";
import type { WorkerRequestKind } from "./worker-request-kind.js";

export type WorkerGcProfiles = { heap: string; cpu: string };

export type WorkerGcStorm = {
  workerId?: string;
  runId?: string;
  sessionKeyHash?: string;
  cellCount: number;
  activeCellCount: number;
  bridgeMethods: string[];
  majorCollections: number;
  intervalMs: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  heapSizeLimitBytes: number;
  captureStatus?: "requested" | "complete" | "unavailable";
  captureReason?: string;
  profiles?: WorkerGcProfiles;
};

export type WorkerMemorySample = Pick<
  NodeJS.MemoryUsage,
  "heapUsed" | "heapTotal" | "external" | "arrayBuffers"
> & {
  heapSizeLimitBytes?: number;
  oldGenerationAfterGcBytes?: number;
  heapSpaces?: NonNullable<DiagnosticMemoryUsage["workerHeaps"]>[number]["heapSpaces"];
  retainedData?: NonNullable<DiagnosticMemoryUsage["workerHeaps"]>[number]["retainedData"];
  gc?: GcSample[];
};

export type DiagnosticRuntimeMeasurementFields =
  | {
      type: "gateway.http.cancelled";
      source: "client" | "shutdown";
    }
  | {
      type: "gateway.event_loop.sample";
      intervalMs: number;
      delayMaxMs: number;
    }
  | {
      type: "gateway.main_thread.stall";
      stalls: { task: string; durationMs: number }[];
      dropped: number;
    }
  | {
      type: "diagnostic.gc";
      heapUsedAfterMajorGcBytes?: number;
      heapUsedAfterMajorGcTimestampSeconds?: number;
      durationMs: number;
      kind?: GcSample["kind"];
      reason?: GcSample["reason"];
      thread?: string;
      workerSlot?: number;
    };

type PostgresStatementTiming = {
  operation: string;
  store: string;
  backendPid?: number;
  namespace?: string;
  collection?: string;
  startedAt: number;
  durationMs: number;
  outcome: "ok" | "error";
};

export type PostgresWorkerTiming = {
  lockWaitMs?: number;
  statementMs?: number;
  commitMs?: number;
};

export type PostgresStatementBatch = {
  failed?: true;
  bridgeMs?: number;
  roundTrips?: number;
  statementMs?: number;
  statements: PostgresStatementTiming[];
  dropped: number;
};

export type DiagnosticWorkerRequestFields = {
  type: "worker.request";
  kind: WorkerRequestKind;
  requestClass: string;
  phase: "queued" | "started" | "completed";
  queueDepth: number;
  queueWaitMs?: number;
  durationMs?: number;
  timing?: Partial<
    Record<
      | "enqueued"
      | "dispatched"
      | "posted"
      | "postFinished"
      | "received"
      | "backendLoadStarted"
      | "backendLoadFinished"
      | "openGrantStarted"
      | "openGrantFinished"
      | "factoryStarted"
      | "factoryFinished"
      | "inputReady"
      | "executeStarted"
      | "executeFinished"
      | "serialized"
      | "replied"
      | "replyReceived"
      | "walCheckpointOverlapMs"
      | "walCheckpointMs"
      | "admissionWaitMs"
      | "lockWaitMs"
      | "commitMs"
      | "nativeCommitMs",
      number
    >
  >;
  lockHolderOperation?: string;
};

export type DiagnosticAsyncQueueDroppedFields = {
  type: "diagnostic.async_queue.dropped";
  droppedEvents: number;
  droppedTrustedEvents?: number;
  droppedUntrustedEvents?: number;
  droppedPriorityEvents?: number;
  queueLength: number;
  maxQueueLength: number;
  drainBatchSize: number;
};

export const DIAGNOSTIC_WORKER_RETAINED_STRUCTURES = [
  "catalog-config",
  "catalog-source",
  "catalog-entries",
  "catalog-index",
  "catalog-pricing",
  "catalog-request",
  "catalog-metadata",
  "catalog-static",
  "catalog-remote",
  "catalog-auth",
] as const;

export type DiagnosticWorkerRetainedData = {
  structure: (typeof DIAGNOSTIC_WORKER_RETAINED_STRUCTURES)[number];
  entries: number;
  approximateBytes: number;
  stringBytes?: number;
  objects?: number;
  generations?: number;
  providers?: number;
  accounts?: number;
  truncated?: boolean;
};

export type DiagnosticWorkerCensus = {
  kind: string;
  poolId?: number;
  workerClass: WorkerPoolClass | "other";
  count: number;
  floor: number | null;
  cap: number | null;
  pointReadCap?: number;
  idlePolicy: "timeout" | "retain-one" | "until-close" | "unknown";
  idleTimeoutMs?: number;
  burstIdleTimeoutMs?: number;
  heapUsedBytes: number | null;
  heapSampledCount: number;
  hostedEndpoints?: number;
};

export type DiagnosticMemoryUsage = {
  rssBytes: number;
  anonymousRssBytes?: number;
  anonymousSwapBytes?: number;
  heapTotalBytes: number;
  heapUsedBytes: number;
  heapSizeLimitBytes?: number;
  oldGenerationAfterGcBytes?: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  heapSpaces?: HeapSpaceInfo[];
  workerCount?: number;
  postgresBridgeCount?: number;
  postgresPoolSelfRootCount?: number;
  workerHeapSampledCount?: number;
  workerHeapTotalBytes?: number;
  workerHeapUsedBytes?: number;
  workerExternalBytes?: number;
  workerArrayBuffersBytes?: number;
  workerArrayBuffersSampledCount?: number;
  workerMemoryScope?: "direct";
  workerMemoryCoverage?: "complete" | "partial" | "unavailable";
  workerMemoryMissing?: {
    script: string;
    threadId: number;
    reason: "pending" | "stale" | "unavailable";
  }[];
  workerHeaps?: {
    script: string;
    heapUsed: number;
    heapTotal: number;
    heapSpaces?: Pick<HeapSpaceInfo, "space_name" | "space_used_size">[];
    retainedData?: readonly DiagnosticWorkerRetainedData[];
    heapSizeLimitBytes?: number;
    oldGenerationAfterGcBytes?: number;
    threadId?: number;
    workerSlot?: number;
    external?: number;
    arrayBuffers?: number;
    sampleAgeMs?: number;
  }[];
  workerLifecycle?: {
    script: string;
    started: number;
    retired: { reason: string; count: number }[];
  }[];
  workerTaskMetrics?: {
    workerClass: WorkerPoolClass | "other";
    script: string;
    tasksCompleted?: number;
    heapUsedHighWaterBytes: number;
    gc: { kind: GcSample["kind"]; count: number; durationMs: number; reclaimedBytes: number }[];
  }[];
  workerMessages?: WorkerMessageMetric[];
  workerPoolAdmission?: { kind: WorkerRequestKind; tasks: number; inputBytes: number }[];
  sessionActorReplica?: { entries: number; estimatedBytes: number };
  sqliteCachedStatements?: number;
  sqliteReaderMetrics?: { operation: string; count: number; readBytes: number }[];
  sessionRowSelections?: ReturnType<typeof getSessionRowSelectionMetrics>;
};

export const DIAGNOSTIC_MEMORY_PRESSURE_METRICS = [
  "thresholdBytes",
  "limitBytes",
  "usedBytes",
  "workerThreadId",
  "rssGrowthBytes",
  "windowMs",
] as const;

export type DiagnosticMemoryPressureMetrics = Partial<
  Record<(typeof DIAGNOSTIC_MEMORY_PRESSURE_METRICS)[number], number>
>;

export type DiagnosticMemoryPressureFields = DiagnosticMemoryPressureMetrics & {
  type: "diagnostic.memory.pressure";
  level: "warning" | "critical";
  reason:
    | "rss_threshold"
    | "heap_threshold"
    | "worker_heap_threshold"
    | "process_memory_threshold"
    | "rss_growth";
  memory: DiagnosticMemoryUsage;
};

export function isMemoryPressureReason(
  reason: string,
): reason is DiagnosticMemoryPressureFields["reason"] {
  return (
    reason === "rss_threshold" ||
    reason === "heap_threshold" ||
    reason === "worker_heap_threshold" ||
    reason === "process_memory_threshold" ||
    reason === "rss_growth"
  );
}

export type DiagnosticChildProcessSpawnFields = {
  type: "diagnostic.child_process.spawn";
  family: string;
  operation?: string;
  transport?:
    | "broker"
    | `native.${"no-broker" | "ipc" | "independent" | "descriptor" | "inherit" | "stdio"}`;
  thread?: "main" | "worker";
  count: number;
  intervalMs: number;
};

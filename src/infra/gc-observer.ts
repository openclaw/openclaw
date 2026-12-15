import {
  constants,
  performance,
  PerformanceObserver,
  type PerformanceEntry,
} from "node:perf_hooks";
import { GCProfiler } from "node:v8";
import { isMainThread } from "node:worker_threads";

export type GcSample = {
  kind: "scavenge" | "mark_sweep_compact" | "incremental" | "weak_processing";
  reason:
    | "none"
    | "forced"
    | "synchronous_phantom_processing"
    | "all_available_garbage"
    | "all_external_memory"
    | "schedule_idle"
    | "construct_retained"
    | "other";
  durationMs: number;
  reclaimedBytes?: number;
  heapUsedBeforeBytes?: number;
  heapUsedAfterMajorGcBytes?: number;
  heapUsedAfterMajorGcTimestampSeconds?: number;
};

const kinds: Readonly<Record<string, GcSample["kind"]>> = {
  Scavenge: "scavenge",
  MinorMarkSweep: "scavenge",
  MarkSweepCompact: "mark_sweep_compact",
  IncrementalMarking: "incremental",
  ProcessWeakCallbacks: "weak_processing",
};

const subscribers = new Map<(samples: GcSample[]) => void, boolean>();
type MainReasons = {
  observer: PerformanceObserver;
  entries: { startTime: number; externalMemory: boolean }[];
};

let profiler: GCProfiler | undefined;
let timer: NodeJS.Timeout | undefined;
let oldGenerationAfterGcBytes: number | undefined;
let mainReasons: MainReasons | undefined;
let profileStartedAt = 0;

export function getOldGenerationAfterGcBytes(): number | undefined {
  return oldGenerationAfterGcBytes;
}

function recordMajorEntries(reasons: MainReasons, entries: readonly PerformanceEntry[]): void {
  for (const entry of entries) {
    const detail = "detail" in entry ? entry.detail : undefined;
    if (
      detail &&
      typeof detail === "object" &&
      "kind" in detail &&
      detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR &&
      "flags" in detail &&
      typeof detail.flags === "number"
    ) {
      reasons.entries.push({
        startTime: entry.startTime,
        externalMemory:
          (detail.flags & constants.NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY) !== 0,
      });
    }
  }
}

function withMainReasons(
  reasons: MainReasons,
  samples: GcSample[],
  start: number,
  end: number,
): GcSample[] {
  recordMajorEntries(reasons, reasons.observer.takeRecords());
  const windowEntries = reasons.entries.filter(
    (entry) => entry.startTime >= start && entry.startTime < end,
  );
  reasons.entries = reasons.entries.filter((entry) => entry.startTime >= end);
  if (
    !windowEntries.some((entry) => entry.externalMemory) ||
    windowEntries.length !== samples.filter((sample) => sample.kind === "mark_sweep_compact").length
  ) {
    return samples;
  }
  let index = 0;
  return samples.map((sample) =>
    sample.kind === "mark_sweep_compact" && windowEntries[index++]?.externalMemory
      ? { ...sample, reason: "all_external_memory" }
      : sample,
  );
}

function drain(restart: boolean): void {
  const reasons = mainReasons;
  const start = profileStartedAt;
  const end = reasons ? performance.now() : 0;
  const result = profiler?.stop();
  if (restart) {
    profileStartedAt = reasons ? performance.now() : 0;
    profiler?.start();
  }
  const samples: GcSample[] = [];
  for (const entry of result?.statistics ?? []) {
    const kind = kinds[entry.gcType];
    if (!kind) {
      continue;
    }
    const before = entry.beforeGC.heapStatistics.usedHeapSize;
    const sample: GcSample = {
      kind,
      reason: "other",
      durationMs: entry.cost / 1000,
      heapUsedBeforeBytes: before,
      reclaimedBytes: Math.max(0, before - entry.afterGC.heapStatistics.usedHeapSize),
    };
    if (kind === "mark_sweep_compact") {
      sample.heapUsedAfterMajorGcBytes = entry.afterGC.heapStatistics.usedHeapSize;
      sample.heapUsedAfterMajorGcTimestampSeconds = Date.now() / 1000;
      oldGenerationAfterGcBytes = 0;
      for (const space of entry.afterGC.heapSpaceStatistics) {
        if (space.spaceName === "old_space" || space.spaceName === "large_object_space") {
          oldGenerationAfterGcBytes += space.spaceUsedSize;
        }
      }
    }
    samples.push(sample);
  }
  if (!samples.length) {
    return;
  }
  if (reasons) {
    const diagnosticSubscribers = [...subscribers].filter(([, observeReasons]) => observeReasons);
    setImmediate(() => {
      const attributed = withMainReasons(reasons, samples, start, end);
      for (const [publish] of diagnosticSubscribers) {
        publish(attributed);
      }
    }).unref();
  }
  for (const [publish, observeReasons] of subscribers) {
    if (!observeReasons) {
      publish(samples);
    }
  }
}

export function flushGcSamples(): void {
  if (profiler) {
    drain(true);
  }
}

export function observeGcSamples(
  publish: (samples: GcSample[]) => void,
  options?: { includeExternalMemoryReason?: boolean },
): (() => void) | undefined {
  if (process.versions.bun) {
    return undefined;
  }
  if (profiler) {
    drain(true);
  }
  const observeReasons = isMainThread && options?.includeExternalMemoryReason === true;
  if (observeReasons && !mainReasons) {
    const observer = new PerformanceObserver((list) =>
      recordMajorEntries(reasons, list.getEntries()),
    );
    const reasons: MainReasons = { observer, entries: [] };
    mainReasons = reasons;
    observer.observe({ entryTypes: ["gc"] });
    profileStartedAt = performance.now();
  }
  if (!profiler) {
    profiler = new GCProfiler();
    profiler.start();
    timer = setInterval(() => drain(true), 1000).unref();
  }
  subscribers.set(publish, observeReasons);
  return () => {
    if (!subscribers.has(publish)) {
      return;
    }
    const last = subscribers.size === 1;
    drain(!last);
    subscribers.delete(publish);
    if (mainReasons && !Array.from(subscribers.values()).includes(true)) {
      const { observer } = mainReasons;
      mainReasons = undefined;
      setImmediate(() => observer.disconnect()).unref();
    }
    if (last) {
      clearInterval(timer);
      timer = undefined;
      profiler = undefined;
      oldGenerationAfterGcBytes = undefined;
    }
  };
}

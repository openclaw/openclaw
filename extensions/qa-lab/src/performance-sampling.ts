import type { QaPerformancePhase, QaPerformanceResource } from "./performance-contract.js";
import { readQaProcessTreeResourceSnapshot } from "./process-tree-cpu.js";

export function createQaPerformanceSampler(params: {
  name: string;
  role: QaPerformancePhase["role"];
  rootPid: () => number | null;
  intervalMs?: number;
}) {
  let started = performance.now();
  const resources: QaPerformanceResource[] = [];
  const intervalMs = params.intervalMs ?? 250;
  let stopped = false;
  const take = () => {
    const rootPid = params.rootPid();
    if (!rootPid || stopped) {
      return;
    }
    const start = performance.now();
    const snapshot = readQaProcessTreeResourceSnapshot(rootPid);
    resources.push({
      atMs: start - started,
      rootPid,
      ...snapshot,
      collectionMs: performance.now() - start,
      harnessRssBytes: process.memoryUsage().rss,
    });
  };
  take();
  const timer = setInterval(take, intervalMs);
  timer.unref();
  return {
    get startedAtEpochMs() {
      return performance.timeOrigin + started;
    },
    resetClock() {
      if (resources.length) {
        throw new Error("cannot reset a sampled process window");
      }
      started = performance.now();
    },
    take,
    stop(metrics: Record<string, number | null> = {}): QaPerformancePhase {
      if (stopped) {
        throw new Error("performance sampler already stopped");
      }
      take();
      stopped = true;
      clearInterval(timer);
      const availableRss = resources.flatMap((row) =>
        row.rssBytes === null ? [] : [row.rssBytes],
      );
      const availableCpu = resources.flatMap((row) => (row.cpuMs === null ? [] : [row.cpuMs]));
      const gaps = resources.slice(1).map((row, index) => row.atMs - resources[index]!.atMs);
      return {
        name: params.name,
        role: params.role,
        durationMs: performance.now() - started,
        metrics: {
          ...metrics,
          cpuPercentMax: qaPerformanceObservedCpuPercentMax(resources, "tree", intervalMs),
          rootCpuPercentMax: qaPerformanceObservedCpuPercentMax(resources, "root", intervalMs),
          rootRssPeakBytes: resources.some((row) => row.rootRssBytes !== null)
            ? Math.max(
                ...resources.flatMap((row) =>
                  row.rootRssBytes === null ? [] : [row.rootRssBytes],
                ),
              )
            : null,
        },
        resources,
        sampling: {
          requestedIntervalMs: intervalMs,
          observedMaxGapMs: gaps.length ? Math.max(...gaps) : null,
          collectionMs: resources.reduce((sum, row) => sum + row.collectionMs, 0),
          observedPeakRssBytes: availableRss.length ? Math.max(...availableRss) : null,
          observedMaxCpuMs: availableCpu.length ? Math.max(...availableCpu) : null,
        },
      };
    },
  };
}

export function qaPerformanceObservedCpuPercentMax(
  resources: readonly QaPerformanceResource[],
  scope: "tree" | "root" = "tree",
  minimumWindowMs = 250,
) {
  const values: number[] = [];
  for (let index = 1; index < resources.length; index++) {
    const after = resources[index];
    if (!after) {
      continue;
    }
    const before = resources
      .slice(0, index)
      .findLast((row) => row.rootPid === after.rootPid && after.atMs - row.atMs >= minimumWindowMs);
    if (!before) {
      continue;
    }
    const beforeCpu = scope === "root" ? before.rootCpuMs : before.cpuMs;
    const afterCpu = scope === "root" ? after.rootCpuMs : after.cpuMs;
    if (beforeCpu === null || afterCpu === null || afterCpu < beforeCpu) {
      continue;
    }
    values.push(((afterCpu - beforeCpu) / (after.atMs - before.atMs)) * 100);
  }
  return values.length ? Math.max(...values) : null;
}

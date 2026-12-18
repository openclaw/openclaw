export type QaPerformanceResource = {
  atMs: number;
  rootPid: number;
  rssBytes: number | null;
  cpuMs: number | null;
  rootRssBytes: number | null;
  rootCpuMs: number | null;
  collectionMs: number;
  harnessRssBytes: number;
};
export type QaPerformancePhase = {
  name: string;
  role: "gateway-tree" | "agent-cli-tree" | "command-tree";
  durationMs: number;
  metrics: Record<string, number | null>;
  resources: QaPerformanceResource[];
  sampling: {
    requestedIntervalMs: number;
    observedMaxGapMs: number | null;
    collectionMs: number;
    observedPeakRssBytes: number | null;
    observedMaxCpuMs: number | null;
  };
};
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

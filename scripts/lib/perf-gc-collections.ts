import type { PerformanceEntry } from "node:perf_hooks";

type GcCollection = { kind: number; ms: number };

export function recordGcCollections(
  entries: readonly PerformanceEntry[],
  collections: GcCollection[],
  start: number,
  end: number,
) {
  for (const entry of entries) {
    if (entry.startTime >= start && entry.startTime < end) {
      collections.push({
        kind: (entry as PerformanceEntry & { detail: { kind: number } }).detail.kind,
        ms: entry.duration,
      });
    }
  }
}

export function createGcSummarizer<T>(
  collections: readonly GcCollection[],
  summarize: (samples: number[]) => T,
) {
  return (kind?: number) =>
    summarize(
      collections
        .filter((entry) => kind === undefined || entry.kind === kind)
        .map((entry) => entry.ms),
    );
}

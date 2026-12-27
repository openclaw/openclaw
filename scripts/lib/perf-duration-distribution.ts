import type { Histogram } from "node:perf_hooks";

function summarizeSortedDurations(sorted: number[]) {
  const count = sorted.length;
  const totalMs = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count,
    totalMs,
    meanMs: count ? totalMs / count : 0,
    maxMs: sorted.at(-1) ?? 0,
    p95: { samples: count, ms: sorted[Math.ceil(count * 0.95) - 1] ?? null },
    p99: { samples: count, ms: sorted[Math.ceil(count * 0.99) - 1] ?? null },
  };
}

export function summarizeDurationDistribution(samples: number[]) {
  return summarizeSortedDurations(samples.toSorted((a, b) => a - b));
}

export function summarizeDurationDistributionWithP50(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const { count, totalMs, meanMs, maxMs, p95, p99 } = summarizeSortedDurations(sorted);
  return {
    count,
    totalMs,
    meanMs,
    maxMs,
    p50: { samples: count, ms: sorted[Math.ceil(count * 0.5) - 1] ?? null },
    p95,
    p99,
  };
}

export function summarizeDurationTails(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    samples: sorted.length,
    totalMs: sorted.reduce((sum, ms) => sum + ms, 0),
    maxMs: sorted.at(-1) ?? 0,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
    p99Ms: sorted[Math.ceil(sorted.length * 0.99) - 1] ?? null,
  };
}

export function summarizeEventLoopDelay(loop: Histogram) {
  return {
    samples: loop.count,
    maxMs: loop.max / 1e6,
    p95: { samples: loop.count, ms: loop.percentile(95) / 1e6 },
    p99: { samples: loop.count, ms: loop.percentile(99) / 1e6 },
  };
}

export function summarizeFlatEventLoopDelay(loop: Histogram) {
  return {
    samples: loop.count,
    p95Ms: loop.percentile(95) / 1e6,
    p99Ms: loop.percentile(99) / 1e6,
    maxMs: loop.max / 1e6,
  };
}

export function summarizeBenchmarkDistribution(numbers: number[]) {
  const sorted = numbers.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    min: sorted[0]!,
    max: sorted.at(-1)!,
  };
}

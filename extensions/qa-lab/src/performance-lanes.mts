export const QA_PERFORMANCE_LANES = [
  "mock-provider",
  "mock-deep-profile",
  "live-openai-candidate",
  "gateway-cold-turn-calibration",
] as const;

export const QA_PERFORMANCE_BENCHMARK_LANES = [
  "gateway-concurrency",
  "gateway-memory-caps",
  "vitest-pair",
  "node-cache-diagnostics",
  "node-cache-workload-qualification",
  "node-cache-qualified-measurement",
  "node-cache-disabled-control",
  "node-cache-qualification-admission",
  "node-compile-cache",
] as const;
export type QaPerformanceBenchmarkLane = (typeof QA_PERFORMANCE_BENCHMARK_LANES)[number];

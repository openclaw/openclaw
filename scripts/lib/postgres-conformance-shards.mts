import { isTestFileTarget } from "./changed-path-facts.mjs";

const DATABASE_ENGINE_TARGET = "src/infra/database-engine";
const additionalPostgresConformanceTargets = [
  "extensions/clickclack/src/discussions/service-open.agent-storage.test.ts",
  "extensions/workboard",
  "extensions/logbook/src/postgres-store.test.ts",
  "extensions/team-reports/src/postgres-store.test.ts",
  "src/infra/postgres-sync",
  DATABASE_ENGINE_TARGET,
  "src/state/openclaw-state-lease-heartbeat.test.ts",
  "src/cli/gateway-cli/pre-bootstrap.process.test.ts",
  "src/infra/exec-approvals-native.test.ts",
  "src/infra/client-credential-update.test.ts",
  "src/infra/update-managed-service-handoff-engine.test.ts",
  "src/channels/message/ingress-monitor.scheduling.test.ts",
  "src/gateway/github-publication-runtime.test.ts",
  "src/plugin-state/plugin-state-worker.test.ts",
] as const;

export function resolvePostgresConformanceTargets(testFiles: readonly string[]): string[] {
  const targets = additionalPostgresConformanceTargets.flatMap((target) =>
    target === DATABASE_ENGINE_TARGET
      ? testFiles.filter(
          (file) => file.startsWith(`${DATABASE_ENGINE_TARGET}/`) && file.endsWith(".test.ts"),
        )
      : [target],
  );
  return [
    ...targets,
    ...testFiles.filter(
      (file) =>
        file.endsWith(".postgres.test.ts") &&
        !targets.some((target) => file === target || file.startsWith(`${target}/`)),
    ),
  ];
}

export function isPostgresConformanceTestTarget(file: string): boolean {
  return (
    isTestFileTarget(file) &&
    (((file.startsWith("src/") || file.startsWith("extensions/")) &&
      file.endsWith(".postgres.test.ts")) ||
      additionalPostgresConformanceTargets.some((target) =>
        isTestFileTarget(target)
          ? file === target
          : file.startsWith(`${target}/`) &&
            (target !== DATABASE_ENGINE_TARGET || file.endsWith(".test.ts")),
      ))
  );
}

type PostgresConformanceTimings = {
  workers: number;
  preparationSeconds: { base: number; runtime: number };
  groupSeconds: Record<string, number>;
  runtimeTargets: string[];
  files: Record<string, { group: string; seconds: number }>;
};

export function createPostgresConformanceEstimator(
  timings: PostgresConformanceTimings,
  sizeOf: (file: string) => number,
) {
  const files = Object.entries(timings.files)
    .map(([file, timing]) => ({
      file,
      group: timing.group,
      seconds: timing.seconds,
      size: sizeOf(file),
    }))
    .toSorted((a, b) => b.size - a.size || a.file.localeCompare(b.file));
  return (targets: readonly string[]) => {
    if (targets.length === 0) {
      return 0;
    }
    const groups = new Map<string, { seconds: number }[]>();
    const known = new Set<string>();
    for (const { file, group, seconds } of files) {
      const owners = targets.filter((target) => file === target || file.startsWith(`${target}/`));
      if (owners.length === 0) {
        continue;
      }
      owners.forEach((target) => known.add(target));
      const workerCount = group === "cli-process" ? 1 : timings.workers;
      const workers =
        groups.get(group) ?? Array.from({ length: workerCount }, () => ({ seconds: 0 }));
      const lightest = workers.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
      lightest.seconds += seconds;
      groups.set(group, workers);
    }
    const preparation = targets.some((target) => timings.runtimeTargets.includes(target))
      ? timings.preparationSeconds.runtime
      : timings.preparationSeconds.base;
    return (
      preparation +
      [...groups].reduce(
        (total, [group, workers]) =>
          total +
          Math.max(...workers.map((worker) => worker.seconds)) +
          (timings.groupSeconds[group.split(":")[0] ?? group] ?? 0),
        0,
      ) +
      targets.filter((target) => !known.has(target)).length * 30
    );
  };
}

export function assignPostgresConformanceShards(
  targets: readonly string[],
  count: number,
  estimate: (targets: readonly string[]) => number,
): string[][] {
  const shards = Array.from({ length: count }, () => ({
    targets: new Array<string>(),
    weight: 0,
  }));
  const ordered = targets
    .map((target) => ({ target, weight: estimate([target]) }))
    .toSorted((a, b) => b.weight - a.weight || a.target.localeCompare(b.target));
  for (const { target } of ordered) {
    let best = shards[0];
    if (!best) {
      throw new Error("PostgreSQL conformance shards must not be empty");
    }
    let bestTail = Infinity;
    let bestTotal = Infinity;
    for (const shard of shards) {
      const next = estimate([...shard.targets, target]);
      const candidate = shards.map((other) => (other === shard ? next : other.weight));
      const tail = Math.max(...candidate);
      const total = candidate.reduce((sum, weight) => sum + weight, 0);
      if (tail < bestTail || (tail === bestTail && total < bestTotal)) {
        best = shard;
        bestTail = tail;
        bestTotal = total;
      }
    }
    best.targets.push(target);
    best.weight = estimate(best.targets);
  }
  return shards.map((shard) => shard.targets);
}

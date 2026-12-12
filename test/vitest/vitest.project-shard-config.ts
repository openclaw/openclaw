// Vitest project shard helper builds configs for full-suite shards.
import type { UserConfig } from "vite";
import { nonIsolatedRunnerPath, sharedVitestConfig } from "./vitest.shared.config.ts";
import { fullSuiteVitestShards } from "./vitest.test-shards.mjs";

export function createProjectShardVitestConfig(
  projects: readonly string[] | string,
  options: { maxWorkers?: number } = {},
) {
  const selectedProjects =
    typeof projects === "string"
      ? (fullSuiteVitestShards.find((shard) => shard.config === projects)?.projects ?? [])
      : projects;
  const maxWorkers = options.maxWorkers ?? sharedVitestConfig.test.maxWorkers;
  if (options.maxWorkers !== undefined) {
    process.env.OPENCLAW_VITEST_MAX_WORKERS = String(options.maxWorkers);
  } else if (!process.env.OPENCLAW_VITEST_MAX_WORKERS && typeof maxWorkers === "number") {
    process.env.OPENCLAW_VITEST_MAX_WORKERS = String(maxWorkers);
  }
  return {
    ...sharedVitestConfig,
    test: {
      ...sharedVitestConfig.test,
      runner: nonIsolatedRunnerPath,
      projects: [...selectedProjects],
      ...(options.maxWorkers === undefined
        ? {}
        : { fileParallelism: options.maxWorkers > 1, maxWorkers: options.maxWorkers }),
    },
  } satisfies UserConfig;
}

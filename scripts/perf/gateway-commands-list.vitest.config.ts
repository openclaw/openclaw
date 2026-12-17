import { defineConfig } from "vitest/config";
import { sharedVitestConfig } from "../../test/vitest/vitest.shared.config.ts";

export default defineConfig({
  ...sharedVitestConfig,
  test: {
    ...sharedVitestConfig.test,
    name: "commands-list-benchmark",
    environment: "node",
    pool: "forks",
    isolate: true,
    maxWorkers: 1,
    fileParallelism: false,
    setupFiles: [],
    globalSetup: [],
    include: ["scripts/perf/gateway-commands-list.bench.ts"],
    exclude: [],
    testTimeout: 1_800_000,
    hookTimeout: 180_000,
  },
});

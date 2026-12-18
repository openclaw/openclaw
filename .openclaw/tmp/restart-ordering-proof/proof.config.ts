import { defineConfig } from "vitest/config";
import { sharedVitestConfig } from "../../../test/vitest/vitest.shared.config.ts";
export default defineConfig({
  ...sharedVitestConfig,
  test: {
    ...sharedVitestConfig.test,
    include: [".openclaw/tmp/restart-ordering-proof/durable-flow.test.ts"],
    exclude: ["**/node_modules/**"],
    setupFiles: [],
    runner: undefined,
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 1200000,
    hookTimeout: 60000,
  },
});

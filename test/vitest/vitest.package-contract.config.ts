import { defineConfig } from "vitest/config";
import { createE2EVitestConfig } from "./vitest.e2e.shared.ts";
import { packageContractTestFiles } from "./vitest.package-contract-paths.mjs";
import { sharedVitestConfig } from "./vitest.shared.config.ts";

const e2eConfig = createE2EVitestConfig(process.env, [...packageContractTestFiles]);

export default defineConfig({
  ...e2eConfig,
  test: {
    ...e2eConfig.test,
    fileParallelism: sharedVitestConfig.test.fileParallelism,
    globalSetup: [],
    isolate: true,
    maxWorkers: sharedVitestConfig.test.maxWorkers,
    name: "package-contract",
    runner: undefined,
  },
});

import { defineConfig } from "vitest/config";
import e2eConfig from "./vitest.e2e.config.ts";
import { intersectIncludePatterns } from "./vitest.include-patterns.ts";
import { packageContractTestFiles } from "./vitest.package-contract-paths.mjs";
import { loadPatternListFromEnv, matchesVitestGlob } from "./vitest.pattern-file.ts";
import { sharedVitestConfig } from "./vitest.shared.config.ts";

export default defineConfig({
  ...e2eConfig,
  test: {
    ...e2eConfig.test,
    fileParallelism: sharedVitestConfig.test.fileParallelism,
    globalSetup: [],
    include: intersectIncludePatterns(
      [...packageContractTestFiles],
      loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE"),
      matchesVitestGlob,
    ) ?? [...packageContractTestFiles],
    isolate: true,
    maxWorkers: sharedVitestConfig.test.maxWorkers,
    name: "package-contract",
    runner: undefined,
  },
});

import path from "node:path";
import { defineConfig } from "vitest/config";
import { intersectIncludePatterns } from "./vitest.include-patterns.ts";
import {
  loadPatternListFromEnv,
  matchesVitestGlob,
  narrowIncludePatternsForCli,
} from "./vitest.pattern-file.ts";
import { resolveRepoRootPath, sharedVitestConfig } from "./vitest.shared.config.ts";
import {
  getUnitFastIsolatedTestFiles,
  getUnitFastTestFiles,
  getUnitFastTimerTestFiles,
} from "./vitest.unit-fast-paths.mjs";
import { unitTestIncludePatterns } from "./vitest.unit-paths.mjs";

export function createUnitFastVitestConfig(
  env: Record<string, string | undefined> = process.env,
  options: { argv?: string[]; runner?: string } = {},
) {
  const sharedTest = sharedVitestConfig.test ?? {};
  const selectedPatterns = loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", env);
  const discoveryPatterns =
    selectedPatterns ?? narrowIncludePatternsForCli(unitTestIncludePatterns, options.argv);
  const timerTestFiles = new Set(getUnitFastTimerTestFiles(discoveryPatterns));
  const isolatedTestFiles = new Set(getUnitFastIsolatedTestFiles(discoveryPatterns));
  const unitFastTestFiles = getUnitFastTestFiles(discoveryPatterns).filter(
    (file) => !timerTestFiles.has(file) && !isolatedTestFiles.has(file),
  );
  const includeFromEnv = intersectIncludePatterns(
    unitFastTestFiles,
    selectedPatterns,
    matchesVitestGlob,
  );
  const cliInclude = narrowIncludePatternsForCli(unitFastTestFiles, options.argv);

  return defineConfig({
    ...sharedVitestConfig,
    ...(env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR || env.OPENCLAW_VITEST_OBSERVATION_DIR
      ? {
          cacheDir:
            env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR ??
            path.join(env.OPENCLAW_VITEST_OBSERVATION_DIR!, "vite"),
        }
      : {}),
    test: {
      ...sharedTest,
      name: "unit-fast",
      isolate: false,
      runner: options.runner,
      setupFiles: [resolveRepoRootPath("test/setup.env.ts")],
      include: includeFromEnv ?? cliInclude ?? unitFastTestFiles,
      exclude: sharedTest.exclude ?? [],
      passWithNoTests: true,
    },
  });
}

export default createUnitFastVitestConfig();

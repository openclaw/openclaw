import { defineConfig } from "vitest/config";
import { BUNDLED_PLUGIN_E2E_TEST_GLOB } from "./vitest.bundled-plugin-paths.ts";
import baseConfig from "./vitest.config.ts";
import { RepoE2eSequencer } from "./vitest.e2e.sequencer.ts";
import { intersectIncludePatterns } from "./vitest.include-patterns.ts";
import {
  loadPatternListFromEnv,
  matchesVitestGlob,
  vitestE2eTestGlob,
} from "./vitest.pattern-file.ts";
import { repoRoot, resolveRepoRootPath, sharedVitestConfig } from "./vitest.shared.config.ts";
import { tuiPtyTestFiles } from "./vitest.test-shards.mjs";
import { controlUiE2eTestGlobs, getUiE2eRealGatewayTestFiles } from "./vitest.ui-paths.mjs";

function resolveE2EWorkerCount(env: Record<string, string | undefined>): number {
  const requestedWorkers = Number.parseInt(env.OPENCLAW_E2E_WORKERS ?? "", 10);
  return Number.isFinite(requestedWorkers) && requestedWorkers > 0
    ? Math.min(16, requestedWorkers)
    : 1;
}

const base = baseConfig as unknown as Record<string, unknown>;
const baseTestWithProjects =
  (baseConfig as { test?: { exclude?: string[]; projects?: string[]; setupFiles?: string[] } })
    .test ?? {};
const { projects: _projects, ...baseTest } = baseTestWithProjects as {
  exclude?: string[];
  projects?: string[];
  setupFiles?: string[];
};
const exclude = [
  ...(baseTest.exclude ?? []).filter((pattern) => pattern !== vitestE2eTestGlob),
  ...tuiPtyTestFiles,
  ...controlUiE2eTestGlobs,
  ...getUiE2eRealGatewayTestFiles(),
];

export function createE2EVitestConfig(
  env: Record<string, string | undefined> = process.env,
  includePatterns?: string[],
) {
  const e2eWorkers = resolveE2EWorkerCount(env);
  const verboseE2E = env.OPENCLAW_E2E_VERBOSE === "1";
  const include = includePatterns ?? [
    "test/**/*.e2e.test.ts",
    "src/**/*.e2e.test.ts",
    "packages/**/*.e2e.test.ts",
    "src/gateway/gateway.test.ts",
    BUNDLED_PLUGIN_E2E_TEST_GLOB,
  ];

  return defineConfig({
    ...base,
    test: {
      ...baseTest,
      pool: "forks",
      isolate: true,
      maxWorkers: e2eWorkers,
      reporters: [...sharedVitestConfig.test.reporters, "default"],
      sequence: { sequencer: RepoE2eSequencer },
      silent: !verboseE2E,
      globalSetup: [resolveRepoRootPath("test/vitest/vitest.e2e.global-setup.ts")],
      setupFiles: [
        ...new Set(
          [...(baseTest.setupFiles ?? []), "test/setup-openclaw-runtime.ts"].map(
            resolveRepoRootPath,
          ),
        ),
      ],
      include:
        intersectIncludePatterns(
          include,
          loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", env),
          matchesVitestGlob,
          repoRoot,
        ) ?? include,
      exclude,
    },
  });
}

import { defineConfig } from "vitest/config";
import { gatewayServerIsolatedTestFiles } from "./vitest.gateway-server-paths.mjs";
import { intersectIncludePatterns } from "./vitest.include-patterns.ts";
import {
  loadPatternListFromEnv,
  matchesVitestGlob,
  narrowIncludePatternsForCli,
} from "./vitest.pattern-file.ts";
import { resolveRepoRootPath, sharedVitestConfig } from "./vitest.shared.config.ts";

export function createGatewayServerIsolatedVitestConfig(
  env: Record<string, string | undefined> = process.env,
  options: { argv?: string[] } = {},
) {
  const sharedTest = sharedVitestConfig.test ?? {};
  const includeFromEnv = intersectIncludePatterns(
    gatewayServerIsolatedTestFiles,
    loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", env),
    matchesVitestGlob,
  );
  const cliInclude = narrowIncludePatternsForCli(gatewayServerIsolatedTestFiles, options.argv);

  return defineConfig({
    ...sharedVitestConfig,
    test: {
      ...sharedTest,
      name: "gateway-server-isolated",
      isolate: true,
      pool: "forks",
      runner: undefined,
      setupFiles: [resolveRepoRootPath("test/setup.env.ts")],
      include: includeFromEnv ?? cliInclude ?? gatewayServerIsolatedTestFiles,
      exclude: sharedTest.exclude ?? [],
      passWithNoTests: true,
    },
  });
}

export default createGatewayServerIsolatedVitestConfig();

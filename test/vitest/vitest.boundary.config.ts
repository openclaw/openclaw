import { defineProject, type TestProjectInlineConfiguration } from "vitest/config";
import { loadPatternListFromEnv, narrowIncludePatternsForCli } from "./vitest.pattern-file.ts";
import { nonIsolatedRunnerPath, sharedVitestConfig } from "./vitest.shared.config.ts";
import { boundaryTestFiles } from "./vitest.unit-paths.mjs";

export function createBoundaryVitestConfig(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
) {
  const cliIncludePatterns = narrowIncludePatternsForCli(boundaryTestFiles, argv);
  return defineProject({
    ...sharedVitestConfig,
    test: {
      ...sharedVitestConfig.test,
      name: "boundary",
      isolate: false,
      runner: nonIsolatedRunnerPath,
      include:
        loadPatternListFromEnv("OPENCLAW_VITEST_INCLUDE_FILE", env) ??
        cliIncludePatterns ??
        boundaryTestFiles,
      ...(cliIncludePatterns?.length === 0 ? { passWithNoTests: true } : {}),
      setupFiles: sharedVitestConfig.test.setupFiles,
    },
  } as TestProjectInlineConfiguration);
}

export default createBoundaryVitestConfig();

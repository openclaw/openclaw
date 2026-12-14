import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { toolingIsolatedTestFiles } from "./vitest.tooling-isolated-paths.mjs";

export function createToolingIsolatedVitestConfig(env?: Record<string, string | undefined>) {
  return createScopedVitestConfig(toolingIsolatedTestFiles, {
    env,
    excludeUnitFastTests: false,
    isolate: true,
    name: "tooling-isolated",
    passWithNoTests: true,
    pool: "forks",
    useNonIsolatedRunner: false,
  });
}

export default createToolingIsolatedVitestConfig();

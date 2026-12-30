import { databaseWorkerExtensionTestFiles } from "./vitest.extension-database-workers-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createExtensionSlackVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createScopedVitestConfig(["extensions/slack/**/*.test.ts"], {
    dir: "extensions",
    env,
    exclude: databaseWorkerExtensionTestFiles,
    includeOpenClawRuntimeSetup: false,
    isolate: false,
    name: "extension-slack",
    pool: "forks",
    passWithNoTests: true,
    setupFiles: ["test/setup.extensions.ts"],
  });
}

export default createExtensionSlackVitestConfig();

import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { toolingDockerTestFiles } from "./vitest.tooling-paths.mjs";

export { toolingDockerTestFiles } from "./vitest.tooling-paths.mjs";

export function createToolingDockerVitestConfig(env?: Record<string, string | undefined>) {
  return createScopedVitestConfig(toolingDockerTestFiles, {
    env,
    fileParallelism: false,
    name: "tooling-docker",
    passWithNoTests: true,
  });
}

export default createToolingDockerVitestConfig();

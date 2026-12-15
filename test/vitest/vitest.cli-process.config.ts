import type { ViteUserConfig } from "vitest/config";
import { cliProcessTestFiles } from "./vitest.cli-process-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createCliProcessVitestConfig(
  env?: Record<string, string | undefined>,
): ViteUserConfig {
  const config = createScopedVitestConfig(cliProcessTestFiles, {
    env,
    fileParallelism: false,
    isolate: true,
    name: "cli-process",
    passWithNoTests: true,
    pool: "forks",
    useNonIsolatedRunner: false,
  });
  return {
    ...config,
    test: {
      ...config.test,
      env: {
        ...config.test?.env,
        ESBUILD_WORKER_THREADS: "0",
      },
    },
  };
}

export default createCliProcessVitestConfig();

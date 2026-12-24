import { defineConfig, type ViteUserConfig } from "vitest/config";
import { resolveLocalVitestScheduling } from "../../scripts/lib/vitest-local-scheduling.mts";
import {
  gatewayServerSerialTestFiles,
  gatewayServerTestExclude,
  gatewayServerTestInclude,
} from "./vitest.gateway-server-paths.mjs";
import { relativizeScopedPatterns } from "./vitest.pattern-file.ts";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createGatewayServerVitestConfig(
  env?: Record<string, string | undefined>,
  phaseContainer = false,
): ViteUserConfig {
  const options = {
    dir: "src/gateway",
    env,
    exclude: gatewayServerTestExclude,
    fileParallelism: resolveLocalVitestScheduling(env).fileParallelism,
    intersectIncludeFile: true,
    isolate: false,
    pool: "forks" as const,
    name: "gateway-server",
  };
  const config = createScopedVitestConfig(gatewayServerTestInclude, options);
  if (!phaseContainer) {
    return defineConfig({
      ...config,
      test: {
        ...config.test,
        projects: ["test/vitest/vitest.gateway-server-projects.config.ts"],
      },
    });
  }
  const native = createScopedVitestConfig(gatewayServerSerialTestFiles, {
    ...options,
    fileParallelism: false,
    name: "gateway-server-native",
  });
  const groupOrder = config.test?.sequence?.groupOrder ?? 0;
  return defineConfig({
    ...config,
    test: {
      ...config.test,
      projects: [
        {
          ...native,
          extends: false,
          test: {
            ...native.test,
            maxWorkers: 1,
            sequence: { ...native.test?.sequence, groupOrder },
          },
        },
        {
          ...config,
          extends: false,
          test: {
            ...config.test,
            name: "gateway-server-parallel",
            exclude: [
              ...(config.test?.exclude ?? []),
              ...relativizeScopedPatterns(gatewayServerSerialTestFiles, options.dir),
            ],
            sequence: { ...config.test?.sequence, groupOrder: groupOrder + 1 },
          },
        },
      ],
    },
  });
}

export default createGatewayServerVitestConfig();

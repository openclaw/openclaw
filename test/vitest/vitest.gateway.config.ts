import { defineConfig } from "vitest/config";
import { databaseWorkerCoreTestFiles } from "./vitest.database-worker-core-paths.mjs";
import { createGatewayDatabaseWorkersVitestConfig } from "./vitest.gateway-database-workers.config.ts";
import {
  gatewayDatabaseWorkerTestFiles,
  gatewayMethodsIsolatedTestFiles,
  gatewayPluginTestFiles,
  gatewayServerIsolatedTestFiles,
} from "./vitest.gateway-server-paths.mjs";
// Vitest gateway config wires the gateway test shard.
import { createProjectShardVitestConfig } from "./vitest.project-shard-config.ts";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { createUnitFastIsolatedVitestConfig } from "./vitest.unit-fast-isolated.config.ts";

const gatewayProjectConfigs = [
  "test/vitest/vitest.gateway-database-workers.config.ts",
  "test/vitest/vitest.gateway-core.config.ts",
  "test/vitest/vitest.gateway-client.config.ts",
  "test/vitest/vitest.gateway-methods.config.ts",
  "test/vitest/vitest.gateway-methods-isolated.config.ts",
  "test/vitest/vitest.gateway-server.config.ts",
  "test/vitest/vitest.gateway-server-isolated.config.ts",
] as const;

export function createGatewayVitestConfig(env?: Record<string, string | undefined>) {
  return createScopedVitestConfig(["src/gateway/**/*.test.ts", ...gatewayPluginTestFiles], {
    dir: ".",
    env,
    exclude: [
      ...databaseWorkerCoreTestFiles,
      ...gatewayDatabaseWorkerTestFiles,
      "src/gateway/gateway.test.ts",
      ...gatewayMethodsIsolatedTestFiles,
      ...gatewayServerIsolatedTestFiles,
    ],
    name: "gateway",
  });
}

export function createGatewayProjectShardVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  const aggregate = createProjectShardVitestConfig(gatewayProjectConfigs);
  const isolated = createUnitFastIsolatedVitestConfig(env);
  const isolatedProject = {
    ...isolated,
    extends: false as const,
    test: {
      ...isolated.test,
      name: "gateway-unit-fast-isolated",
      include: isolated.test.include.filter((file) => file.startsWith("src/gateway/")),
    },
  };
  if (env.OPENCLAW_GATEWAY_PROJECT_SHARDS !== "0") {
    return defineConfig({
      ...aggregate,
      test: {
        ...aggregate.test,
        projects: [...aggregate.test.projects, isolatedProject],
      },
    });
  }
  const ordinary = createGatewayVitestConfig(env);
  return defineConfig({
    ...aggregate,
    test: {
      ...aggregate.test,
      projects: [
        {
          ...ordinary,
          extends: false,
          // Unsharded Gateway tests still need the process-main-thread SQLite broker.
          test: { ...ordinary.test, pool: "forks" },
        },
        { ...createGatewayDatabaseWorkersVitestConfig(env), extends: false },
        isolatedProject,
      ],
    },
  });
}

export default createGatewayProjectShardVitestConfig();

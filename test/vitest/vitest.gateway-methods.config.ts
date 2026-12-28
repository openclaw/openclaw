import {
  gatewayMethodsTestInclude,
  gatewayMethodsTestExclude,
} from "./vitest.gateway-server-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createGatewayMethodsVitestConfig(env?: Record<string, string | undefined>) {
  return createScopedVitestConfig(gatewayMethodsTestInclude, {
    dir: ".",
    env,
    exclude: gatewayMethodsTestExclude,
    intersectIncludeFile: true,
    name: "gateway-methods",
    pool: "forks",
  });
}

export default createGatewayMethodsVitestConfig();

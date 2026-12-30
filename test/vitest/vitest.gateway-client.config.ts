import {
  gatewayClientTestInclude,
  gatewayClientTestExclude,
} from "./vitest.gateway-server-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createGatewayClientVitestConfig(env?: Record<string, string | undefined>) {
  return createScopedVitestConfig(gatewayClientTestInclude, {
    env,
    exclude: gatewayClientTestExclude,
    intersectIncludeFile: true,
    isolate: true,
    name: "gateway-client",
  });
}

export default createGatewayClientVitestConfig();

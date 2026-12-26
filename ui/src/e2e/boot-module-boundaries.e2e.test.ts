import { vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.ts";
import { startProductionControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { defineGatewayModuleBoundaryTests } from "./gateway-module-boundaries.test-support.ts";
import { defineNativeModuleBoundaryTests } from "./native-module-boundaries.test-support.ts";
import { defineStartupRecoveryModuleBoundaryTests } from "./new-session-page.cloud-startup.runtime-load.test-support.ts";
import { defineSessionPlacementModuleBoundaryTests } from "./session-placement-module-boundaries.test-support.ts";
import { defineTypographyModuleBoundaryTests } from "./typography-module-boundaries.test-support.ts";

const tempDirs = createTempDirTracker();
const buildId = "e2e";
const moduleRequests = new Map<string, RegExp>();
let buildRoot: string;
const suite = createControlUiE2eSuite({
  name: "Control UI module boundaries",
  trackBrowserContexts: true,
  startServer: async () => {
    moduleRequests.clear();
    buildRoot = tempDirs.make("openclaw-ui-module-boundaries-");
    // The build-chip tooltip needs a non-release commit, even in a Git-free snapshot.
    vi.stubEnv("GIT_COMMIT", "0123456789abcdef0123456789abcdef01234567");
    vi.stubEnv("OPENCLAW_CONTROL_UI_RELEASE_BUILD", undefined);
    try {
      const server = await startProductionControlUiE2eServer(buildRoot, buildId, undefined, {
        includeBootGroups: false,
      });
      return {
        ...server,
        close: async () => {
          await server.close();
          tempDirs.cleanup();
        },
      };
    } catch (error) {
      tempDirs.cleanup();
      throw error;
    } finally {
      vi.unstubAllEnvs();
    }
  },
});
const moduleRequest = (sourcePath: string) => {
  const cached = moduleRequests.get(sourcePath);
  if (cached) {
    return cached;
  }
  const request = controlUiE2eBuiltModuleRequest(sourcePath, buildRoot);
  moduleRequests.set(sourcePath, request);
  return request;
};

suite.define(() => {
  defineGatewayModuleBoundaryTests(suite, moduleRequest);
  defineNativeModuleBoundaryTests(suite, moduleRequest);
  defineSessionPlacementModuleBoundaryTests(suite, moduleRequest);
  defineStartupRecoveryModuleBoundaryTests(suite, moduleRequest, buildId);
  defineTypographyModuleBoundaryTests(suite, moduleRequest);
});

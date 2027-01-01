import { expect, it } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.ts";
import {
  installMockGateway,
  startProductionControlUiE2eServer,
} from "../test-helpers/control-ui-e2e.ts";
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
  it("opens New Session without loading the chat snapshot parser", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const parser = moduleRequest("ui/src/pages/chat/session-snapshot-record.ts");
      const requested: string[] = [];
      page.on("request", (request) => {
        if (parser.test(request.url())) {
          requested.push(request.url());
        }
      });
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}new`);
      await page.locator(".new-session-page__message").waitFor({ state: "visible" });
      expect(await page.locator(".new-session-page__message").isEnabled()).toBe(true);
      expect(requested).toEqual([]);
    });
  });

  defineGatewayModuleBoundaryTests(suite, moduleRequest);
  defineNativeModuleBoundaryTests(suite, moduleRequest);
  defineSessionPlacementModuleBoundaryTests(suite, moduleRequest);
  defineStartupRecoveryModuleBoundaryTests(suite, moduleRequest, buildId);
  defineTypographyModuleBoundaryTests(suite, moduleRequest);
});

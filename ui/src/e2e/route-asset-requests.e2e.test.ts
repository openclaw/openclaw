import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, inject, it } from "vitest";
import { startControlUiBenchGatewayServer } from "../../../scripts/lib/control-ui-bench-gateway-server.ts";
import "../../../src/test-utils/prepare-compiled-subprocesses.ts";
import "../../../scripts/lib/control-ui-engine-action-timing.ts";
import {
  filterInstalledDiscoverySkills,
  openInstalledDiscoverySkills,
} from "../../../scripts/lib/control-ui-engine-page-interactions.ts";
import { createEnginePageScenarios } from "../../../scripts/lib/control-ui-engine-page-scenarios.ts";
import { frames } from "../../../scripts/lib/control-ui-interaction-navigation.ts";
import {
  createScenarioFixture,
  installInteractionNavigationPreloadObserver,
  settleInteractionNavigationPreloads,
} from "../../../scripts/lib/control-ui-interaction-scenarios.ts";
import {
  finishControlUiPageObserver,
  installControlUiPageObserver,
  readControlUiPageObserver,
  resetControlUiPageObserver,
} from "../../../scripts/lib/control-ui-page-observer.ts";
import { waitForControlUiInitialRoster } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { createTeamScaleSidebarListOwner } from "../test-helpers/control-ui-sidebar-list-fixture.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const requestLatencyMs = 100;
const suite = createControlUiE2eSuite({
  name: "First-visit route asset requests",
  startServer: async () => {
    const root = inject("controlUiE2eBuildRoot");
    if (!root) {
      throw new Error("Route request proof requires the shared production UI build");
    }
    const server = await startControlUiBenchGatewayServer(root, 0, requestLatencyMs);
    server.setTerminalEnabled(true);
    return server;
  },
});
const readyWindowRequestLimits = {
  skills: 30,
  "skill-settings": 31,
  plugins: 56,
  "plugin-settings": 61,
};
type Route = keyof typeof readyWindowRequestLimits;

async function visit(page: Page, route: Route) {
  const scenario = createEnginePageScenarios(requestLatencyMs).find(
    ({ id }) => id === `page-${route}-visit`,
  );
  if (!scenario) {
    throw new Error(`Missing first-visit scenario for ${route}`);
  }
  const {
    serverBuildId: _serverBuildId,
    serverVersion: _serverVersion,
    ...fixture
  } = createScenarioFixture("", "", scenario);
  const sessions = createTeamScaleSidebarListOwner({
    rows: fixture.sessions,
    viewerProfileId: "interaction-viewer",
    now: 1_800_000_000_000,
    defaults: { model: "model-0", modelProvider: "example", contextTokens: 128_000 },
    owners: [],
  });
  const gateway = await installNativePluginMockGateway(
    page,
    { ...fixture, awaitInitialRoster: false },
    {
      nativeAssetLatencyMs: requestLatencyMs,
      afterInitScript: scenario.initScript,
      requestHandlers: {
        "sessions.list": (params) => {
          if (!isRecord(params)) {
            throw new Error("Expected sessions.list parameters");
          }
          return sessions.list(params).result;
        },
      },
    },
  );
  await page.addInitScript(installInteractionNavigationPreloadObserver);
  await installControlUiPageObserver(page);
  await page.goto(new URL(scenario.route, suite.server.baseUrl).href);
  await waitForControlUiInitialRoster(page);
  await scenario.prepare(page, gateway);
  await settleInteractionNavigationPreloads(page);
  await page.waitForLoadState("networkidle");
  await using resourceTiming = await page.evaluateHandle(async () => {
    await document.fonts.ready;
    performance.setResourceTimingBufferSize(2048);
    const sample = { overflowed: false };
    performance.addEventListener(
      "resourcetimingbufferfull",
      () => {
        sample.overflowed = true;
      },
      { once: true },
    );
    return sample;
  });
  await frames(page);
  await resetControlUiPageObserver(page);
  const timing = await scenario.run(page, gateway);
  if (
    !timing ||
    typeof timing.visitStartedAtMs !== "number" ||
    typeof timing.visitReadyAtMs !== "number"
  ) {
    throw new Error(`Missing browser-local readiness timing for ${route}`);
  }
  await finishControlUiPageObserver(page);
  if ((await resourceTiming.jsonValue()).overflowed) {
    throw new Error(
      `Incomplete asset count for ${route}. The browser's resource timing buffer filled up.`,
    );
  }
  return readControlUiPageObserver(
    page,
    timing.visitStartedAtMs,
    timing.visitReadyAtMs,
    timing.visitStartedAtMs,
  );
}

suite.define(() => {
  it.each(["skills", "skill-settings", "plugins", "plugin-settings"] as const)(
    "bounds %s ready-window asset requests at 100 ms from a settled New Session",
    (route) =>
      suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const reader = controlUiE2eBuiltModuleRequest("ui/src/pages/skills/skill-detail.tsx");
        const requests: string[] = [];
        page.on("request", (request) => requests.push(request.url()));
        const requested = (chunk: RegExp) => requests.some((url) => chunk.test(url));

        const observation = await visit(page, route);
        if (route === "plugins") {
          const tooltip = controlUiE2eBuiltModuleRequest("ui/src/components/solid/tooltip.tsx");
          expect(requested(tooltip), "Audit tooltip presentation loads only on reveal").toBe(false);
        }
        if (route === "skill-settings") {
          const thread = controlUiE2eBuiltModuleRequest(
            "ui/src/pages/chat/components/chat-thread-view.tsx",
          );
          expect(requested(thread), "Skill settings loaded the chat transcript renderer").toBe(
            false,
          );
        }
        const readyAssets = observation.assets.filter((asset) => asset.completedByReady);
        const limit = readyWindowRequestLimits[route];
        const summary = `${route} loaded ${readyAssets.length} assets before the page was ready (limit ${limit})`;
        expect(readyAssets.length, summary).toBeGreaterThan(0);
        expect
          .soft(readyAssets.length, [summary, ...readyAssets.map((asset) => asset.name)].join("\n"))
          .toBeLessThanOrEqual(limit);

        if (route === "skills" || route === "skill-settings") {
          expect(requested(reader)).toBe(false);
        }
        if (route === "skills") {
          await openInstalledDiscoverySkills(page);
          await filterInstalledDiscoverySkills(page);
          expect(
            requested(reader),
            "Opening the installed list still does not load its reader",
          ).toBe(false);
          await page.locator(".skill-discovery input[type=search]").fill("");
          await page.waitForFunction(() =>
            document.querySelector('.skill-discovery [aria-setsize="1000"]'),
          );
          expect(requested(reader)).toBe(false);
          const held = await holdModuleResponse(page, reader);
          try {
            await page
              .getByRole("link", { name: "Open Data skill 0999 details", exact: true })
              .click();
            await held.request;
            expect(held.requests()).toBeGreaterThan(0);
            const title = page.getByRole("heading", {
              level: 1,
              name: "Data skill 0999",
              exact: true,
            });
            await page.locator('.skill-page[aria-busy="true"]').waitFor({ state: "visible" });
            expect(await title.count()).toBe(0);
            held.release();
            await title.waitFor({ state: "visible" });
            expect(new URL(page.url()).pathname).toBe("/skills/installed/data-skill-0999");
            await page
              .locator(".skill-page")
              .getByRole("heading", { name: "Data skill 0999 instructions", exact: true })
              .waitFor();
          } finally {
            held.release();
          }
        }
      }),
  );
});

import { describe, expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway, pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { failControlUiModuleForDocuments } from "./control-ui-built-module.test-support.ts";
import type { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

export function defineGatewayModuleBoundaryTests(
  suite: ReturnType<typeof createControlUiE2eSuite>,
  moduleRequest: (sourcePath: string) => RegExp,
) {
  it.each(["new", "chat"])(
    "keeps empty-draft %s startup independent of attachment decoding",
    async (route) => {
      await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
        let requests = 0;
        await page.route(
          moduleRequest("ui/src/pages/chat/composer-attachment-hydration.ts"),
          (request) => {
            requests += 1;
            return request.abort("failed");
          },
        );
        await installMockGateway(page);
        await page.goto(new URL(route, suite.server.baseUrl).href);
        await waitForControlUiGatewayReady(page);
        const input = page
          .locator(
            route === "new"
              ? ".new-session-page__message"
              : ".agent-chat__composer-combobox textarea",
          )
          .first();
        await input.fill("Keep ordinary typing available");
        await expect.poll(() => input.inputValue()).toBe("Keep ordinary typing available");
        expect(requests).toBe(0);
      });
    },
  );
  describe("Gateway recovery while a module is unavailable", () => {
    it.each([390, 1280])(
      "keeps recovery available after a sidebar download failure at %ipx",
      async (width) => {
        await suite.withPage(
          {
            viewport: { width, height: 844 },
            colorScheme: "dark",
            locale: "en-US",
            serviceWorkers: "block",
          },
          async ({ page }) => {
            const failure = await failControlUiModuleForDocuments(
              page,
              moduleRequest("ui/src/components/app-sidebar.tsx"),
              Infinity,
            );
            const gateway = await installMockGateway(page, {
              awaitInitialRoster: false,
            });
            await Promise.all([
              page.waitForEvent("framenavigated", {
                predicate: (frame) =>
                  frame === page.mainFrame() &&
                  new URL(frame.url()).searchParams.has("openclaw_mount_recovery"),
              }),
              page.goto(`${suite.server.baseUrl}new`),
            ]);
            await waitForControlUiGatewayReady(page);
            await page.locator(".new-session-page__message").waitFor({ state: "visible" });
            await expect.poll(failure.documentCount).toBeGreaterThan(0);
            expect(await page.locator(".sidebar-identity-card").isVisible()).toBe(false);

            await page.clock.install();
            await pauseVirtualClock(page);
            const connectedSocketCount = await gateway.getSocketCount();
            await gateway.setOnline(false);
            await page.clock.runFor(2_001);
            await expect.poll(() => gateway.getSocketCount()).toBeGreaterThan(connectedSocketCount);
            const connectionStatus = page.locator(
              width === 390
                ? ".mobile-header__notices:visible"
                : ".sidebar-shell__footer .gateway-status:visible",
            );
            await connectionStatus
              .getByText("Reconnecting", { exact: true })
              .waitFor({ state: "visible" });
            expect(await connectionStatus.getByRole("button").count()).toBe(0);
            await gateway.setOnline(true);
            await page.clock.resume();
            await waitForControlUiGatewayReady(page);
            if (width === 390) {
              await connectionStatus.waitFor({ state: "detached" });
            } else {
              await connectionStatus.getByText("Connected", { exact: true }).waitFor();
            }
          },
        );
      },
    );
  });
}

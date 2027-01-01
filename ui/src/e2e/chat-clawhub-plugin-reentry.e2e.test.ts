import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { scrollChatThreadToTop, waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat ClawHub plugin reentry" });

suite.define(() => {
  it("restores the installed plugin on the first visible frame while refreshing its listing", () =>
    suite.withPage({ viewport: { width: 820, height: 850 } }, async ({ page }) => {
      const sessionKey = "agent:main:main";
      const id = "ch_calendar";
      const method = "plugins.catalog.get";
      const gateway = await installMockGateway(page, {
        sessionKey,
        featureMethods: [method, "plugins.list.status", "plugins.install"],
        historyMessages: [
          ...Array.from({ length: 200 }, (_, index) => ({
            role: index % 2 ? "assistant" : "user",
            content: `Trip plan section ${index}`,
            timestamp: 1_780_000_000_000 + index * 1000,
          })),
          {
            role: "assistant",
            timestamp: 1_780_000_200_000,
            content: [
              {
                type: "clawhub",
                kind: "plugin",
                id,
                name: "Calendar",
                official: true,
                installed: false,
              },
            ],
          },
          ...Array.from({ length: 60 }, (_, index) => ({
            role: index % 2 ? "assistant" : "user",
            content: `Packing note ${index}`,
            timestamp: 1_780_000_300_000 + index * 1000,
          })),
        ],
        methodResponses: {
          [method]: {
            plugin: {
              id,
              catalog: { name: "Trail Calendar", official: true },
              local: { installed: true, action: "manage" },
            },
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread").first();
      const card = thread.locator(".chat-clawhub-card");
      await page.getByText("Packing note 59", { exact: true }).waitFor();
      await waitForChatScrollIdle(page);
      await thread.hover();
      while ((await card.count()) === 0) {
        await page.mouse.wheel(0, -600);
        await waitForChatScrollIdle(page);
      }
      await card.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await card.getByText("Installed", { exact: true }).waitFor();
      await waitForChatScrollIdle(page);
      const cardPosition = await thread.evaluate((element) => element.scrollTop);
      const old = (await card.elementHandle())!;
      await gateway.deferNext(method);
      await scrollChatThreadToTop(page);
      await page.waitForFunction((node) => !node.isConnected, old);
      await waitForChatScrollIdle(page);
      await page.mouse.wheel(0, cardPosition);
      const first = await page.waitForFunction(() => {
        const scroller = document.querySelector(".chat-thread");
        const row = scroller?.querySelector(".chat-clawhub-card");
        if (!scroller || !row || row.closest("[inert]") || !row.checkVisibility()) {
          return null;
        }
        const cardBounds = row.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        return cardBounds.top < viewport.bottom && cardBounds.bottom > viewport.top
          ? [
              row.querySelector(".chat-clawhub-card__name")?.textContent?.trim(),
              row.querySelector(".chat-clawhub-card__status")?.textContent?.trim(),
            ]
          : null;
      });
      expect(await first.jsonValue()).toEqual(["Trail Calendar", "Installed"]);
      await card.getByRole("button", { name: "Manage" }).waitFor();
      expect(await gateway.getRequests(method)).toHaveLength(2);
      await gateway.resolveDeferred(method, {
        plugin: {
          id,
          catalog: { name: "Summit Calendar", official: true },
          local: { installed: true, action: "manage" },
        },
      });
      await card.getByText("Summit Calendar", { exact: true }).waitFor();
    }));
});

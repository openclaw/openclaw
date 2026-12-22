import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI chat menu lazy loading" });
const sessionKey = "agent:main:main";
const fallbacks = '[data-value="header-session-loading"], [data-value="plus-menu-loading"]';

async function countLoadingRows(page: Page) {
  await page.evaluate((selector) => {
    let count = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const row =
            node instanceof Element
              ? node.matches(selector)
                ? node
                : node.querySelector(selector)
              : null;
          if (row) {
            requestAnimationFrame(() => {
              if (row.isConnected) {
                document.documentElement.dataset.menuLoadingRows = String(++count);
              }
            });
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }, fallbacks);
  return () => page.locator("html").getAttribute("data-menu-loading-rows");
}

suite.define(() => {
  it("prepares Chat controls before interaction and opens menus without a loading frame", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const thinkingLevels = [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ];
        await installMockGateway(page, {
          agentModel: "fixture/echo",
          models: [
            { id: "echo", name: "Echo", provider: "fixture", reasoning: true, thinkingLevels },
          ],
          historyMessages: [],
          methodResponses: {
            "sessions.list": chatSessionListResponse([
              {
                key: sessionKey,
                kind: "direct",
                label: "Warm menus",
                model: "echo",
                modelProvider: "fixture",
                thinkingLevel: "medium",
                thinkingLevels,
                sessionId: "session-warm-menus",
                updatedAt: Date.now(),
              },
              {
                key: "agent:main:other",
                kind: "direct",
                label: "Other chat",
                sessionId: "session-other",
                updatedAt: Date.now(),
              },
            ]),
          },
          operatorScopes: ["operator.read", "operator.write"],
          sessionKey,
        });
        await page.goto(new URL("chat", suite.server.baseUrl).href);
        const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
        const sessionTrigger = pane.getByRole("button", { name: "Actions for Warm menus" });
        const plusTrigger = pane.getByRole("button", { name: "Add attachment" });
        await sessionTrigger.waitFor({ state: "visible" });
        await plusTrigger.waitFor({ state: "visible" });
        await page
          .locator('link[rel="modulepreload"][href*="/new-session-page-entry-"]')
          .waitFor({ state: "attached" });
        const loaded = await page.evaluate(() =>
          performance.getEntriesByType("resource").map((entry) => new URL(entry.name).pathname),
        );
        for (const name of [
          "chat-header-session-menu-content",
          "sidebar-menus-render",
          "chat-model-picker-panel",
          "chat-effort-picker-panel",
          "chat-composer-plus-menu-content",
          "menu-navigation",
        ]) {
          expect(
            loaded.some((file) => file.includes(`/assets/${name}-`) && file.endsWith(".js")),
            name,
          ).toBe(true);
        }
        const loadingRows = await countLoadingRows(page);
        const sessionMenu = pane.locator("openclaw-chat-header-session-menu");
        const openMenus = async () => {
          await sessionTrigger.press("Enter");
          await sessionMenu
            .getByRole("menuitem", { name: "Advanced" })
            .waitFor({ state: "visible" });
          await page.keyboard.press("Escape");
          await plusTrigger.press("Enter");
          await pane
            .locator(".agent-chat__capability-menu .oc-menu-item:not([disabled])")
            .first()
            .waitFor({ state: "visible" });
          await page.keyboard.press("Escape");
        };
        await openMenus();
        expect(await loadingRows()).toBeNull();
        await openMenus();
        expect(await loadingRows()).toBeNull();
        await pane.locator("[data-chat-model-select]").press("Enter");
        await pane.locator("[data-chat-model-option]").first().waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await pane.locator("[data-chat-thinking-select]").press("Enter");
        await pane.locator("[data-chat-thinking-slider]").waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await page
          .locator('.sidebar-recent-session[data-session-key="agent:main:other"]')
          .click({ button: "right" });
        await page.getByRole("menu", { name: "Actions for Other chat" }).waitFor();
        await page.keyboard.press("Escape");
        await page.locator(".sidebar-identity-card").press("Enter");
        await page.locator(".sidebar-identity-menu").waitFor({ state: "visible" });
      },
    );
  });
});

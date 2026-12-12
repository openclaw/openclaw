// First open loads menu bodies; reopening retains their ready items.
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse } from "./chat-flow.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI chat menu lazy loading" });
const sessionKey = "agent:main:main";
// Lazy-body fallbacks only; owner and people rows load their own data on open.
const fallbacks = '[data-value="header-session-loading"], [data-value="plus-menu-loading"]';

// Counts loading rows still attached when the next frame starts, so they would paint.
// Rows a menu replaces within the opening task never reach the screen.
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
  it("loads project artwork only as destinations come into view", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const projects = Array.from({ length: 200 }, (_, index) => ({
        id: String(index + 1),
        name: `Project ${index + 1}`,
        checkouts: [],
      }));
      await installMockGateway(page, {
        sessionKey,
        featureMethods: [
          "chat.startup",
          "projects.list",
          "projects.moveSessionOptions",
          "projects.moveSession",
        ],
        operatorScopes: ["operator.read", "operator.write"],
        methodResponses: {
          "sessions.list": chatSessionListResponse([
            { key: sessionKey, kind: "direct", label: "Move test", updatedAt: Date.now() },
          ]),
          "projects.list": {
            projects: projects.map(({ id, name }) => ({
              id,
              displayName: name,
              source: "registered",
            })),
          },
          "projects.moveSessionOptions": { available: true, projects },
        },
      });
      const requested = new Set<string>();
      await page.route("**/__openclaw__/project-icon/*", (route) => {
        requested.add(new URL(route.request().url()).pathname);
        return route.fulfill({ path: "ui/public/favicon-32.png" });
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.getByRole("button", { name: "Actions for Move test" }).click();
      await page.locator('[data-value="quick:move-to-project"]').click();
      const dialog = page.locator(".move-to-project-dialog");
      const picker = dialog.locator('[aria-haspopup="listbox"]');
      await picker.locator("img.workspace-icon").waitFor();
      await picker.click();
      const options = dialog.getByRole("option");
      await options.nth(1).locator("img.workspace-icon").waitFor();
      expect(requested.has("/__openclaw__/project-icon/2")).toBe(true);
      expect(requested.has("/__openclaw__/project-icon/200")).toBe(false);
      await options.last().scrollIntoViewIfNeeded();
      await options.last().locator("img.workspace-icon").waitFor();
      expect(requested.has("/__openclaw__/project-icon/200")).toBe(true);
    });
  });

  it("loads chat menus on first open and reuses their ready bodies", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: ["chat.metadata", "chat.startup"],
          historyMessages: [],
          methodResponses: {
            "sessions.list": chatSessionListResponse([
              {
                key: sessionKey,
                kind: "direct",
                label: "Warm menus",
                sessionId: "session-warm-menus",
                updatedAt: Date.now(),
              },
            ]),
          },
          operatorScopes: ["operator.read", "operator.write"],
          sessionKey,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
        const sessionTrigger = pane.getByRole("button", { name: "Actions for Warm menus" });
        const plusTrigger = pane.getByRole("button", { name: "Add attachment" });
        await sessionTrigger.waitFor({ state: "visible" });
        await plusTrigger.waitFor({ state: "visible" });
        await page
          .locator('link[rel="modulepreload"][href*="/chat-effort-picker-panel-"]')
          .waitFor({ state: "attached" });
        const sessionHint = page.locator(
          'link[rel="preload"][as="script"][href*="/chat-header-session-menu-content-"]',
        );
        expect(await sessionHint.count()).toBe(0);
        await sessionTrigger.hover();
        await sessionHint.waitFor({ state: "attached" });
        const loadingRows = await countLoadingRows(page);
        const sessionMenu = pane.locator("openclaw-chat-header-session-menu");
        const openMenus = async () => {
          await sessionTrigger.click();
          await sessionMenu
            .getByRole("menuitem", { name: "Advanced" })
            .waitFor({ state: "visible" });
          await page.keyboard.press("Escape");
          await plusTrigger.click();
          await pane
            .locator(".agent-chat__capability-menu .oc-menu-item:not([disabled])")
            .first()
            .waitFor({ state: "visible" });
          await page.keyboard.press("Escape");
        };
        await openMenus();
        const firstOpenLoadingRows = await loadingRows();
        await openMenus();
        expect(await loadingRows()).toBe(firstOpenLoadingRows);
      },
    );
  });
});

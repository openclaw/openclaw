import { expect } from "playwright/test";
import { it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { pluginResponses } from "./plugins-settings-admin.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Settings subpage back" });
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };

suite.define(() => {
  it("opens the collection at the beginning and returns to the link that opened it", async () => {
    await suite.withPage(phone, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "settings/appearance");
      const link = page.getByRole("link", { name: /^Lobsterdex/ });
      await link.tap();
      const cards = page.getByRole("article");
      await expect(cards.first()).toBeInViewport({ ratio: 1 });
      await cards.last().scrollIntoViewIfNeeded();
      await page.goBack();
      await expect(link).toBeFocused();
      await expect(link).toBeInViewport({ ratio: 1 });
      await page.goForward();
      await expect(cards.last()).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(link).toBeFocused();
      await expect(link).toBeInViewport({ ratio: 1 });
    });
  });

  it("returns to the original Appearance target from the phone Back button", async () => {
    await suite.withPage({ ...phone, reducedMotion: "reduce" }, async ({ page }) => {
      await installMockGateway(page);
      const url =
        suite.server.baseUrl + "settings/appearance?section=__appearance__#appearance.lobsterdex";
      await page.goto(url);
      const link = page.getByRole("link", { name: /^Lobsterdex/ });
      await link.tap();
      await page.getByRole("button", { name: "Back", exact: true }).tap();
      await expect(page).toHaveURL(url);
      await expect(link).toBeFocused();
      await expect(link).toBeInViewport({ ratio: 1 });
    });
  });

  it("starts a new Settings page at its heading without losing the previous visit", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "settings/appearance?section=__appearance__");
      const link = page.getByRole("link", { name: /^Lobsterdex/ });
      await link.waitFor();
      const pane = page.getByRole("main");
      await pane.evaluate((element) => {
        element.scrollTop = 850;
      });
      await page.getByRole("link", { name: "Gateway", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Gateway", level: 1 })).toBeInViewport();
      await page.goBack();
      await link.waitFor();
      await expect.poll(() => pane.evaluate((element) => element.scrollTop)).toBe(850);
      await link.click();
      await expect(page.getByRole("article").first()).toBeInViewport({ ratio: 1 });
      await page.getByRole("link", { name: "Appearance", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Appearance", level: 1 })).toBeInViewport();
    });
  });

  it.each([
    ["settings/ai-agents", "/settings/agents"],
    ["settings/lobsterdex", "/settings/appearance"],
  ])("goes up from %s on a phone", async (path, parent) => {
    await suite.withPage(phone, async ({ page }) => {
      await installMockGateway(page, { operatorScopes: ["operator.read", "operator.admin"] });
      await page.goto(`${suite.server.baseUrl}${path}`);
      await page.locator(".topbar-back").click();
      await expect.poll(() => new URL(page.url()).pathname).toBe(parent);
      await page.locator(".topbar-nav-toggle:not(.topbar-back)").waitFor();
      expect(await page.locator(".topbar-back").count()).toBe(0);
    });
  });

  it.each([
    [390, "Back"],
    [390, "Escape"],
    [1440, "Escape"],
  ] as const)("steps through plugin parents with %s px %s", async (width, action) => {
    await suite.withPage(
      { viewport: { width, height: 900 }, hasTouch: width === 390 },
      async ({ page }) => {
        await installMockGateway(page, {
          operatorScopes: ["operator.read", "operator.admin"],
          methodResponses: pluginResponses(),
        });
        const leave = () =>
          action === "Back"
            ? page.getByRole("button", { name: "Back", exact: true }).click()
            : page.keyboard.press("Escape");
        await page.goto(`${suite.server.baseUrl}settings/plugins`);
        const search = page.getByRole("searchbox", {
          name: "Search installed plugins",
          exact: true,
        });
        await search.fill("Workboard");
        await page.locator('a[href="/settings/plugins/workboard"]').click();
        const actions = page.locator(".plugin-catalog-detail__actions");
        await actions.getByRole("link", { name: "Settings", exact: true }).click();
        await page.locator(".plugin-editor").waitFor();
        expect(await page.locator(".plugins-settings-breadcrumb").isVisible()).toBe(true);
        await leave();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/plugins/workboard");
        await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
        await leave();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/plugins");
        await expect.poll(() => search.inputValue()).toBe("Workboard");
        expect(await page.locator(".topbar-back").count()).toBe(0);
      },
    );
  });

  it("keeps the desktop chrome unchanged", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { operatorScopes: ["operator.read", "operator.admin"] });
      await page.goto(`${suite.server.baseUrl}settings/ai-agents`);
      await page.locator(".settings-sidebar").waitFor();
      expect(await page.locator(".topbar-back").count()).toBe(0);
    });
  });
});

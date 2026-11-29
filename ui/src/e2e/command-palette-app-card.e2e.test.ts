import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "command palette app cards" });

suite.define(() => {
  it("reveals the named card, including a repeat visit after scrolling away", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 720 } }, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "apps");
      await waitForControlUiRoute(page, { routeId: "apps" });
      const windows = page
        .getByRole("article")
        .filter({ has: page.getByRole("heading", { name: "Windows" }) });
      const inView = () =>
        windows.evaluate((card) => {
          const bounds = card.getBoundingClientRect();
          return bounds.top >= 0 && bounds.bottom <= innerHeight;
        });
      for (const visit of ["first", "repeat"]) {
        if (visit === "repeat") {
          await page
            .getByRole("heading", { name: "Take OpenClaw everywhere" })
            .scrollIntoViewIfNeeded();
        }
        expect(await inView()).toBe(false);
        await page.keyboard.press("ControlOrMeta+k");
        await page.locator(".cmd-palette__input").fill("Windows");
        const result = page.getByRole("option", { name: /^Windows /u });
        await result.waitFor();
        expect(await result.getAttribute("href")).toBe("/apps#app-windows");
        await result.click();
        await expect.poll(inView).toBe(true);
        await page.keyboard.press("Tab");
        expect(
          await windows
            .getByRole("link", { name: "Download" })
            .evaluate((link) => link.matches(":focus")),
        ).toBe(true);
      }
    });
  });
});

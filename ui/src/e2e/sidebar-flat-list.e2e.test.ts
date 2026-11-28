import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { captureSidebarUiProof } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({ name: "The flat sidebar Other list continues on scroll" });

suite.define(() => {
  it("continues on scroll without reopening after the user collapses the flat list", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 700 }, locale: "en-US" },
      async ({ page }) => {
        const sessions = Array.from({ length: 100 }, (_, index) => ({
          key: "agent:main:dashboard:flat-" + index,
          kind: "direct",
          label: "Conversation " + (index + 1),
          updatedAt: 1000 - index,
        }));
        await installMockGateway(page, { sessions, sessionKey: sessions[0]!.key });
        await page.addInitScript(() => {
          localStorage.setItem("openclaw:sidebar:sessions:grouping", "none");
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessions[0]!.key));
        const list = page.locator('[data-session-section="ungrouped"]');
        const body = page.locator(".sidebar-shell__body");
        const shown = async () =>
          Number(
            await list
              .locator(".sidebar-session-window > [aria-setsize]")
              .first()
              .getAttribute("aria-setsize"),
          );
        await expect.poll(shown).toBe(30);

        const scrollToEnd = () =>
          body.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
          });
        for (const count of [45, 60, 75, 90, 100]) {
          await scrollToEnd();
          await expect.poll(shown).toBe(count);
        }
        await list.getByRole("button", { name: "Collapse", exact: true }).click();
        const more = list.getByRole("button", { name: "Show more", exact: true });
        // Let native intersection delivery and the following render settle before
        // asserting; a transient compact render is the bug, not a pass.
        await page.evaluate(async () => {
          for (let frame = 0; frame < 3; frame++) {
            await new Promise(requestAnimationFrame);
          }
        });
        await captureSidebarUiProof(suite, page, "flat-list-after-collapse.png");
        expect(await shown()).toBe(30);

        await more.click();
        await expect.poll(shown).toBe(45);
        await scrollToEnd();
        await expect.poll(shown).toBe(60);
      },
    );
  });
});

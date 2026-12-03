import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { captureSidebarUiProof } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({ name: "The flat sidebar Other list continues on scroll" });

suite.define(() => {
  it.each(["updated", "people"])(
    "keeps Collapse still, then continues on a new scroll with a catalog below the list (%s)",
    async (sort) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 700 }, locale: "en-US" },
        async ({ page }) => {
          const sessions = Array.from({ length: 100 }, (_, index) => ({
            key: "agent:main:dashboard:flat-" + index,
            kind: "direct",
            label: "Conversation " + (index + 1),
            updatedAt: 1000 - index,
          }));
          await installMockGateway(page, {
            sessions,
            sessionKey: sessions[0]!.key,
            featureMethods: ["sessions.catalog.list"],
            methodResponses: {
              "sessions.catalog.list": {
                catalogs: [
                  {
                    id: "openclaw",
                    label: "OpenClaw Sessions",
                    capabilities: { continueSession: true, archive: false },
                    requiresFreshList: true,
                    hosts: [],
                    error: { code: "UNAVAILABLE", message: "Catalog unavailable" },
                  },
                ],
              },
            },
          });
          await page.addInitScript((value) => {
            localStorage.setItem("openclaw:sidebar:sessions:grouping", "none");
            localStorage.setItem("openclaw:sidebar:sessions:sort-mode", value);
          }, sort);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessions[0]!.key));
          const list = page.locator('[data-session-section="ungrouped"]');
          const catalog = page.locator('[data-session-section="catalog:openclaw"]');
          const body = page.locator(".sidebar-shell__body");
          const shown = async () =>
            Number(
              await list
                .locator(".sidebar-session-window > [aria-setsize]")
                .first()
                .getAttribute("aria-setsize"),
            );
          await expect.poll(shown).toBe(30);
          await catalog.getByRole("button", { name: "Retry", exact: true }).waitFor();
          await body.hover({ position: { x: 60, y: 300 } });

          const scrollToEnd = () => page.mouse.wheel(0, 5_000);
          for (const count of [45, 60, 75, 90, 100]) {
            await scrollToEnd();
            await expect.poll(shown).toBe(count);
          }
          await list.getByRole("button", { name: "Collapse", exact: true }).click();
          // Let browser layout callbacks settle; a transient compact render is
          // the bug, not a pass.
          await page.evaluate(async () => {
            for (let frame = 0; frame < 3; frame++) {
              await new Promise(requestAnimationFrame);
            }
          });
          await captureSidebarUiProof(suite, page, "flat-list-after-collapse.png");
          expect(await shown()).toBe(30);

          // Move away from the boundary, then reach it again without using Show more.
          await body.hover({ position: { x: 60, y: 300 } });
          const scrollTop = () => body.evaluate((element) => element.scrollTop);
          const afterCollapse = await scrollTop();
          await page.mouse.wheel(0, -300);
          await expect.poll(scrollTop).toBeLessThan(afterCollapse);
          await scrollToEnd();
          await expect.poll(shown).toBe(45);
          await scrollToEnd();
          await expect.poll(shown).toBe(60);
        },
      );
    },
  );
});

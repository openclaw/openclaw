import { expect as browserExpect, type Locator } from "playwright/test";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sessions hub tabs" });
const routes = ["Sessions", "Projects", "Worktrees"] as const;
const phone = { width: 390, height: 844 };
const viewports = [
  phone,
  { width: 820, height: 1180 },
  { width: 1180, height: 820 },
  { width: 1440, height: 900 },
];

function docsFollowSelectedTab(docs: Locator) {
  return docs.evaluate((link) => {
    const tab = link.closest(".sessions-hub-header")!.querySelector('[aria-selected="true"]')!;
    return Boolean(tab.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
}

suite.define(() => {
  it.each(viewports)(
    "paints selection and keyboard focus independently at $width px",
    async (viewport) => {
      const touch = viewport.width !== 1440;
      await suite.withPage({ viewport, isMobile: touch, hasTouch: touch }, async ({ page }) => {
        await installMockGateway(page);
        await page.goto(suite.server.baseUrl + "sessions");
        const header = page.locator(".sessions-hub-header");
        const active = () => header.getByRole("tab", { selected: true });
        await browserExpect(active()).toHaveText(routes[0]);
        await page.locator("body").click({ position: { x: 1, y: 1 } });
        for (let step = 0; step < 45; step++) {
          await page.keyboard.press("Tab");
          if (await active().evaluate((tab) => tab === document.activeElement)) {
            break;
          }
        }

        for (const [index, route] of routes.entries()) {
          const selected = active();
          await browserExpect(selected).toHaveText(route);
          await browserExpect(selected).toBeFocused();
          const focused = await selected.evaluate((tab) => {
            const css = getComputedStyle(tab);
            const underline = getComputedStyle(tab, "::after");
            return {
              focusVisible: tab.matches(":focus-visible"),
              outline: css.outlineStyle,
              outlineWidth: Number.parseFloat(css.outlineWidth),
              underlineHeight: underline.height,
              underlineColor: underline.backgroundColor,
            };
          });
          expect(focused.focusVisible).toBe(true);
          expect(focused.outline).not.toBe("none");
          expect(focused.outlineWidth).toBeGreaterThanOrEqual(2);
          expect(focused.underlineHeight).toBe("2px");
          expect(focused.underlineColor).not.toBe("rgba(0, 0, 0, 0)");

          const docs = header.getByRole("link", { name: "Learn more" });
          if (route !== "Sessions") {
            expect(await docsFollowSelectedTab(docs)).toBe(viewport.width === phone.width);
          }

          await page.keyboard.press("Tab");
          if (route !== "Sessions" && viewport.width === phone.width) {
            await browserExpect(docs).toBeFocused();
          }
          await browserExpect(selected).not.toBeFocused();
          await expect
            .poll(() => selected.evaluate((tab) => getComputedStyle(tab).outlineStyle))
            .toBe("none");
          await page.keyboard.press("Shift+Tab");
          await browserExpect(selected).toBeFocused();

          const next = routes[(index + 1) % routes.length]!;
          await page.keyboard.press("ArrowRight");
          await browserExpect(header.getByRole("tab", { name: next })).toBeFocused();
          await browserExpect(selected).toHaveText(route);
          await page.keyboard.press(index % 2 === 0 ? "Enter" : "Space");
          await browserExpect(page).toHaveURL(new RegExp("/" + next.toLowerCase() + "$"));
          await browserExpect(active()).toHaveText(next);
        }
      });
    },
  );

  it("holds the phone tab, label and underline guides while switching hub pages", async () => {
    await suite.withPage({ viewport: phone, isMobile: true, hasTouch: true }, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "sessions");
      const header = page.locator(".sessions-hub-header");
      const tablist = header.getByRole("tablist");
      const readGuides = () =>
        tablist.evaluate((list) =>
          Array.from(list.querySelectorAll("[role=tab]"), (tab) => {
            const box = tab.getBoundingClientRect();
            const label = new Range();
            label.selectNodeContents(tab);
            const text = label.getBoundingClientRect();
            return {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              textX: text.x,
              textY: text.y,
            };
          }),
        );
      const selected = () => tablist.getByRole("tab", { selected: true });
      const underlineY = () =>
        selected().evaluate((tab) => {
          const line = getComputedStyle(tab, "::after");
          return (
            tab.getBoundingClientRect().bottom -
            Number.parseFloat(line.bottom) -
            Number.parseFloat(line.height)
          );
        });
      await browserExpect(selected()).toHaveText(routes[0]);
      await page.evaluate(() => document.fonts.ready);
      const guides = await readGuides();
      const lineY = await underlineY();
      expect(guides).toHaveLength(routes.length);
      for (const guide of guides) {
        expect(guide.width).toBeGreaterThanOrEqual(44);
        expect(guide.height).toBeGreaterThanOrEqual(44);
      }
      for (const route of [...routes.slice(1), routes[0]]) {
        await tablist.getByRole("tab", { name: route }).tap();
        await browserExpect(page).toHaveURL(new RegExp("/" + route.toLowerCase() + "$"));
        await browserExpect(selected()).toHaveText(route);
        expect(await readGuides()).toEqual(guides);
        expect(await underlineY()).toBe(lineY);
        if (route !== "Sessions") {
          const docs = header.getByRole("link", { name: "Learn more" });
          await browserExpect(docs).toBeVisible();
          expect((await docs.boundingBox())!.y).toBeGreaterThan(lineY);
        }
        if (route === "Projects") {
          const register = header.getByRole("button", { name: "Register project" });
          await browserExpect(register).toBeVisible();
          expect((await register.boundingBox())!.y).toBeGreaterThan(lineY);
          await register.tap();
          await browserExpect(
            page.getByRole("menuitem", { name: "Browse folders on this computer" }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
        }
      }

      const projectsTab = tablist.getByRole("tab", { name: "Projects" });
      await projectsTab.tap();
      await browserExpect(projectsTab).toHaveAttribute("aria-selected", "true");
      const docs = header.getByRole("link", { name: "Learn more" });
      await projectsTab.focus();
      await page.keyboard.press("Tab");
      await browserExpect(docs).toBeFocused();
      for (const size of [viewports[1]!, phone]) {
        await page.setViewportSize(size);
        await expect
          .poll(async () => (await docs.boundingBox())!.y > (await projectsTab.boundingBox())!.y)
          .toBe(size.width === phone.width);
        await expect.poll(() => docsFollowSelectedTab(docs)).toBe(size.width === phone.width);
        await browserExpect(docs).toBeFocused();
      }
    });
  });
});

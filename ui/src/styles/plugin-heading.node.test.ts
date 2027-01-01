import { expect, it } from "vitest";
import { readStyles, styleDocument, styleFixture } from "./style-fixture.test-support.ts";

const fixture = styleFixture("plugin-heading-");
const css = readStyles("styles/base", "components/solid/overlay", "styles/plugins");

fixture.describe("Plugin filter", () => {
  it.each([
    ["Capabilities", "Match all selected"],
    ["Fonctionnalités", "Correspond à tous les critères sélectionnés"],
    ["Funzionalità", "Corrisponde a tutte le funzionalità selezionate"],
  ])("shows the entire %s heading and its match rule", async (label, rule) => {
    const page = await fixture.page({ viewport: { width: 360, height: 630 } });
    try {
      await page.setContent(
        styleDocument(
          css,
          `
        <div class="plugin-filter-menu" style="width: 304px">
          <div class="oc-menu-heading">
            <span class="oc-menu-heading__label">${label}</span>
            <span class="oc-menu-heading__value">${rule}</span>
          </div>
        </div>`,
        ),
      );
      const clipped = await page
        .locator(".oc-menu-heading")
        .evaluate((el) => [el, ...el.children].some((node) => node.scrollWidth > node.clientWidth));
      expect(clipped).toBe(false);
      await page.locator(".plugin-filter-menu").evaluate((el) => (el.style.width = "190px"));
      expect(
        await page.locator(".oc-menu-heading").evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    } finally {
      await page.close();
    }
  });
});

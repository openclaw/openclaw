import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  createControlUiMockBootstrapConfig,
  installMockGateway,
  waitForControlUiSettingsTakeover,
} from "../test-helpers/control-ui-e2e.ts";
import { polledAttribute, polledStyle, polledText } from "./chat-presentation.test-support.ts";
import { computedStyles, configSnapshot } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expectStyles } from "./style-contract.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Appearance control layout",
  startServerBeforeBrowser: true,
});

async function openAppearance(page: Page) {
  const config = { ui: { prefs: { accent: "#c3cfdb", theme: "claw" } } };
  await installMockGateway(page, {
    methodResponses: {
      "config.get": configSnapshot(config, "appearance-layout", true),
    },
  });
  await page.route("**/control-ui-config.json", (route) =>
    route.fulfill({
      json: { ...createControlUiMockBootstrapConfig(), seamColor: "#123456" },
    }),
  );
  await page.goto(`${suite.server.baseUrl}settings/appearance`);
  await waitForControlUiSettingsTakeover(page);
}

async function readAccentLayout(page: Page) {
  return page.locator("#settings-appearance-accent").evaluate((wrapper) => {
    const box = (element: Element) => element.getBoundingClientRect();
    const row = box(wrapper.querySelector(".settings-row") ?? wrapper);
    const label = [".settings-row__title", "#settings-accent-status"].map((selector) =>
      box(wrapper.querySelector(selector) as Element),
    );
    const swatches = Array.from(wrapper.querySelectorAll(".settings-accent-swatch"), box);
    const active = box(wrapper.querySelector(".settings-accent-swatch--active") as Element);
    const overlaps = (a: DOMRect, b: DOMRect) =>
      a.left < b.right - 0.5 &&
      a.right > b.left + 0.5 &&
      a.top < b.bottom - 0.5 &&
      a.bottom > b.top + 0.5;
    return {
      count: swatches.length,
      outsideRow: swatches.filter((s) => s.left < row.left - 0.5 || s.right > row.right + 0.5)
        .length,
      overlapsLabel: swatches.filter((s) => label.some((l) => overlaps(s, l))).length,
      overlapsSwatch: swatches.filter((s, i) => swatches.some((o, j) => i !== j && overlaps(s, o)))
        .length,
      activeInsideRow: active.left >= row.left - 0.5 && active.right <= row.right + 0.5,
      columns: new Set(swatches.map((s) => Math.round(s.left))).size,
      rows: new Set(swatches.map((s) => Math.round(s.top / 10))).size,
    };
  });
}

suite.define(() => {
  it("keeps accent and theme controls accessible across responsive layouts", async () => {
    await suite.withPage(
      { colorScheme: "dark", locale: "en-US", viewport: { height: 1000, width: 1440 } },
      async ({ page }) => {
        await openAppearance(page);

        const headingNodes = page
          .locator(".settings-page > .settings-section > .settings-section__header")
          .locator(":scope > .settings-section__heading");
        const headings = (await headingNodes.allTextContents()).map((heading) => heading.trim());
        const themeIndex = headings.indexOf("Theme");
        expect(headings.slice(themeIndex, themeIndex + 3)).toEqual([
          "Theme",
          "Language and text",
          "Chat",
        ]);

        const accent = page.locator("#settings-appearance-accent");
        const customPicker = accent.locator("[data-accent-custom]");
        const customSwatch = accent.locator(".settings-accent-swatch--custom");
        await polledAttribute(customPicker, "aria-describedby").toBe("settings-accent-status");
        await polledText(accent.locator("#settings-accent-status")).toContain("Custom color");
        await accent.locator('[data-accent-preset="slate"]').focus();
        await page.keyboard.press("Tab");
        await expect
          .poll(() => customPicker.evaluate((element) => element.matches(":focus-visible")))
          .toBe(true);
        await expect
          .poll(() => computedStyles(customSwatch, ["outline-offset", "outline-width"]))
          .toEqual({ "outline-offset": "4px", "outline-width": "2px" });
        await expectStyles(customSwatch, { "box-shadow": expect.not.stringMatching(/^none$/) });

        const grid = page.locator("#settings-appearance-theme .settings-theme-grid");
        const readLayout = () =>
          grid.evaluate((element) => {
            const cards = Array.from(element.children, (card) =>
              (card as HTMLElement).getBoundingClientRect(),
            );
            return {
              columns: new Set(cards.map((card) => Math.round(card.left))).size,
              minWidth: Math.min(...cards.map((card) => card.width)),
            };
          });
        for (const [width, expectedColumns] of [
          [1440, 6],
          [390, 3],
          [320, 2],
        ] as const) {
          await page.setViewportSize({ height: 1000, width });
          await expect.poll(async () => (await readLayout()).columns).toBe(expectedColumns);
          const layout = await readLayout();
          expect(layout.columns).toBe(expectedColumns);
          expect(layout.minWidth).toBeGreaterThanOrEqual(96);
        }

        const colorMode = page.locator(".settings-row").filter({
          has: page.locator(".settings-row__title", { hasText: "Color mode" }),
        });
        for (const [width, direction] of [
          [640, "column"],
          [641, "row"],
        ] as const) {
          await page.setViewportSize({ height: 1000, width });
          await polledStyle(colorMode, "flexDirection").toBe(direction);
        }
      },
    );
  });

  it("keeps accent swatches inside a narrow card at every responsive width", async () => {
    await suite.withPage(
      { colorScheme: "dark", locale: "en-US", viewport: { height: 1000, width: 1440 } },
      async ({ page }) => {
        await openAppearance(page);
        const squeeze = await page.addStyleTag({
          content: "#settings-appearance-accent { max-width: 310px; }",
        });
        for (const width of [1440, 769, 768, 750, 641]) {
          await page.setViewportSize({ height: 1000, width });
          await expect
            .poll(() => readAccentLayout(page), { message: `310px card, ${width}px window` })
            .toMatchObject({
              count: 11,
              outsideRow: 0,
              overlapsLabel: 0,
              overlapsSwatch: 0,
              activeInsideRow: true,
            });
        }

        await squeeze.evaluate((element) => element.remove());
        await page.setViewportSize({ height: 1000, width: 1440 });
        await expect.poll(async () => (await readAccentLayout(page)).rows).toBe(1);
        await page.setViewportSize({ height: 1000, width: 390 });
        await expect
          .poll(() => readAccentLayout(page))
          .toMatchObject({ columns: 6, rows: 2, outsideRow: 0, overlapsLabel: 0 });
      },
    );
  });
});

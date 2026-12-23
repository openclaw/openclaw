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

suite.define(() => {
  it("keeps accent and theme controls accessible across responsive layouts", async () => {
    await suite.withPage(
      { colorScheme: "dark", locale: "en-US", viewport: { height: 1000, width: 1440 } },
      async ({ page }) => {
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

  it("keeps the Icon previews label readable in a narrow card", async () => {
    await suite.withPage(
      { colorScheme: "dark", locale: "en-US", viewport: { height: 1000, width: 1440 } },
      async ({ page }) => {
        const config = { ui: { prefs: { accent: "#c3cfdb", theme: "claw" } } };
        await installMockGateway(page, {
          methodResponses: {
            "config.get": configSnapshot(config, "icon-previews-layout", true),
          },
        });
        await page.route("**/control-ui-config.json", (route) =>
          route.fulfill({
            json: { ...createControlUiMockBootstrapConfig(), seamColor: "#123456" },
          }),
        );
        await page.goto(`${suite.server.baseUrl}settings/appearance`);
        await waitForControlUiSettingsTakeover(page);

        const row = page.locator(".settings-tab-icon__previews");
        const readLayout = () =>
          row.evaluate((element) => {
            const title = element.querySelector(".settings-row__title") as HTMLElement;
            const range = document.createRange();
            range.selectNodeContents(title);
            const lineTops = new Set(
              Array.from(range.getClientRects(), (rect) => Math.round(rect.top)),
            );
            const rowBox = element.getBoundingClientRect();
            const controlBox = element
              .querySelector(".settings-row__control")!
              .getBoundingClientRect();
            return {
              titleLines: lineTops.size,
              titleWidthAtLeast64: title.getBoundingClientRect().width >= 64,
              controlInsideRow:
                controlBox.left >= rowBox.left - 0.5 && controlBox.right <= rowBox.right + 0.5,
            };
          });

        const squeeze = await page.addStyleTag({
          content:
            "html body .settings-tab-icon__previews { width: 310px !important; max-width: 310px !important; }",
        });
        for (const width of [1440, 900, 769, 641]) {
          await page.setViewportSize({ height: 1000, width });
          await expect
            .poll(() => readLayout(), { message: `310px card, ${width}px window` })
            .toEqual({ titleLines: 1, titleWidthAtLeast64: true, controlInsideRow: true });
        }

        await squeeze.evaluate((element) => element.remove());
        await page.setViewportSize({ height: 1000, width: 1440 });
        await expect
          .poll(() => readLayout())
          .toEqual({ titleLines: 1, titleWidthAtLeast64: true, controlInsideRow: true });
        await expect
          .poll(() =>
            row.evaluate((element) => {
              const title = element.querySelector(".settings-row__title")!.getBoundingClientRect();
              const control = element
                .querySelector(".settings-row__control")!
                .getBoundingClientRect();
              return control.left >= title.right;
            }),
          )
          .toBe(true);
      },
    );
  });
});

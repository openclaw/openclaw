import { expect } from "playwright/test";
import { it } from "vitest";
import type { WebSearchStatusResult } from "../../../packages/gateway-protocol/src/schema/web-search.ts";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  createNativeEmbedLayoutMethodResponses,
  createNativeEmbedWebSearchStatus,
} from "./native-embed-fixtures.test-support.ts";
import { installNativeEmbed } from "./native-nav.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Search settings layout" });
suite.define(() => {
  it.each(["web", "embedded"] as const)(
    "aligns both edges of the model and agent fields on a %s phone",
    async (surface) => {
      await suite.withPage(
        { viewport: { width: 390, height: 844 }, hasTouch: true },
        async ({ page }) => {
          if (surface === "embedded") {
            await installNativeEmbed(page, { platform: "ios", formFactor: "phone" });
          }
          const methodResponses = createNativeEmbedLayoutMethodResponses();
          await installMockGateway(page, { methodResponses });
          await page.goto(new URL("settings/search", suite.server.baseUrl).href);
          const agent = page.getByRole("combobox", { name: "Agent", exact: true });
          const model = page.locator("openclaw-search-page .model-picker .picker-select__trigger");
          await expect(agent).toBeVisible();
          await expect(model).toContainText("Agent default");
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const agentBox = (await agent.boundingBox())!;
          const modelBox = (await model.boundingBox())!;
          expect(modelBox.x).toBeCloseTo(agentBox.x, 0);
          expect(modelBox.x + modelBox.width).toBeCloseTo(agentBox.x + agentBox.width, 0);
          await model.tap({ position: { x: modelBox.width - 10, y: modelBox.height / 2 } });
          const choices = page.getByRole("listbox");
          await expect(choices).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(choices).not.toBeVisible();
          await expect(model).toBeFocused();
        },
      );
    },
  );

  it.each([1280, 390])("keeps a long Test provider label in its button at %i px", async (width) => {
    const phone = width === 390;
    await suite.withPage(
      { viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone },
      async ({ page }) => {
        const label = "W".repeat(200);
        const status = createNativeEmbedWebSearchStatus(label);
        const id = status.route.provider;
        await installMockGateway(page, {
          methodResponses: {
            "config.get": sourceConfigSnapshot({ tools: { web: { search: { provider: id } } } }),
            "webSearch.status": {
              ...status,
              provider: id,
              testProvider: { id, label },
            } satisfies WebSearchStatusResult,
          },
        });
        await page.goto(new URL("settings/search", suite.server.baseUrl).href);
        await page.getByRole("textbox", { name: "Search query" }).fill("Search layout test");
        const button = page.getByRole("button", { name: `Test ${label}`, exact: true });
        await expect(button).toBeEnabled();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const contained = await button.evaluate((element) => {
          const control = element.parentElement?.getBoundingClientRect();
          if (!control) {
            throw new Error("Expected a Search Health control slot");
          }
          const bounds = element.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const text = range.getBoundingClientRect();
          return {
            buttonInControl: bounds.left >= control.left - 1 && bounds.right <= control.right + 1,
            textInButton:
              text.left >= bounds.left - 1 &&
              text.right <= bounds.right + 1 &&
              text.top >= bounds.top - 1 &&
              text.bottom <= bounds.bottom + 1,
          };
        });
        expect(contained).toEqual({ buttonInControl: true, textInButton: true });
      },
    );
  });
});

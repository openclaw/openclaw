import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import { createChatFlowE2eSuite, installMockGateway } from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

const models = [
  { id: "claude-opus", name: "Claude Opus", provider: "anthropic" },
  ...Array.from({ length: 12 }, (_, index) => ({
    id: `gpt-${index}`,
    name: `GPT ${index}`,
    provider: "openai",
  })),
];

// WebKit on iOS does not focus a tapped button; focus moves to the nearest
// focusable ancestor, which is the tabindex=-1 main region of the app shell.
const iosButtonFocus = `document.addEventListener("mousedown", (event) => {
  const button = event.target instanceof Element ? event.target.closest("button") : null;
  if (!button) return;
  event.preventDefault();
  let element = button.parentElement;
  while (element && !element.hasAttribute("tabindex")) element = element.parentElement;
  element?.focus();
}, true);`;

const touch = { hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } };

// Opens the composer model picker by touch and waits for the OpenAI provider toggle.
async function openPickerByTouch(page: Page) {
  await installMockGateway(page, {
    agentModel: "anthropic/claude-opus",
    models,
    methodResponses: { "models.list": { models } },
  });
  await page.goto(`${suite.server.baseUrl}chat`);
  const picker = page.locator(".agent-chat__input .chat-controls__model-picker").first();
  const trigger = picker.locator("[data-chat-model-select]");
  await page.getByRole("textbox", { name: "Chat composer", exact: true }).tap();
  await trigger.waitFor({ state: "visible" });
  await expect.poll(() => trigger.getAttribute("aria-disabled")).toBe("false");
  await waitForLayoutSettled(page, ".agent-chat__input [data-chat-model-select]");
  await trigger.tap();
  const toggle = picker.locator('[data-chat-model-provider-toggle="openai"]');
  await toggle.waitFor({ state: "visible" });
  await picker.locator(".chat-picker-overlay").evaluate(async (sheet) => {
    await Promise.all(sheet.getAnimations().map((animation) => animation.finished));
  });
  return { picker, toggle };
}

suite.define(() => {
  it("opens without linking the sheet to its summary, which hangs iOS Safari", async () => {
    await suite.withPage(touch, async ({ page }) => {
      await page.addInitScript(() => {
        document.addEventListener(
          "beforetoggle",
          (event) => {
            const sheet = event.target;
            if (sheet instanceof HTMLElement && sheet.matches(".chat-picker-overlay")) {
              sheet.dataset.testSource = event.source === null ? "none" : event.source.localName;
            }
          },
          true,
        );
      });
      const { picker } = await openPickerByTouch(page);
      const sheet = picker.locator(".chat-picker-overlay");
      expect(await sheet.getAttribute("data-test-source")).toBe("none");
      const search = picker.locator("[data-chat-model-search]");
      expect(await search.evaluate((element) => document.activeElement === element)).toBe(true);
    });
  });
  it("selects a provider on touch when the tapped button does not take focus", async () => {
    await suite.withPage(touch, async ({ page }) => {
      await page.addInitScript({ content: iosButtonFocus });
      const { picker, toggle } = await openPickerByTouch(page);
      expect(await toggle.getAttribute("aria-selected")).toBe("false");
      await toggle.tap();
      expect(await toggle.evaluate((element) => document.activeElement === element)).toBe(false);
      await expect.poll(() => toggle.getAttribute("aria-selected")).toBe("true");
      expect(await picker.getAttribute("open")).not.toBeNull();
    });
  });
});

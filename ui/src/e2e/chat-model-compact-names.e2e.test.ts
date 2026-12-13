import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { revealChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI compact model names" });

suite.define(() => {
  it("shows a compact name in the composer chip and full names inside the picker", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        agentModel: "openai/gpt-6.2-astra",
        historyMessages: [],
        models: [
          { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai" },
          { id: "gpt-6.2-astra-healthcare", name: "GPT-6.2 Astra Healthcare", provider: "openai" },
          { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "openai" },
          { id: "gpt-5.5", name: "GPT-5.5", provider: "openai" },
          { id: "gpt-5.4-pro", name: "GPT-5.4 Pro", provider: "openai" },
          { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
          { id: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "anthropic" },
          { id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5", provider: "clawrouter" },
        ],
        sessionInfo: { model: "gpt-6.2-astra", modelProvider: "openai" },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__input").first();
      const picker = composer.locator(".chat-controls__model-picker");
      const trigger = picker.locator("[data-chat-model-select]");
      const label = trigger.locator(".chat-controls__inline-select-label");
      await expect.poll(() => label.textContent()).toMatch(/Astra/u);
      const chip = await takeControlUiScreenshotFrame(page, composer, [trigger], {
        animations: "disabled",
        elements: [composer],
      });
      await writeFile(`${suite.artifactDir}/composer.png`, chip.elements[0]!.png);
      const triggerText = await label.textContent();
      const triggerName = await trigger.getAttribute("aria-label");

      await trigger.click();
      const menu = picker.locator(".chat-controls__model-menu:visible");
      const astra = await revealChatModelOption(picker, "openai/gpt-6.2-astra");
      const healthcare = await revealChatModelOption(picker, "openai/gpt-6.2-astra-healthcare");
      const sol = await revealChatModelOption(picker, "openai/gpt-6.2-sol");
      const openai = await takeControlUiScreenshotFrame(page, composer, [astra, sol], {
        animations: "disabled",
        elements: [menu],
      });
      await writeFile(`${suite.artifactDir}/picker-openai.png`, openai.elements[0]!.png);
      const name = (row: typeof astra) =>
        row.locator(".chat-controls__model-option-name").textContent();
      const openaiNames = await Promise.all([astra, healthcare, sol].map((row) => name(row)));
      const astraName = await astra.getAttribute("aria-label");
      const versionOnly = await name(await revealChatModelOption(picker, "openai/gpt-5.5"));
      const tierOnly = await name(await revealChatModelOption(picker, "openai/gpt-5.4-pro"));

      const opus = await revealChatModelOption(picker, "anthropic/claude-opus-5-5");
      const fable = await revealChatModelOption(picker, "anthropic/claude-fable-5-2");
      const anthropicNames = await Promise.all([opus, fable].map((row) => name(row)));
      const anthropic = await takeControlUiScreenshotFrame(page, composer, [opus, fable], {
        animations: "disabled",
        elements: [menu],
      });
      await writeFile(`${suite.artifactDir}/picker-anthropic.png`, anthropic.elements[0]!.png);
      const routed = await revealChatModelOption(picker, "clawrouter/anthropic/claude-opus-5-5");
      const routedName = await name(routed);
      const router = await takeControlUiScreenshotFrame(page, composer, [routed], {
        animations: "disabled",
        elements: [menu],
      });
      await writeFile(`${suite.artifactDir}/picker-router.png`, router.elements[0]!.png);

      const search = picker.locator("[data-chat-model-search]");
      await search.fill("claude opus 5.5");
      await expect.poll(() => routed.isVisible()).toBe(true);
      await search.fill("gpt-6.2 sol");
      await sol.waitFor({ state: "visible" });
      await sol.click();
      const patch = await gateway.waitForRequest("sessions.patch");
      await expect.poll(() => label.textContent()).toBe("6.2 Sol");
      expect(await trigger.getAttribute("aria-label")).toContain("GPT-6.2 Sol");

      // The router's mark does not name the maker, but the model id does.
      await trigger.click();
      await search.fill("claude opus 5.5");
      await routed.waitFor({ state: "visible" });
      await routed.click();
      await gateway.waitForRequest("sessions.patch", {
        match: { model: "clawrouter/anthropic/claude-opus-5-5" },
      });
      await expect.poll(() => label.textContent()).toBe("Opus 5.5");
      const routedChip = await takeControlUiScreenshotFrame(page, composer, [trigger], {
        animations: "disabled",
        elements: [composer],
      });
      await writeFile(`${suite.artifactDir}/composer-router.png`, routedChip.elements[0]!.png);

      expect(triggerText).toBe("6.2 Astra");
      expect(triggerName).toContain("GPT-6.2 Astra");
      expect(openaiNames).toEqual(["GPT-6.2 Astra", "GPT-6.2 Astra Healthcare", "GPT-6.2 Sol"]);
      expect(astraName).toBe("GPT-6.2 Astra");
      expect([versionOnly, tierOnly]).toEqual(["GPT-5.5", "GPT-5.4 Pro"]);
      // The group heading already names the provider, so rows drop the "· provider" detail.
      expect(anthropicNames).toEqual(["Claude Opus 5.5", "Claude Fable 5.2"]);
      expect(routedName).toBe("Claude Opus 5.5");
      expect(patch.params).toMatchObject({ model: "openai/gpt-6.2-sol" });
      expect(await trigger.getAttribute("aria-label")).toContain("Claude Opus 5.5");
    });
  });
});

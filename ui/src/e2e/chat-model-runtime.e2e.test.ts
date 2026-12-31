import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker } from "../test-helpers/select-picker-e2e.ts";
import { modelPicker, runtimeModel } from "./chat-runtime-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Model runtime selection" });

suite.define(() => {
  it.each([
    { source: "model", id: "openclaw" },
    { source: "provider", id: "codex" },
    { source: "session", id: "codex" },
  ] as const)("leaves the active $source runtime and model alone", async ({ source, id }) => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        agentModel: "openai/atlas",
        models: [
          runtimeModel("atlas", "openai", "Atlas", [], {
            agentRuntime:
              source === "session" ? { id: "openclaw", source: "model" } : { id, source },
          }),
          runtimeModel("atlas-plus", "openai", "Atlas Plus", ["agentsapi"]),
        ],
        sessions: [
          {
            key: "agent:main:main",
            sessionId: "picker-test",
            model: "atlas",
            modelProvider: "openai",
            agentRuntime: { id, source },
          },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const { picker } = modelPicker(page);
      await openChatModelPicker(picker);
      const active = picker.locator('.chat-controls__runtime-option[aria-pressed="true"]');
      expect(await active.getAttribute("data-chat-model-runtime")).toBe(id);
      await active.click();
      await active.press("Enter");
      await active.press("Space");
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      expect(await active.getAttribute("data-chat-model-runtime")).toBe(id);
      await picker.locator('[data-chat-model-option][aria-selected="true"]').click();
      await expect.poll(() => picker.getAttribute("open")).toBeNull();
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
    });
  });

  it("shows each runtime's own name and context budget", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const model = runtimeModel("gpt-5.6-sol", "openai", "GPT-5.6 Sol", [], {
        contextWindow: 1_000_000,
        runtimeChoices: [
          {
            agentRuntime: { id: "codex", source: "model" },
            available: true,
            contextWindow: 200_000,
          },
        ],
      });
      const gateway = await installMockGateway(page, {
        agentModel: "openai/gpt-5.6-sol",
        models: [model],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const { picker, runtime } = modelPicker(page);
      await openChatModelPicker(picker);
      for (const [id, name, context] of [
        ["codex", "GPT-5.6 Sol codex", "200k"],
        ["openclaw", "GPT-5.6 Sol", "1M"],
      ] as const) {
        const option = runtime(id);
        const selected = picker.locator(
          `.chat-controls__runtime-option[data-chat-model-runtime="${id}"]`,
        );
        await selected.click();
        await option.waitFor({ state: "visible" });
        expect(await option.locator(".chat-controls__model-option-name").textContent()).toBe(name);
        expect(await option.textContent()).toContain(context);
        await expect.poll(() => selected.getAttribute("aria-pressed")).toBe("true");
        await selected.click();
        expect(await option.getAttribute("aria-label")).toContain(
          id === "codex" ? "Codex" : "OpenClaw",
        );
      }
      expect(
        (await gateway.getRequests("sessions.patch")).map(({ params }) => params),
      ).toMatchObject([{ agentRuntime: "codex" }, { agentRuntime: null }]);
    });
  });
});

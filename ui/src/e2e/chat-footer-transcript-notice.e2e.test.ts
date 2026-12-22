import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Reply footer with a transcript notice" });

suite.define(() => {
  it("names the answering model when a notice is saved after the reply", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
      async ({ page }) => {
        const now = Date.now();
        const sessionKey = "agent:main:dashboard:footer-notice";
        const historyMessages = [
          { role: "user", content: "Check the disk usage.", timestamp: now - 90_000 },
          {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            stopReason: "stop",
            usage: {
              input: 1_200,
              output: 340,
              contextUsage: { state: "available", promptTokens: 120_000, totalTokens: 120_340 },
            },
            content: [{ type: "text", text: "Disk usage is back under the limit." }],
            timestamp: now - 80_000,
          },
          {
            role: "assistant",
            api: "openclaw-transcript",
            provider: "openclaw",
            model: "delivery-mirror",
            stopReason: "stop",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            content: [{ type: "text", text: "💾 Learned: updated `disk-cleanup`." }],
            timestamp: now - 70_000,
          },
        ];
        await installMockGateway(page, { sessionKey, assistantName: "Harbor", historyMessages });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const thread = page.locator(".chat-thread");
        await thread.getByText("Learned:", { exact: false }).waitFor();
        const group = thread.locator(".chat-group.assistant").last();
        await group.locator(".chat-text").first().hover();
        const summary = group.locator(".msg-meta__summary");
        await summary.focus();
        await page.keyboard.press("Enter");
        const details = group.locator(".msg-meta__details");
        const model = details.locator(".msg-meta__model");
        await model.waitFor();
        const frame = await takeControlUiScreenshotFrame(page, thread, [details], {
          elements: [details],
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "reply-footer.png"), frame.png);
        await expect.poll(() => model.textContent()).toBe("claude-opus-5-5");
      },
    );
  });
});

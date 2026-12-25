import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Idle compaction sizes" });

suite.define(() => {
  it("shows the recorded sizes of an idle return with a notice in between", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
      async ({ page }) => {
        const now = Date.now();
        const sessionKey = "agent:main:dashboard:idle-sizes";
        const model = { provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop" };
        const prompt = (promptTokens: number) => ({
          usage: { input: 2, contextUsage: { state: "available", promptTokens } },
        });
        const historyMessages = [
          { role: "user", content: "Check the disk usage.", timestamp: now - 90_000 },
          {
            role: "assistant",
            ...model,
            ...prompt(271_090),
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
          { role: "user", content: "Back after the weekend.", timestamp: now - 20_000 },
          {
            role: "assistant",
            ...model,
            ...prompt(77_938),
            content: [{ type: "text", text: "Welcome back." }],
            timestamp: now - 10_000,
            __openclaw: {
              contextHandoff: { omitted: 221, idle: true, promptTokensBefore: 271_090 },
            },
          },
        ];
        await installMockGateway(page, { sessionKey, assistantName: "Harbor", historyMessages });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const thread = page.locator(".chat-thread");
        await thread.getByText("Welcome back.", { exact: true }).waitFor();
        const divider = thread.getByText(/^Idle compacted/);
        await divider.waitFor();
        const frame = await takeControlUiScreenshotFrame(page, thread, [divider], {
          elements: [divider],
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "idle-compacted.png"), frame.png);
        await expect
          .poll(() => divider.textContent())
          .toMatch(/^Idle compacted · 271\.1k → 77\.9k tokens$/i);
      },
    );
  });

  it("shows a prepared summary applied on return outside the collapsed tool activity", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
      async ({ page }) => {
        const now = Date.now();
        const sessionKey = "agent:main:dashboard:idle-summary";
        const model = { provider: "anthropic", model: "claude-opus-5-5" };
        const run = { runId: "return-run" };
        const historyMessages = [
          { role: "user", content: "Check the disk usage.", timestamp: now - 90_000 },
          {
            role: "assistant",
            ...model,
            stopReason: "stop",
            content: [{ type: "text", text: "Disk usage is back under the limit." }],
            timestamp: now - 80_000,
          },
          { role: "user", content: "Back after the weekend.", timestamp: now - 20_000 },
          {
            role: "system",
            content: [{ type: "text", text: "Compaction" }],
            timestamp: now - 19_000,
            __openclaw: {
              kind: "compaction",
              id: "idle-summary",
              itemId: "idle-summary",
              ...run,
              tokensBefore: 263_291,
              tokensAfter: 55_188,
              idle: true,
            },
          },
          {
            role: "assistant",
            ...model,
            stopReason: "toolUse",
            content: [
              { type: "toolCall", id: "df", name: "exec", arguments: { command: "df -h" } },
            ],
            timestamp: now - 18_000,
            __openclaw: run,
          },
          {
            role: "toolResult",
            toolCallId: "df",
            toolName: "exec",
            isError: false,
            content: [{ type: "text", text: "42% used" }],
            timestamp: now - 17_000,
            __openclaw: run,
          },
          {
            role: "assistant",
            ...model,
            stopReason: "stop",
            content: [{ type: "text", text: "Welcome back. The disk is 42% full." }],
            timestamp: now - 10_000,
            __openclaw: run,
          },
        ];
        await installMockGateway(page, { sessionKey, assistantName: "Harbor", historyMessages });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const thread = page.locator(".chat-thread");
        await thread.getByText("Welcome back. The disk is 42% full.", { exact: true }).waitFor();
        const divider = thread.getByText(/^Idle compacted/);
        await divider.waitFor();
        const frame = await takeControlUiScreenshotFrame(page, thread, [divider], {
          elements: [divider],
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "idle-compacted-summary.png"), frame.png);
        await expect
          .poll(() => divider.textContent())
          .toMatch(/^Idle compacted · 263\.3k → 55\.2k tokens$/i);
      },
    );
  });
});

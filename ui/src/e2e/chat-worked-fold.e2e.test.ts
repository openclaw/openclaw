import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Worked fold" });
const viewport = { width: 1280, height: 1100 };
const provider = { provider: "openrouter", model: "qwen/qwen4-35b-a3b" };

async function captureProof(page: Page, name: string) {
  const dir = process.env.OPENCLAW_WORKED_FOLD_PROOF_DIR;
  if (!dir) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

suite.define(() => {
  it("folds completed non-OpenAI work while keeping ordinary reply text visible", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-qwen";
      const runId = "qwen-research";
      const now = Date.now();
      const started = now - 30_000;
      let seq = 0;
      const row = (
        role: string,
        content: unknown,
        extra: Record<string, unknown> & { __openclaw?: Record<string, unknown> } = {},
      ) => {
        seq += 1;
        const { __openclaw: metadata, ...rest } = extra;
        return {
          role,
          content,
          ...rest,
          timestamp: started + seq * 1_000,
          __openclaw: { id: `worked-fold-${seq}`, seq, ...metadata },
        };
      };
      const assistant = (content: unknown, extra: Record<string, unknown> = {}) =>
        row("assistant", content, {
          ...provider,
          runId,
          __openclaw: { runId },
          ...extra,
        });
      const result = (toolCallId: string, toolName: string, text: string) =>
        row("toolResult", [{ type: "text", text }], {
          toolCallId,
          toolName,
          isError: false,
          runId,
          __openclaw: { runId },
        });
      const finalText = "Use the compact spacing for the updated panel.";
      const messages = [
        row("user", "Compare the three design notes."),
        assistant([{ type: "thinking", thinking: "First, read the layout notes." }], {
          stopReason: "toolUse",
        }),
        assistant(
          [{ type: "toolCall", id: "read-notes", name: "read", arguments: { path: "notes.md" } }],
          { stopReason: "toolUse" },
        ),
        result("read-notes", "read", "notes.md loaded"),
        assistant(
          [
            { type: "text", text: "I'll check the spacing note before comparing." },
            {
              type: "toolCall",
              id: "read-spacing",
              name: "read",
              arguments: { path: "spacing.md" },
            },
          ],
          { stopReason: "toolUse" },
        ),
        result("read-spacing", "read", "spacing.md loaded"),
        assistant([{ type: "thinking", thinking: "The spacing notes disagree." }], {
          stopReason: "toolUse",
        }),
        assistant(
          [
            {
              type: "thinking",
              thinking: "Use the compact spacing; it matches the current panel.",
            },
            { type: "text", text: finalText },
          ],
          { stopReason: "stop" },
        ),
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-qwen",
            label: "Qwen research notes",
            kind: "direct",
            status: "done",
            hasActiveRun: false,
            contextTokens: 40000,
            totalTokens: 12000,
            updatedAt: now,
            model: provider.model,
            modelProvider: provider.provider,
            reasoningLevel: "on",
          },
        ],
        methodResponses: { "chat.history": prepareChatHistoryFixture(messages) },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await thread.getByText(finalText, { exact: true }).waitFor();
      await thread
        .getByText("I'll check the spacing note before comparing.", { exact: true })
        .waitFor();
      await captureProof(page, "completed-collapsed");
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
      await expect.poll(() => worked.first().textContent()).toContain("Worked");
      await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(0);
      await worked.first().click();
      const thinking = thread.locator(".chat-thinking");
      await expect.poll(() => thinking.count()).toBe(3);
      await captureProof(page, "completed-expanded");
      const text = (await thread.textContent()) ?? "";
      const order = [
        "First, read the layout notes.",
        "The spacing notes disagree.",
        "Use the compact spacing; it matches the current panel.",
      ].map((fragment) => text.indexOf(fragment));
      expect(order.every((position) => position >= 0)).toBe(true);
      expect(order).toEqual(order.toSorted((left, right) => left - right));
      expect(text).toContain(finalText);
      expect(text).toContain("I'll check the spacing note before comparing.");
      await page.reload();
      await thread.getByText(finalText, { exact: true }).waitFor();
      await expect.poll(() => worked.count()).toBe(1);
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
      await captureProof(page, "completed-reloaded");
      await page.locator(".chat-header-session-menu__trigger").click();
      const menu = page.locator("openclaw-chat-header-session-menu > .chat-header-session-menu");
      await menu.getByRole("menuitem", { name: "View", exact: true }).hover();
      const reasoning = menu.getByRole("menuitemcheckbox", { name: "Reasoning" });
      await reasoning.click();
      await expect.poll(() => reasoning.getAttribute("aria-checked")).toBe("false");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.reload();
      await thread.getByText(finalText, { exact: true }).waitFor();
      await expect.poll(() => worked.count()).toBe(1);
      await worked.first().click();
      await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(0);
      await captureProof(page, "completed-reasoning-off");
    }));

  it("folds a resumed wait and keeps a stopped partial reply inline", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-wait";
      const now = Date.now();
      const started = now - 30_000;
      let seq = 0;
      const row = (
        role: string,
        content: unknown,
        extra: Record<string, unknown> & { __openclaw?: Record<string, unknown> } = {},
      ) => {
        seq += 1;
        const { __openclaw: metadata, ...rest } = extra;
        return {
          role,
          content,
          ...rest,
          timestamp: started + seq * 1_000,
          __openclaw: { id: `worked-fold-wait-${seq}`, seq, ...metadata },
        };
      };
      const assistant = (runId: string, content: unknown, extra: Record<string, unknown> = {}) =>
        row("assistant", content, {
          ...provider,
          runId,
          __openclaw: { runId },
          ...extra,
        });
      const messages = [
        row("user", "Check whether the preview build finished."),
        assistant("preview-build", [{ type: "text", text: "Building the preview." }], {
          phase: "commentary",
          stopReason: "toolUse",
        }),
        assistant(
          "preview-build",
          [{ type: "toolCall", id: "pause", name: "sessions_yield", arguments: {} }],
          { stopReason: "toolUse" },
        ),
        row(
          "toolResult",
          JSON.stringify({ status: "yielded", acknowledgment: "Waiting for the preview build." }),
          {
            toolCallId: "pause",
            toolName: "sessions_yield",
            runId: "preview-build",
            __openclaw: { runId: "preview-build" },
          },
        ),
        assistant("preview-check", [{ type: "text", text: "Checking the links." }], {
          phase: "commentary",
          __openclaw: { runId: "preview-check", continuation: { source: "exec" } },
        }),
        assistant(
          "preview-check",
          [{ type: "text", text: "The preview build finished successfully." }],
          {
            phase: "final_answer",
            stopReason: "stop",
            __openclaw: {
              runId: "preview-check",
              recordTimestampMs: started + 6_000,
            },
          },
        ),
        row("user", "Draft a migration plan."),
        assistant(
          "migration-stop",
          [
            {
              type: "toolCall",
              id: "migration-read",
              name: "read",
              arguments: { path: "migration.md" },
            },
          ],
          { stopReason: "toolUse" },
        ),
        row("toolResult", [{ type: "text", text: "migration.md loaded" }], {
          toolCallId: "migration-read",
          toolName: "read",
          isError: false,
          runId: "migration-stop",
          __openclaw: { runId: "migration-stop" },
        }),
        assistant(
          "migration-stop",
          [{ type: "text", text: "I started drafting the migration plan." }],
          {
            stopReason: "aborted",
            openclawAbort: { aborted: true },
          },
        ),
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-wait",
            label: "Resumed wait and stopped turn",
            kind: "direct",
            status: "done",
            hasActiveRun: false,
            contextTokens: 40000,
            totalTokens: 12000,
            updatedAt: now,
            model: provider.model,
            modelProvider: provider.provider,
            reasoningLevel: "on",
          },
        ],
        methodResponses: { "chat.history": prepareChatHistoryFixture(messages) },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await thread.getByText("The preview build finished successfully.", { exact: true }).waitFor();
      await thread.getByText("I started drafting the migration plan.", { exact: true }).waitFor();
      await captureProof(page, "wait-stopped");
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      const stoppedRead = thread
        .locator(".chat-tool-row")
        .filter({ hasText: "migration.md" })
        .first();
      await expect.poll(() => stoppedRead.isVisible()).toBe(true);
      await expect
        .poll(() =>
          thread.getByText("I started drafting the migration plan.", { exact: true }).count(),
        )
        .toBe(1);
      await expect.poll(() => thread.getByText("Interrupted", { exact: true }).count()).toBe(1);
    }));
});

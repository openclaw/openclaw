import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { mediaTicketPayload } from "../test-helpers/control-ui-attachment-fixtures.ts";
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

  it("folds gateway-labelled interim narration beside a tool call", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-derived";
      const runId = "qwen-derived";
      const now = Date.now();
      const started = now - 20_000;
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
          __openclaw: { id: `worked-fold-derived-${seq}`, seq, ...metadata },
        };
      };
      const assistant = (content: unknown, extra: Record<string, unknown> = {}) =>
        row("assistant", content, { ...provider, runId, __openclaw: { runId }, ...extra });
      const result = (toolCallId: string, toolName: string, text: string) =>
        row("toolResult", [{ type: "text", text }], {
          toolCallId,
          toolName,
          isError: false,
          runId,
          __openclaw: { runId },
        });
      const narration = "I'll check the spacing note before comparing.";
      const finalText = "Use the compact spacing for the updated panel.";
      const messages = [
        row("user", "Compare the three design notes."),
        assistant(
          [
            {
              type: "text",
              text: narration,
              textSignature: JSON.stringify({ v: 1, phase: "commentary", derived: true }),
            },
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
        assistant([{ type: "text", text: finalText }], { stopReason: "stop" }),
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-derived",
            label: "Qwen derived narration",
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
      const worked = thread.locator(".chat-work-group > button");
      const narrationRow = thread.getByText(narration, { exact: true });
      await expect.poll(() => worked.count()).toBe(1);
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
      await expect.poll(() => narrationRow.isVisible()).toBe(false);
      await captureProof(page, "derived-narration-collapsed");
      await worked.first().click();
      await expect.poll(() => narrationRow.isVisible()).toBe(true);
      await captureProof(page, "derived-narration-expanded");
      await page.reload();
      await thread.getByText(finalText, { exact: true }).waitFor();
      await expect.poll(() => worked.count()).toBe(1);
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
      await expect.poll(() => narrationRow.isVisible()).toBe(false);
      await captureProof(page, "derived-narration-reloaded");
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

  it.each([
    {
      placeholder: "mixed preview",
      preview: [
        { type: "thinking", thinking: "Saved reasoning preview." },
        { type: "text", text: "Answer preview." },
      ],
      reason: undefined,
      proof: "recovered-mixed",
    },
    {
      placeholder: "oversized placeholder",
      preview: [{ type: "text", text: "[chat.history omitted: message too large]" }],
      reason: "oversized",
      proof: "recovered-oversized",
    },
  ])(
    "keeps recovered $placeholder identity, attachment, and reaction outside Worked",
    ({ preview, reason, proof }) =>
      suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
        const sessionKey = "agent:main:dashboard:worked-fold-recovery";
        const messageId = "recovered-mixed-reply";
        const runId = "recovered-run";
        const now = Date.now();
        const attachment = {
          path: "/workspace/recovered-proof.txt",
          contentType: "text/plain",
          fileName: "recovered-proof.txt",
        };
        const messages = [
          {
            role: "user",
            content: "Recover the full saved note.",
            timestamp: now - 5_000,
            __openclaw: { id: "recovery-prompt", seq: 1 },
          },
          {
            role: "assistant",
            ...provider,
            content: preview,
            timestamp: now - 4_000,
            __openclaw: {
              id: messageId,
              seq: 2,
              runId,
              truncated: true,
              reason,
              media: [attachment],
            },
          },
        ];
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessionInfo: { reasoningLevel: "on" },
          sessions: [
            {
              key: sessionKey,
              sessionId: "worked-fold-recovery",
              label: "Recovered mixed reply",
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
          deferredMethods: ["chat.message.get"],
          methodResponses: { "chat.history": prepareChatHistoryFixture(messages) },
          sessionReactions: {
            [sessionKey]: {
              [messageId]: [
                { emoji: "👍", count: 1, identities: [{ id: "peer:reviewer", label: "Peer" }] },
              ],
            },
          },
        });
        await page.route("**/__openclaw__/assistant-media**", (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get("meta") === "1") {
            return route.fulfill({ json: mediaTicketPayload("recovered-proof-ticket") });
          }
          return route.fulfill({
            body: "Recovered proof attachment.\n",
            contentType: "text/plain; charset=utf-8",
            headers: { "content-disposition": 'attachment; filename="recovered-proof.txt"' },
          });
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const request = await gateway.waitForRequest("chat.message.get");
        expect(request.params).toMatchObject({ sessionKey, messageId });
        await gateway.resolveDeferred("chat.message.get", {
          ok: true,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Recovered full reasoning." },
              { type: "text", text: "Recovered full answer." },
            ],
            stopReason: "stop",
            __openclaw: { id: messageId, media: [attachment] },
          },
        });
        const thread = page.locator(".chat-thread");
        await thread.getByText("Recovered full answer.", { exact: true }).waitFor();
        const worked = thread.locator(".chat-work-group > button");
        await expect.poll(() => worked.count()).toBe(1);
        const attachmentHosts = thread.locator(".chat-assistant-attachments");
        const reactions = thread.locator(`.chat-message-reactions[data-message-id="${messageId}"]`);
        const answer = thread.getByText("Recovered full answer.", { exact: true });
        await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(0);
        await expect.poll(() => attachmentHosts.count()).toBe(1);
        await expect.poll(() => reactions.count()).toBe(1);
        await expect.poll(() => answer.count()).toBe(1);
        await worked.first().click();
        await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(1);
        const recoveredReasoning = (await thread.locator(".chat-thinking").allTextContents()).join(
          " ",
        );
        expect(recoveredReasoning).toContain("Recovered full reasoning.");
        expect(recoveredReasoning).not.toContain("Recovered full answer.");
        await expect.poll(() => attachmentHosts.count()).toBe(1);
        await expect.poll(() => reactions.count()).toBe(1);
        await expect.poll(() => answer.count()).toBe(1);
        await captureProof(page, proof);
      }),
  );

  it("folds reasoning from an earlier mixed reply while keeping both answers visible", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-earlier-mixed";
      const now = Date.now();
      const messages = [
        {
          role: "user",
          content: "Compare both runs.",
          timestamp: now - 5_000,
          __openclaw: { id: "earlier-mixed-prompt", seq: 1 },
        },
        {
          role: "assistant",
          ...provider,
          content: [
            { type: "thinking", thinking: "Earlier reasoning." },
            { type: "text", text: "Earlier answer." },
          ],
          timestamp: now - 4_000,
          __openclaw: { id: "earlier-mixed-answer", seq: 2, runId: "earlier-run" },
          runId: "earlier-run",
          stopReason: "stop",
        },
        {
          role: "assistant",
          ...provider,
          content: [
            { type: "thinking", thinking: "Later reasoning." },
            { type: "text", text: "Later answer." },
          ],
          timestamp: now - 3_000,
          __openclaw: { id: "later-mixed-answer", seq: 3, runId: "later-run" },
          runId: "later-run",
          stopReason: "stop",
        },
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-earlier-mixed",
            label: "Earlier mixed reply",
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
      await thread.getByText("Earlier answer.", { exact: true }).waitFor();
      await thread.getByText("Later answer.", { exact: true }).waitFor();
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      await worked.first().click();
      await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(2);
      const reasoningText = (await thread.locator(".chat-thinking").allTextContents()).join(" ");
      expect(reasoningText).toContain("Earlier reasoning.");
      expect(reasoningText).toContain("Later reasoning.");
      expect(reasoningText).not.toContain("Earlier answer.");
      expect(reasoningText).not.toContain("Later answer.");
      await expect.poll(() => thread.getByText("Earlier answer.", { exact: true }).count()).toBe(1);
      await expect.poll(() => thread.getByText("Later answer.", { exact: true }).count()).toBe(1);
      await captureProof(page, "earlier-mixed");
    }));

  it("keeps a failed follow-up activity inline after an earlier completed answer", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-failed-follow-up";
      const now = Date.now();
      const messages = [
        {
          role: "user",
          content: "Complete the first pass and then check the follow-up.",
          timestamp: now - 7_000,
          __openclaw: { id: "failed-follow-up-prompt", seq: 1 },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "Checking the first pass." }],
          timestamp: now - 6_000,
          phase: "commentary",
          runId: "first-pass",
          __openclaw: { id: "failed-follow-up-commentary", seq: 2, runId: "first-pass" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "First pass complete." }],
          timestamp: now - 5_000,
          runId: "first-pass",
          stopReason: "stop",
          __openclaw: { id: "failed-follow-up-answer", seq: 3, runId: "first-pass" },
        },
        {
          role: "assistant",
          ...provider,
          content: [
            {
              type: "toolCall",
              id: "follow-up-read",
              name: "read",
              arguments: { path: "follow-up.md" },
            },
          ],
          timestamp: now - 4_000,
          runId: "follow-up-run",
          stopReason: "toolUse",
          __openclaw: { id: "failed-follow-up-read", seq: 4, runId: "follow-up-run" },
        },
        {
          role: "toolResult",
          toolCallId: "follow-up-read",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "follow-up.md loaded" }],
          timestamp: now - 3_500,
          runId: "follow-up-run",
          __openclaw: { id: "failed-follow-up-result", seq: 5, runId: "follow-up-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "I started the follow-up before it failed." }],
          timestamp: now - 3_000,
          runId: "follow-up-run",
          stopReason: "error",
          __openclaw: { id: "failed-follow-up-partial", seq: 6, runId: "follow-up-run" },
        },
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-failed-follow-up",
            label: "Failed follow-up",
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
      await thread.getByText("First pass complete.", { exact: true }).waitFor();
      await thread
        .getByText("I started the follow-up before it failed.", { exact: true })
        .waitFor();
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      await expect
        .poll(() => thread.locator(".chat-work-group").getByText("follow-up.md").count())
        .toBe(0);
      const followUp = thread.locator(".chat-tool-row").filter({ hasText: "follow-up.md" });
      await expect.poll(() => followUp.count()).toBe(1);
      await expect.poll(() => followUp.first().isVisible()).toBe(true);
      await expect
        .poll(() =>
          thread.getByText("I started the follow-up before it failed.", { exact: true }).count(),
        )
        .toBe(1);
      await expect
        .poll(() =>
          thread
            .getByText("I started the follow-up before it failed.", { exact: true })
            .isVisible(),
        )
        .toBe(true);
      await captureProof(page, "failed-follow-up");
    }));

  it.each([{ phase: "pending" }, { phase: "replied" }] as const)(
    "keeps a late subagent receipt in the announce frame when $phase",
    ({ phase }) =>
      suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
        const sessionKey = `agent:main:dashboard:worked-fold-late-receipt-${phase}`;
        const now = Date.now();
        const started = now - 10_000;
        const messages = [
          {
            role: "user",
            content: "Review the change.",
            timestamp: started,
            __openclaw: { id: "late-ask", seq: 1 },
          },
          {
            role: "assistant",
            ...provider,
            content: [{ type: "thinking", thinking: "Reviewing the change." }],
            timestamp: started + 500,
            stopReason: "toolUse",
            runId: "ask",
            __openclaw: { id: "late-reasoning", seq: 2, runId: "ask" },
          },
          {
            role: "assistant",
            ...provider,
            content: [
              {
                type: "toolCall",
                id: "read-change",
                name: "read",
                arguments: { path: "change.diff" },
              },
            ],
            timestamp: started + 750,
            stopReason: "toolUse",
            runId: "ask",
            __openclaw: { id: "late-read", seq: 3, runId: "ask" },
          },
          {
            role: "toolResult",
            content: [{ type: "text", text: "change.diff loaded" }],
            toolCallId: "read-change",
            toolName: "read",
            isError: false,
            timestamp: started + 900,
            runId: "ask",
            __openclaw: { id: "late-read-result", seq: 4, runId: "ask" },
          },
          {
            role: "assistant",
            ...provider,
            content: "Long final answer.",
            timestamp: started + 1_000,
            stopReason: "stop",
            runId: "ask",
            __openclaw: { id: "late-answer", seq: 5, runId: "ask" },
          },
          {
            role: "assistant",
            ...provider,
            content: [{ type: "subagent_completion" }],
            phase: "commentary",
            timestamp: started + 2_000,
            runId: "announce",
            subagentCompletions: [
              { runId: "child", sessionKey: "agent:main:subagent:w", label: "Reviewer" },
            ],
            __openclaw: { id: "late-receipt", seq: 6, runId: "announce" },
          },
          ...(phase === "replied"
            ? [
                {
                  role: "assistant",
                  ...provider,
                  content: "The review is complete.",
                  timestamp: started + 3_000,
                  stopReason: "stop",
                  runId: "announce",
                  __openclaw: { id: "late-reported", seq: 7, runId: "announce" },
                },
              ]
            : []),
        ];
        await installMockGateway(page, {
          sessionKey,
          sessionInfo: { reasoningLevel: "on" },
          sessions: [
            {
              key: sessionKey,
              sessionId: `worked-fold-late-receipt-${phase}`,
              label: "Late receipt",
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
        await thread.getByText("Long final answer.", { exact: true }).waitFor();
        for (const reload of [false, true]) {
          if (reload) {
            await page.reload();
            await thread.getByText("Long final answer.", { exact: true }).waitFor();
          }
          const worked = thread.locator(".chat-work-group > button");
          await expect.poll(() => worked.count()).toBe(1);
          await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
          const receipt = thread.locator(".chat-tool-row--subagent");
          await expect.poll(() => receipt.count()).toBe(1);
          await expect.poll(() => receipt.first().isVisible()).toBe(true);
          await expect
            .poll(() => thread.locator(".chat-work-group .chat-tool-row--subagent").count())
            .toBe(0);
          if (phase === "replied") {
            const reported = thread.getByText("The review is complete.", { exact: true });
            await expect.poll(() => reported.count()).toBe(1);
            const receiptBox = (await receipt.first().boundingBox())!;
            const reportedBox = (await reported.boundingBox())!;
            expect(receiptBox.y).toBeLessThan(reportedBox.y);
          }
        }
        await captureProof(page, `late-receipt-${phase}`);
      }),
  );

  it("keeps permission and connect requests visible beside a closed Worked fold", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-requests";
      const now = Date.now();
      const started = now - 12_000;
      let seq = 0;
      const workRun = "work-run";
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
          __openclaw: { id: `worked-fold-request-${seq}`, seq, ...metadata },
        };
      };
      const messages = [
        row("user", "Check the release checklist."),
        row("assistant", [{ type: "thinking", thinking: "Inspecting the checklist files." }], {
          ...provider,
          runId: workRun,
          stopReason: "toolUse",
          __openclaw: { runId: workRun },
        }),
        row(
          "assistant",
          [
            {
              type: "toolCall",
              id: "read-checklist",
              name: "read",
              arguments: { path: "checklist.md" },
            },
          ],
          { ...provider, runId: workRun, stopReason: "toolUse", __openclaw: { runId: workRun } },
        ),
        row("toolResult", [{ type: "text", text: "checklist.md loaded" }], {
          toolCallId: "read-checklist",
          toolName: "read",
          isError: false,
          runId: workRun,
          __openclaw: { runId: workRun },
        }),
        row("toolResult", [{ type: "text", text: "Screen Recording permission is missing." }], {
          toolCallId: "capture",
          toolName: "nodes",
          isError: true,
          details: {
            permissionMissing: {
              nodeId: "example-mac",
              nodeName: "Example Mac",
              command: "screen.capture",
              capabilities: ["screenRecording"],
              state: "denied",
            },
          },
          runId: workRun,
          __openclaw: { runId: workRun },
        }),
        row("toolResult", [{ type: "text", text: "Sign-in required." }], {
          toolCallId: "fieldnotes",
          toolName: "fieldnotes__list_items",
          isError: true,
          details: {
            mcpConnect: {
              serverName: "Fieldnotes",
              authorizationUrl: "https://accounts.fieldnotes.example/sign-in",
            },
          },
          runId: workRun,
          __openclaw: { runId: workRun },
        }),
        row("assistant", [{ type: "text", text: "Grant access and sign in to continue." }], {
          ...provider,
          runId: workRun,
          stopReason: "stop",
          __openclaw: { runId: workRun },
        }),
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-requests",
            label: "Permission and connect requests",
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
      await thread.getByText("Grant access and sign in to continue.", { exact: true }).waitFor();
      const worked = thread.locator(".chat-work-group > button");
      const permission = thread.locator(".chat-permission-card", { hasText: "Screen Recording" });
      const connect = thread.getByRole("region", { name: "Sign in to Fieldnotes" });
      const assertRequestsBesideClosedWork = async () => {
        await expect.poll(() => worked.count()).toBe(1);
        await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
        await expect.poll(() => permission.count()).toBe(1);
        await expect.poll(() => permission.first().isVisible()).toBe(true);
        await expect.poll(() => connect.count()).toBe(1);
        await expect.poll(() => connect.first().isVisible()).toBe(true);
        await expect
          .poll(() => thread.locator(".chat-work-group .chat-permission-card").count())
          .toBe(0);
      };
      await assertRequestsBesideClosedWork();
      await captureProof(page, "requests-collapsed");
      await worked.first().click();
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("true");
      await expect.poll(() => permission.first().isVisible()).toBe(true);
      await expect.poll(() => connect.first().isVisible()).toBe(true);
      await captureProof(page, "requests-expanded");
      await page.reload();
      await thread.getByText("Grant access and sign in to continue.", { exact: true }).waitFor();
      await assertRequestsBesideClosedWork();
      await captureProof(page, "requests-reloaded");
    }));

  it("draws no Worked disclosure for hidden-only tools on a non-OpenAI turn", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-hidden-only";
      const now = Date.now();
      const hiddenActivity = {
        itemId: "progress",
        toolCallId: "progress",
        kind: "tool" as const,
        name: "progress_card",
        phase: "end" as const,
        status: "completed" as const,
        title: "Progress",
        hideFromChannelProgress: true,
      };
      const messages = [
        {
          role: "user",
          content: "Check the build.",
          timestamp: now - 4_000,
          __openclaw: { id: "hidden-ask", seq: 1 },
        },
        {
          role: "toolResult",
          toolCallId: "progress",
          toolName: "progress_card",
          content: "ok",
          timestamp: now - 3_000,
          activity: [hiddenActivity],
          __openclaw: { id: "hidden-tool", seq: 2, runId: "hidden-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: "The build passed.",
          timestamp: now - 2_000,
          stopReason: "stop",
          __openclaw: { id: "hidden-answer", seq: 3, runId: "hidden-run" },
        },
      ];
      const history = prepareChatHistoryFixture(messages);
      history.activity = [{ messageId: "hidden-tool", items: [hiddenActivity] }];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-hidden-only",
            label: "Hidden-only tools",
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
        methodResponses: { "chat.history": history },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await thread.getByText("The build passed.", { exact: true }).waitFor();
      await expect.poll(() => thread.locator(".chat-work-group").count()).toBe(0);
      await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(0);
      expect((await thread.textContent()) ?? "").not.toContain("Worked");
      await captureProof(page, "hidden-only-tools");
    }));

  it("keeps untagged failed CLI activity beside its interrupted partial before a later continuation", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-untagged-failure";
      const now = Date.now();
      const started = now - 20_000;
      const messages = [
        {
          role: "user",
          content: "Compare the notes.",
          timestamp: started + 1_000,
          __openclaw: { id: "untagged-ask", seq: 1 },
        },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "read-notes",
              name: "read",
              arguments: { path: "notes.md" },
            },
          ],
          timestamp: started + 1_500,
          stopReason: "toolUse",
          __openclaw: { id: "untagged-call", seq: 2, importedFrom: "claude-cli" },
        },
        {
          role: "toolResult",
          toolCallId: "read-notes",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "notes.md loaded" }],
          timestamp: started + 2_000,
          __openclaw: { id: "untagged-read", seq: 3, importedFrom: "claude-cli" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "I started reading the notes." }],
          timestamp: started + 3_000,
          runId: "failed-run",
          stopReason: "aborted",
          openclawAbort: { aborted: true },
          __openclaw: { id: "interrupted-partial", seq: 4, runId: "failed-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [
            { type: "thinking", thinking: "Trying again." },
            {
              type: "toolCall",
              id: "read-again",
              name: "read",
              arguments: { path: "notes-again.md" },
            },
          ],
          timestamp: started + 4_000,
          runId: "success-run",
          stopReason: "toolUse",
          __openclaw: { id: "success-work", seq: 5, runId: "success-run" },
        },
        {
          role: "toolResult",
          toolCallId: "read-again",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "notes-again.md loaded" }],
          timestamp: started + 5_000,
          runId: "success-run",
          __openclaw: { id: "success-result", seq: 6, runId: "success-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "The notes are checked." }],
          timestamp: started + 6_000,
          runId: "success-run",
          stopReason: "stop",
          phase: "final_answer",
          __openclaw: { id: "success-answer", seq: 7, runId: "success-run" },
        },
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-untagged-failure",
            label: "Untagged failed activity",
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
      await thread.getByText("The notes are checked.", { exact: true }).waitFor();
      await thread.getByText("I started reading the notes.", { exact: true }).waitFor();
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
      const untaggedRead = thread.locator(".chat-tool-row").filter({ hasText: "notes.md" });
      await expect.poll(() => untaggedRead.count()).toBe(1);
      await expect.poll(() => untaggedRead.first().isVisible()).toBe(true);
      await expect
        .poll(() => thread.getByText("I started reading the notes.", { exact: true }).isVisible())
        .toBe(true);
      await worked.first().click();
      await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(1);
      const thinkingText = (await thread.locator(".chat-thinking").allTextContents()).join(" ");
      expect(thinkingText).toContain("Trying again.");
      await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(2);
      const expandedText = (await thread.textContent()) ?? "";
      expect(expandedText).toContain("notes-again.md");
      await captureProof(page, "untagged-failed-activity");
    }));

  it("keeps an untagged stopped reply's own reasoning inline beside its partial text", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-untagged-stopped";
      const now = Date.now();
      const started = now - 15_000;
      const row = (
        role: string,
        content: unknown,
        extra: Record<string, unknown> & { __openclaw?: Record<string, unknown> } = {},
      ) => {
        const { __openclaw: metadata, ...rest } = extra;
        return {
          role,
          content,
          ...rest,
          timestamp: started + (metadata?.seq as number) * 1_000,
          __openclaw: metadata,
        };
      };
      const messages = [
        row("user", "Check the notes.", { __openclaw: { id: "untagged-stopped-ask", seq: 1 } }),
        row(
          "assistant",
          [
            { type: "thinking", thinking: "Reading the notes." },
            { type: "text", text: "I started reading the notes." },
          ],
          {
            ...provider,
            stopReason: "aborted",
            openclawAbort: { aborted: true },
            __openclaw: { id: "untagged-stopped-partial", seq: 2 },
          },
        ),
        row(
          "assistant",
          [
            { type: "thinking", thinking: "Trying again." },
            {
              type: "toolCall",
              id: "read-again",
              name: "read",
              arguments: { path: "notes-again.md" },
            },
          ],
          {
            ...provider,
            runId: "success-run",
            stopReason: "toolUse",
            __openclaw: { id: "stopped-retry-work", seq: 3, runId: "success-run" },
          },
        ),
        row("toolResult", [{ type: "text", text: "notes-again.md loaded" }], {
          toolCallId: "read-again",
          toolName: "read",
          isError: false,
          runId: "success-run",
          __openclaw: { id: "stopped-retry-result", seq: 4, runId: "success-run" },
        }),
        row("assistant", [{ type: "text", text: "The notes are checked." }], {
          ...provider,
          runId: "success-run",
          stopReason: "stop",
          phase: "final_answer",
          __openclaw: { id: "stopped-retry-answer", seq: 5, runId: "success-run" },
        }),
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-untagged-stopped",
            label: "Untagged stopped reasoning",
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
      await thread.getByText("The notes are checked.", { exact: true }).waitFor();
      await thread.getByText("I started reading the notes.", { exact: true }).waitFor();
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      await expect.poll(() => worked.first().getAttribute("aria-expanded")).toBe("false");
      const inlineReasoning = thread.locator(".chat-thinking");
      await expect.poll(() => inlineReasoning.count()).toBe(1);
      expect(await inlineReasoning.first().textContent()).toContain("Reading the notes.");
      expect((await thread.locator(".chat-work-group").textContent()) ?? "").not.toContain(
        "Reading the notes.",
      );
      await captureProof(page, "untagged-stopped-reasoning");
      await worked.first().click();
      await expect.poll(() => thread.locator(".chat-thinking").count()).toBe(2);
      const expandedText = (await thread.textContent()) ?? "";
      expect(expandedText).toContain("Trying again.");
      expect(expandedText).toContain("notes-again.md");
      await captureProof(page, "untagged-stopped-reasoning-expanded");
    }));

  it("keeps same-run capped follow-ups beside an earlier completed fold", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-capped-followup";
      const now = Date.now();
      const started = now - 12_000;
      let seq = 0;
      const row = (role: string, content: unknown, extra: Record<string, unknown> = {}) => {
        seq += 1;
        const { __openclaw: metadata, ...rest } = extra as {
          __openclaw?: Record<string, unknown>;
        };
        return {
          role,
          content,
          ...rest,
          timestamp: started + seq * 1_000,
          __openclaw: { id: `capped-seq-${seq}`, seq, ...metadata },
        };
      };
      const omitted = [{ type: "text", text: "[chat.history omitted: message too large]" }];
      const messages = [
        row("user", "Read the notes."),
        row("assistant", [{ type: "toolCall", id: "read-notes", name: "read" }], {
          ...provider,
          runId: "done-run",
          stopReason: "toolUse",
          __openclaw: { runId: "done-run" },
        }),
        row("toolResult", [{ type: "text", text: "notes loaded" }], {
          toolCallId: "read-notes",
          toolName: "read",
          isError: false,
          runId: "done-run",
          __openclaw: { runId: "done-run" },
        }),
        row("assistant", [{ type: "text", text: "First answer." }], {
          ...provider,
          runId: "done-run",
          stopReason: "stop",
          __openclaw: { runId: "done-run" },
        }),
        row("assistant", omitted, {
          ...provider,
          runId: "done-run",
          __openclaw: { id: "capped-one", truncated: true, reason: "oversized", runId: "done-run" },
        }),
        row("assistant", omitted, {
          ...provider,
          runId: "done-run",
          __openclaw: { id: "capped-two", truncated: true, reason: "oversized", runId: "done-run" },
        }),
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-capped-followup",
            label: "Capped follow-up",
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
        methodResponses: {
          "chat.history": prepareChatHistoryFixture(messages),
          "chat.message.get": { ok: false, unavailableReason: "oversized" },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await thread.getByText("First answer.", { exact: true }).waitFor();
      const worked = thread.locator(".chat-work-group > button");
      await expect.poll(() => worked.count()).toBe(1);
      await expect
        .poll(() => thread.locator(".chat-work-group").textContent())
        .not.toContain("omitted");
      await captureProof(page, "capped-follow-up");
    }));

  it.each([
    {
      name: "prompt",
      messages: (
        row: (role: string, content: unknown, extra?: Record<string, unknown>) => unknown,
      ) => [
        row("user", [{ type: "text", text: "[chat.history omitted: message too large]" }], {
          __openclaw: { id: "oversized-prompt", truncated: true, reason: "oversized" },
        }),
        row("assistant", [{ type: "toolCall", id: "read-notes", name: "read" }], {
          ...provider,
          runId: "done-run",
          stopReason: "toolUse",
          __openclaw: { runId: "done-run" },
        }),
        row("toolResult", [{ type: "text", text: "notes loaded" }], {
          toolCallId: "read-notes",
          toolName: "read",
          isError: false,
          runId: "done-run",
          __openclaw: { runId: "done-run" },
        }),
        row("assistant", [{ type: "text", text: "The notes are checked." }], {
          ...provider,
          runId: "done-run",
          stopReason: "stop",
          __openclaw: { runId: "done-run" },
        }),
      ],
      proof: "oversized-prompt",
    },
    {
      name: "tool row",
      messages: (
        row: (role: string, content: unknown, extra?: Record<string, unknown>) => unknown,
      ) => [
        row("user", "Read the notes."),
        row("assistant", [{ type: "toolCall", id: "read-notes", name: "read" }], {
          ...provider,
          runId: "done-run",
          stopReason: "toolUse",
          __openclaw: { runId: "done-run" },
        }),
        row("toolResult", [{ type: "text", text: "[chat.history omitted: message too large]" }], {
          toolCallId: "read-notes",
          toolName: "read",
          isError: false,
          runId: "done-run",
          __openclaw: {
            id: "oversized-tool",
            truncated: true,
            reason: "oversized",
            runId: "done-run",
          },
        }),
        row("assistant", [{ type: "text", text: "The notes are checked." }], {
          ...provider,
          runId: "done-run",
          stopReason: "stop",
          __openclaw: { runId: "done-run" },
        }),
      ],
      proof: "oversized-tool-row",
    },
  ])("folds completed work in a turn with an oversized $name", ({ messages: build, proof }) =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = `agent:main:dashboard:worked-fold-${proof}`;
      const now = Date.now();
      let seq = 0;
      const row = (role: string, content: unknown, extra: Record<string, unknown> = {}) => {
        seq += 1;
        const { __openclaw: metadata, ...rest } = extra as {
          __openclaw?: Record<string, unknown>;
        };
        return {
          role,
          content,
          ...rest,
          timestamp: now - 10_000 + seq * 1_000,
          __openclaw: { id: `oversized-seq-${seq}`, seq, ...metadata },
        };
      };
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: proof,
            label: `Oversized ${proof}`,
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
        methodResponses: {
          "chat.history": prepareChatHistoryFixture(build(row) as Record<string, unknown>[]),
          "chat.message.get": { ok: false, unavailableReason: "oversized" },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await thread.getByText("The notes are checked.", { exact: true }).waitFor();
      await expect.poll(() => thread.locator(".chat-work-group > button").count()).toBe(1);
      await captureProof(page, proof);
    }),
  );

  it("keeps a recovered stopped oversized reply inline before and after recovery", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-recovered-stopped";
      const messageId = "stopped-capped";
      const now = Date.now();
      const messages = [
        {
          role: "user",
          content: "Read the notes.",
          timestamp: now - 5_000,
          __openclaw: { id: "stopped-prompt", seq: 1 },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "toolCall", id: "read-notes", name: "read" }],
          timestamp: now - 4_500,
          stopReason: "toolUse",
          runId: "stopped-run",
          __openclaw: { id: "stopped-read", seq: 2, runId: "stopped-run" },
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "notes loaded" }],
          timestamp: now - 4_000,
          toolCallId: "read-notes",
          toolName: "read",
          isError: false,
          runId: "stopped-run",
          __openclaw: { id: "stopped-result", seq: 3, runId: "stopped-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
          timestamp: now - 3_000,
          runId: "stopped-run",
          __openclaw: {
            id: messageId,
            seq: 4,
            runId: "stopped-run",
            truncated: true,
            reason: "oversized",
          },
        },
      ];
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-recovered-stopped",
            label: "Recovered stopped reply",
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
        deferredMethods: ["chat.message.get"],
        methodResponses: { "chat.history": prepareChatHistoryFixture(messages) },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await gateway.waitForRequest("chat.message.get");
      await expect.poll(() => thread.locator(".chat-work-group").count()).toBe(0);
      await captureProof(page, "recovered-stopped-before");
      await gateway.resolveDeferred("chat.message.get", {
        ok: true,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Recovered reasoning." },
            { type: "text", text: "I started checking the frozen notes." },
          ],
          stopReason: "aborted",
          openclawAbort: { aborted: true },
          __openclaw: { id: messageId },
        },
      });
      await thread.getByText("I started checking the frozen notes.", { exact: true }).waitFor();
      await expect.poll(() => thread.locator(".chat-work-group").count()).toBe(0);
      await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(1);
      await captureProof(page, "recovered-stopped-after");
    }));

  it("keeps a thinking-only follow-up read inline after an earlier completed answer", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-thinking-followup";
      const messageId = "thinking-followup";
      const now = Date.now();
      const messages = [
        {
          role: "user",
          content: "Check the notes twice.",
          timestamp: now - 7_000,
          __openclaw: { id: "thinking-followup-prompt", seq: 1 },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "toolCall", id: "read-first", name: "read" }],
          timestamp: now - 6_000,
          stopReason: "toolUse",
          runId: "done-run",
          __openclaw: { id: "read-first", seq: 2, runId: "done-run" },
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "first notes loaded" }],
          timestamp: now - 5_500,
          toolCallId: "read-first",
          toolName: "read",
          isError: false,
          runId: "done-run",
          __openclaw: { id: "first-result", seq: 3, runId: "done-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "First answer." }],
          timestamp: now - 5_000,
          stopReason: "stop",
          runId: "done-run",
          __openclaw: { id: "first-answer", seq: 4, runId: "done-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [
            { type: "toolCall", id: "read-second", name: "read", arguments: { path: "second.md" } },
          ],
          timestamp: now - 4_000,
          stopReason: "toolUse",
          runId: "done-run",
          __openclaw: { id: "read-second", seq: 5, runId: "done-run" },
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "second notes loaded" }],
          timestamp: now - 3_500,
          toolCallId: "read-second",
          toolName: "read",
          isError: false,
          runId: "done-run",
          __openclaw: { id: "second-result", seq: 6, runId: "done-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
          timestamp: now - 3_000,
          runId: "done-run",
          __openclaw: {
            id: messageId,
            seq: 7,
            runId: "done-run",
            truncated: true,
            reason: "oversized",
          },
        },
      ];
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-thinking-followup",
            label: "Thinking-only follow-up",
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
        deferredMethods: ["chat.message.get"],
        methodResponses: { "chat.history": prepareChatHistoryFixture(messages) },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread");
      await gateway.waitForRequest("chat.message.get");
      await gateway.resolveDeferred("chat.message.get", {
        ok: true,
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "Follow-up thinking." }],
          stopReason: "stop",
          __openclaw: { id: messageId },
        },
      });
      await thread.getByText("First answer.", { exact: true }).waitFor();
      await expect.poll(() => thread.locator(".chat-work-group > button").count()).toBe(1);
      const followUp = thread.locator(".chat-tool-row").filter({ hasText: "second.md" });
      await expect.poll(() => followUp.count()).toBe(1);
      await expect
        .poll(() => thread.locator(".chat-work-group").textContent())
        .not.toContain("second.md");
      await captureProof(page, "thinking-only-followup");
    }));

  it.each([
    {
      kind: "commentary",
      resolved: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Recovered commentary.",
            textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
          },
          {
            type: "toolCall",
            id: "recovered-read-commentary",
            name: "read",
            arguments: { path: "recovered.md" },
          },
        ],
        stopReason: "toolUse",
      },
      waitFor: "Recovered commentary.",
      toolRows: 1,
    },
    {
      kind: "tool-use",
      resolved: {
        role: "assistant",
        content: [{ type: "toolCall", id: "recovered-read", name: "read" }],
        stopReason: "toolUse",
      },
      waitFor: null,
      toolRows: 1,
    },
    {
      kind: "thinking-only",
      resolved: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Recovered thinking." }],
        stopReason: "stop",
      },
      waitFor: null,
      toolRows: 0,
    },
  ])(
    "leaves an unanswered turn inline when a recovered row is $kind",
    ({ kind, resolved, waitFor, toolRows }) =>
      suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
        const sessionKey = `agent:main:dashboard:worked-fold-unanswered-${kind}`;
        const messageId = `unanswered-${kind}`;
        const now = Date.now();
        const messages = [
          {
            role: "user",
            content: "Recover this reply.",
            timestamp: now - 5_000,
            __openclaw: { id: `unanswered-prompt-${kind}`, seq: 1 },
          },
          {
            role: "assistant",
            ...provider,
            content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
            timestamp: now - 4_000,
            __openclaw: { id: messageId, seq: 2, truncated: true, reason: "oversized" },
          },
        ];
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessionInfo: { reasoningLevel: "on" },
          sessions: [
            {
              key: sessionKey,
              sessionId: `worked-fold-unanswered-${kind}`,
              label: `Unanswered ${kind}`,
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
          deferredMethods: ["chat.message.get"],
          methodResponses: { "chat.history": prepareChatHistoryFixture(messages) },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const thread = page.locator(".chat-thread");
        await gateway.waitForRequest("chat.message.get");
        await gateway.resolveDeferred("chat.message.get", {
          ok: true,
          message: { ...resolved, __openclaw: { id: messageId } },
        });
        if (waitFor) {
          await thread.getByText(waitFor, { exact: true }).waitFor();
        }
        await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(toolRows);
        await expect.poll(() => thread.locator(".chat-work-group").count()).toBe(0);
        await captureProof(page, `unanswered-recovered-${kind}`);
      }),
  );

  it("keeps a same-run Sign in card visible with tools hidden", () =>
    suite.withPage({ viewport, colorScheme: "light" }, async ({ page }) => {
      const sessionKey = "agent:main:dashboard:worked-fold-hidden-connect";
      const now = Date.now();
      const messages = [
        {
          role: "user",
          content: "Check the release checklist.",
          timestamp: now - 6_000,
          __openclaw: { id: "hidden-connect-prompt", seq: 1 },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "toolCall", id: "read-checklist", name: "read" }],
          timestamp: now - 5_000,
          stopReason: "toolUse",
          runId: "work-run",
          __openclaw: { id: "hidden-connect-read", seq: 2, runId: "work-run" },
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "checklist.md loaded" }],
          timestamp: now - 4_500,
          toolCallId: "read-checklist",
          toolName: "read",
          isError: false,
          runId: "work-run",
          __openclaw: { id: "hidden-connect-result", seq: 3, runId: "work-run" },
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "Sign-in required." }],
          timestamp: now - 4_000,
          toolCallId: "fieldnotes",
          toolName: "fieldnotes__list_items",
          isError: true,
          details: {
            mcpConnect: {
              serverName: "Fieldnotes",
              authorizationUrl: "https://accounts.fieldnotes.example/sign-in",
            },
          },
          runId: "work-run",
          __openclaw: { id: "hidden-connect-card", seq: 4, runId: "work-run" },
        },
        {
          role: "assistant",
          ...provider,
          content: [{ type: "text", text: "Sign in to continue." }],
          timestamp: now - 3_000,
          stopReason: "stop",
          runId: "work-run",
          __openclaw: { id: "hidden-connect-answer", seq: 5, runId: "work-run" },
        },
      ];
      await installMockGateway(page, {
        sessionKey,
        sessionInfo: { reasoningLevel: "on" },
        sessions: [
          {
            key: sessionKey,
            sessionId: "worked-fold-hidden-connect",
            label: "Hidden tools connect",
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
      await thread.getByText("Sign in to continue.", { exact: true }).waitFor();
      const trigger = page.getByRole("button", { name: /^Actions for / });
      await trigger.click();
      await page.getByRole("menuitem", { name: "View", exact: true }).click();
      await page.getByRole("menuitemcheckbox", { name: "Tool calls", exact: true }).click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      const connect = thread.getByRole("region", { name: "Sign in to Fieldnotes" });
      await expect.poll(() => thread.locator(".chat-tool-row").count()).toBe(0);
      await expect.poll(() => connect.count()).toBe(1);
      await expect.poll(() => connect.first().isVisible()).toBe(true);
      await captureProof(page, "hidden-tools-connect");
    }));
});

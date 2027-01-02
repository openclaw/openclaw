import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContextOptions, Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { projectChatDisplayMessages } from "../../../src/gateway/chat-display-projection.js";
import { createNestedToolActivity } from "../../../src/sessions/nested-tool-activity.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI agent run transcript",
  startServerBeforeBrowser: true,
  trackBrowserContexts: true,
});

function transcriptMessage(
  role: "assistant" | "toolResult" | "user",
  content: unknown,
  runId: string,
  id: string,
  seq: number,
) {
  return {
    role,
    content,
    timestamp: Date.UTC(2026, 7, 19, 12, 0, seq),
    __openclaw: role === "user" ? { id, idempotencyKey: runId, seq } : { id, runId, seq },
  };
}

async function expectCount(target: Locator, count: number) {
  expect(await target.count()).toBe(count);
}

function activeRun(runId: string, text = "") {
  return {
    inFlightRun: { runId, text },
    sessionInfo: { activeRunIds: [runId], hasActiveRun: true, key: "agent:main:main" },
  };
}

async function openTranscript(
  scenario: Parameters<typeof installMockGateway>[1],
  options: BrowserContextOptions = {},
) {
  const context = await suite.newBrowserContext({
    viewport: { height: 900, width: 1200 },
    ...options,
  });
  const page = await context.newPage();
  const gateway = await installMockGateway(page, scenario);
  await page.goto(`${suite.server.baseUrl}chat`);
  return { page, gateway };
}

async function flushSnapshot(page: Page) {
  await page.evaluate(async () => {
    const pane = document.querySelector(".chat-pane-cache__pane--active");
    await Reflect.get(pane!, "sessionSnapshotStore").flush();
  });
}

suite.define(() => {
  it("shows measured generation speed only in completed reply details", async () => {
    const runId = "local-model-speed";
    const otherRunId = "unmeasured-model-speed";
    const messages = projectChatDisplayMessages([
      transcriptMessage("user", "How should I tune a local model?", runId, "request", 1),
      {
        ...transcriptMessage(
          "assistant",
          "Measure prompt processing and generation separately. A cold start can delay the first token without slowing generation.",
          runId,
          "reply",
          2,
        ),
        model: "qwen3.5:9b",
        usage: { input: 4800, output: 190, generationTokensPerSecond: 38 },
      },
      transcriptMessage("user", "Does every backend report timing?", otherRunId, "next", 3),
      {
        ...transcriptMessage(
          "assistant",
          "No. Some backends report token counts only.",
          otherRunId,
          "other",
          4,
        ),
        model: "opaque-provider",
        usage: { input: 5000, output: 12 },
      },
    ]);
    const { page } = await openTranscript({ historyMessages: messages }, { locale: "en-US" });
    await page.getByText("No. Some backends report token counts only.", { exact: true }).waitFor();
    const first = page.locator(".chat-group.assistant").first();
    await first.hover();
    const rate = page.getByText("38 tok/s", { exact: true });
    expect(await rate.isVisible()).toBe(false);
    await first.locator(".msg-meta__summary").click();
    const output = first.getByText("↓190", { exact: true });
    await output.waitFor();
    await rate.waitFor();
    expect(
      await first.locator(".msg-meta__details").getByText("38 tok/s", { exact: true }).count(),
    ).toBe(1);
    const frame = await takeControlUiScreenshotFrame(
      page,
      page.locator("openclaw-app"),
      [first, output],
      { animations: "disabled" },
    );
    await writeFile(path.join(suite.artifactDir, "details-after.png"), frame.png);
    await page.keyboard.press("Escape");
    await rate.waitFor({ state: "hidden" });
    const second = page.locator(".chat-group.assistant").nth(1);
    await second.hover();
    await second.locator(".msg-meta__summary").click();
    await second.getByText("↓12", { exact: true }).waitFor();
    expect(await second.locator(".msg-meta__rate").count()).toBe(0);
  });

  it("reconciles a cached failure resolved while away from the session", async () => {
    const key = "agent:main:main";
    const runId = "cached-failure";
    const user = transcriptMessage("user", "Check the saved result.", runId, "request", 1);
    const summary = "Synthetic check failed before a reply.";
    const session = {
      key,
      sessionId: "cached-notice-session",
      kind: "direct",
      status: "failed",
      lastRunId: runId,
    };
    const messages = [
      user,
      {
        role: "custom",
        customType: "run-failed-before-reply",
        content: summary,
        openclawRunError: { runId, summary },
        __openclaw: { id: "failure", seq: 2, runId },
        timestamp: user.timestamp + 1,
      },
    ];
    const { page, gateway } = await openTranscript({
      sessionKey: key,
      sessions: [session],
      authMethod: "trusted-proxy",
      authMode: "trusted-proxy",
      subscriptionInitialHistory: false,
      heldMethods: ["chat.startup"],
      historyMessages: messages,
      methodResponses: {
        "chat.startup": { messages, sessionId: session.sessionId, sessionInfo: session },
      },
    });
    await gateway.waitForRequest("chat.startup");
    await gateway.resolveDeferred("chat.startup");
    const failure = page.locator(".chat-run-failure");
    const title = failure.getByText("Couldn’t finish this reply", { exact: true });
    await title.waitFor();
    expect(await failure.textContent()).not.toContain(summary);
    await flushSnapshot(page);
    await page.reload();
    await title.waitFor();
    await gateway.waitForRequest("chat.startup");
    const answer = "The check completed while you were away.";
    await gateway.resolveDeferred("chat.startup", {
      sessionId: session.sessionId,
      sessionInfo: { ...session, status: "done" },
      messages: [user, transcriptMessage("assistant", answer, runId, "reply", 2)],
    });
    await page.locator(".chat-group.assistant").getByText(answer, { exact: true }).waitFor();
    await failure.waitFor({ state: "detached" });
    expect(await page.getByText("Check the saved result.", { exact: true }).count()).toBe(1);
  });

  it("retains cached commentary while a reloaded run continues streaming", async () => {
    const key = "agent:main:main";
    const runId = "streaming-after-reload";
    const commentary = "Checking the saved workspace state.";
    const messages = [
      transcriptMessage("user", "Continue the check.", runId, "request", 1),
      {
        ...transcriptMessage("assistant", commentary, runId, "commentary", 2),
        channel: "commentary",
      },
    ];
    const session = {
      key,
      sessionId: "cached-stream-session",
      kind: "direct",
      status: "running",
      activeRunIds: [runId],
      hasActiveRun: true,
    };
    const history = {
      messages,
      sessionId: session.sessionId,
      sessionInfo: session,
      inFlightRun: { runId, text: "Draft before reload." },
    };
    const { page, gateway } = await openTranscript({
      sessionKey: key,
      sessions: [session],
      authMethod: "trusted-proxy",
      authMode: "trusted-proxy",
      subscriptionInitialHistory: false,
      heldMethods: ["chat.startup"],
      historyMessages: messages,
      methodResponses: { "chat.startup": history },
    });
    await gateway.waitForRequest("chat.startup");
    await gateway.resolveDeferred("chat.startup");
    const assistant = page.locator(".chat-group.assistant");
    await assistant.getByText("Draft before reload.", { exact: true }).waitFor();
    await flushSnapshot(page);
    await page.reload();
    await assistant.getByText(commentary, { exact: true }).waitFor();
    await gateway.waitForRequest("chat.startup");
    await gateway.resolveDeferred("chat.startup", {
      ...history,
      inFlightRun: { runId, text: "Draft after reload." },
    });
    await assistant.getByText("Draft after reload.", { exact: true }).waitFor();
    const text = "Draft after reload. More detail.";
    await gateway.emitGatewayEvent("chat", {
      sessionKey: key,
      runId,
      state: "delta",
      deltaText: text,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    await assistant.getByText(text, { exact: true }).waitFor();
    expect(await assistant.getByText(commentary, { exact: true }).count()).toBe(1);
    expect(await assistant.getByText("Draft before reload.", { exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Stop", exact: true }).isVisible()).toBe(true);
  });

  it("keeps the run gap between an opening tool and the working indicator", async () => {
    const runId = "tool-then-working";
    const { page } = await openTranscript(
      {
        sessionKey: "agent:main:main",
        historyMessages: [
          transcriptMessage("user", "Check the report.", `${runId}:user`, "request", 1),
          {
            ...transcriptMessage(
              "assistant",
              [
                {
                  type: "toolCall",
                  id: "read-report",
                  name: "edit",
                  arguments: { path: "README.md", oldText: "Draft", newText: "Ready" },
                },
              ],
              runId,
              "tool-call",
              2,
            ),
            stopReason: "toolUse",
          },
          {
            ...transcriptMessage(
              "toolResult",
              [{ type: "text", text: "Done" }],
              runId,
              "tool-result",
              3,
            ),
            toolCallId: "read-report",
            toolName: "edit",
          },
        ],
        ...activeRun(runId),
      },
      { colorScheme: "light", reducedMotion: "reduce" },
    );
    const indicator = page.locator(
      ".chat-agent-run-body > .chat-activity-group:first-child:visible + .chat-working-indicator",
    );
    await indicator.waitFor();
    const gap = await indicator.evaluate((element) => {
      const opening = element.previousElementSibling!;
      return element.getBoundingClientRect().top - opening.getBoundingClientRect().bottom;
    });
    expect(gap).toBeCloseTo(16, 1);
  });

  it("collapses nested tool activity after commentary across history reload", async () => {
    const runId = "nested-run";
    const commentary = "I’ll inspect the workspace first.";
    const calls = ["read", "exec", "sessions_history"].flatMap((name, index) => {
      const seq = 3 + index * 2;
      const parentId = `parent-${index}`;
      const childId = `child-${index}`;
      const idempotencyKey = `attempt:${childId}`;
      const parentContent = [
        { type: "toolCall", id: parentId, name: "exec", arguments: {} },
        { type: "toolResult", toolCallId: parentId, name: "exec", content: "Done" },
      ];
      return [
        transcriptMessage("assistant", parentContent, runId, parentId, seq),
        {
          ...createNestedToolActivity({
            runId,
            scopeId: "attempt",
            afterEntryId: parentId,
            startOrder: index,
            parentToolCallId: parentId,
            toolCallId: childId,
            toolName: name,
            input: {},
            result: { content: [{ type: "text", text: "Done" }] },
            isError: false,
            startedAt: Date.UTC(2026, 7, 19, 12, 0, seq + 1),
            timestamp: Date.UTC(2026, 7, 19, 12, 0, seq + 1),
          }),
          idempotencyKey,
          __openclaw: { id: childId, seq: seq + 1, idempotencyKey },
        },
      ];
    });
    const { page } = await openTranscript(
      {
        historyMessages: [
          transcriptMessage("user", "Inspect the workspace.", `${runId}:user`, "user", 1),
          transcriptMessage("assistant", commentary, runId, "commentary", 2),
          ...projectChatDisplayMessages(calls),
        ],
      },
      { colorScheme: "light" },
    );
    await page.getByText(commentary, { exact: true }).waitFor();
    const activity = page.locator(".chat-activity-group:not(.chat-work-group)");
    await expect.poll(() => activity.count()).toBe(1);
    await activity.waitFor({ state: "visible" });
    expect(
      await activity.evaluate((element) => {
        const preceding =
          element.previousElementSibling ??
          element
            .closest(".chat-virtual-row")!
            .previousElementSibling!.querySelector(".chat-agent-run-body")!.lastElementChild!;
        return element.getBoundingClientRect().top - preceding.getBoundingClientRect().bottom;
      }),
    ).toBeCloseTo(8, 1);
    const summary = activity.locator(".chat-activity-group__summary");
    expect(await summary.getAttribute("aria-expanded")).toBe("false");
    expect(await activity.locator(".chat-activity-group__body").isVisible()).toBe(false);
    await summary.click();
    expect(await summary.getAttribute("aria-expanded")).toBe("true");
    expect(await activity.locator(".chat-activity-group__body").isVisible()).toBe(true);
    await page.reload();
    await expect.poll(() => activity.count()).toBe(1);
    expect(await summary.getAttribute("aria-expanded")).toBe("false");
    await expectCount(page.getByText(commentary, { exact: true }), 1);
  });

  it("keeps same-run events from another session out of the selected transcript", async () => {
    const runId = "run-shared-across-session-events";
    const selectedText = "Selected session stream stays in its own row.";
    const wrongSessionText = "Wrong session content must never enter this transcript. ".repeat(12);
    const { page, gateway } = await openTranscript({
      historyMessages: [
        transcriptMessage("user", "Earlier prompt", "run-earlier:user", "user-earlier", 1),
        transcriptMessage("assistant", "Earlier answer", "run-earlier", "assistant-earlier", 2),
      ],
      ...activeRun(runId, selectedText),
    });
    await page.getByText(selectedText, { exact: true }).waitFor();
    const inactiveSessionKey = "agent:main:inactive-session";
    const event = {
      message: { role: "assistant", content: [{ type: "text", text: wrongSessionText }] },
      runId,
      sessionKey: inactiveSessionKey,
    };
    await gateway.emitGatewayEvent("chat", {
      ...event,
      deltaText: wrongSessionText,
      state: "delta",
    });
    await gateway.emitGatewayEvent("chat", { ...event, state: "final" });

    await expect.poll(() => page.getByText(wrongSessionText, { exact: true }).count()).toBe(0);
    await expect.poll(() => page.getByText(selectedText, { exact: true }).count()).toBe(1);
    const hasOverlap = await page.locator(".chat-virtual-row").evaluateAll((rows) => {
      const bounds = rows
        .map((row) => row.getBoundingClientRect())
        .filter((rect) => rect.bottom > rect.top)
        .toSorted((left, right) => left.top - right.top);
      return bounds.slice(1).some((current, index) => {
        const previous = bounds[index];
        return previous !== undefined && current.top < previous.bottom - 0.5;
      });
    });
    expect(hasOverlap).toBe(false);
  });
});

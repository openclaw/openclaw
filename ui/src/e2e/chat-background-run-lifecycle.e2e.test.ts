import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectChatDisplayMessages } from "../../../src/gateway/chat-display-projection.ts";
import { MemoryCliSessionHistoryIndex } from "../../../src/gateway/cli-session-history-index-memory.ts";
import { mergeImportedChatHistoryMessages } from "../../../src/gateway/cli-session-history.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Background run lifecycle",
  trackBrowserContexts: true,
});
suite.define(() => {
  it("removes a settled silent CLI command without leaving an activity row", async () => {
    const sessionKey = "agent:main:main";
    const runId = "completion-check";
    const now = Date.UTC(2026, 11, 11, 18, 17);
    const answer = "The preview is ready and the checks passed.";
    const command = "git status --short";
    const session = {
      key: sessionKey,
      sessionId: "completion-history",
      kind: "direct",
      status: "running",
      hasActiveRun: true,
      activeRunIds: [runId],
      updatedAt: now,
    };
    const delivered = {
      role: "assistant",
      model: "delivery-mirror",
      provider: "openclaw",
      content: [{ type: "text", text: answer }],
      stopReason: "stop",
      timestamp: now - 3_000,
      __openclaw: { id: "delivery", runId: "notification", seq: 1 },
    };
    const nativeCheck = {
      role: "assistant",
      provider: "claude-cli",
      stopReason: "toolUse",
      timestamp: now,
      __openclaw: {
        id: "native-check",
        externalId: "native-check",
        importedFrom: "claude-cli",
        turnExternalId: "wake",
        cliSessionId: "native-session",
      },
      content: [
        { type: "toolcall", id: "check", name: "exec", arguments: { command } },
        { type: "tool_result", tool_use_id: "check", name: "exec", content: "Clean" },
      ],
    };
    const terminal = {
      role: "assistant",
      content: [{ type: "text", text: "NO_REPLY" }],
      stopReason: "end_turn",
      timestamp: now + 1,
      __openclaw: {
        id: "native-final",
        externalId: "native-final",
        importedFrom: "claude-cli",
        turnExternalId: "wake",
        cliSessionId: "native-session",
      },
    };
    const snapshot = (finished: boolean) =>
      projectChatDisplayMessages(
        mergeImportedChatHistoryMessages(
          {
            localMessages: [delivered],
            importedMessages: finished ? [nativeCheck, terminal] : [nativeCheck],
          },
          new MemoryCliSessionHistoryIndex(),
        ),
      );
    const messages = snapshot(false);
    const history = { messages, sessionId: session.sessionId, sessionInfo: session };
    await suite.withPage({ viewport: { width: 1100, height: 760 } }, async ({ context, page }) => {
      await page.clock.setFixedTime(now + 5_000);
      const fixture = {
        sessionKey,
        historyMessages: messages,
        subscriptionInitialHistory: false,
      };
      const gateway = await installMockGateway(page, {
        ...fixture,
        sessions: [session],
        methodResponses: { "chat.startup": history, "chat.history": history },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const pane = page.locator(".chat-pane-cache__pane--active");
      const reply = pane.getByText(answer, { exact: true });
      await reply.waitFor();
      const stop = pane.getByRole("button", { name: "Stop", exact: true });
      await stop.waitFor();
      await pane.locator(".chat-activity-group").first().waitFor();
      const finished = {
        ...history,
        messages: snapshot(true),
        sessionInfo: {
          ...session,
          status: "done",
          hasActiveRun: false,
          activeRunIds: [],
          lastRunId: runId,
        },
      };
      await gateway.setMethodResponse("chat.startup", finished);
      await gateway.setMethodResponse("chat.history", finished);
      expect(finished.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            __openclaw: expect.objectContaining({ id: "native-check", silentTurnActivity: true }),
          }),
        ]),
      );
      await gateway.emitGatewayEvent("chat", { sessionKey, runId, seq: 2, state: "final" });
      await stop.waitFor({ state: "hidden" });
      await expect.poll(() => pane.locator(".chat-activity-group").count()).toBe(0);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const frame = await takeControlUiScreenshotFrame(page, pane, [reply], {
          animations: "disabled",
        });
        await writeFile(join(suite.artifactDir, "silent-completion.png"), frame.png);
      }
      expect(await pane.getByText(command, { exact: true }).count()).toBe(0);
      const reopened = await context.newPage();
      await installMockGateway(reopened, {
        ...fixture,
        historyMessages: finished.messages,
        sessions: [finished.sessionInfo],
        methodResponses: { "chat.startup": finished, "chat.history": finished },
      });
      await reopened.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await reopened.getByText(answer, { exact: true }).waitFor();
      expect(await reopened.locator(".chat-activity-group").count()).toBe(0);
      expect(await reopened.getByText(command, { exact: true }).count()).toBe(0);
      expect(await reopened.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0);
    });
  });

  it.each(["agent:main:main", "agent:main:dashboard:00000000-0000-4000-8000-000000000002"])(
    "keeps a background tool run active through compaction and settles its final in %s",
    async (sessionKey) => {
      const runId = "background-check";
      const timestamp = Date.now();
      const session = {
        key: sessionKey,
        sessionId: "background-session",
        kind: "direct",
        status: "running",
        hasActiveRun: true,
        activeRunIds: [runId],
        updatedAt: timestamp,
      };
      const messages = [
        {
          role: "assistant",
          content: "The workspace check is continuing.",
          stopReason: "stop",
          timestamp: timestamp - 3000,
          __openclaw: { id: "previous-answer", seq: 1, runId: "previous-run" },
        },
        {
          role: "system",
          timestamp: timestamp - 2000,
          __openclaw: {
            kind: "compaction",
            id: "compact",
            seq: 2,
            tokensBefore: 251440,
            tokensAfter: 67702,
          },
        },
        {
          role: "assistant",
          stopReason: "toolUse",
          timestamp: timestamp - 1000,
          content: [
            { type: "toolCall", id: "inspect", name: "read", arguments: { path: "README.md" } },
          ],
          __openclaw: { id: "tool-call", seq: 3, runId },
        },
        {
          role: "toolResult",
          toolCallId: "inspect",
          toolName: "read",
          timestamp,
          content: [
            { type: "text", text: "Workspace inspection finished; continuing verification." },
          ],
          __openclaw: { id: "tool-result", seq: 4, runId },
        },
      ];
      const history = {
        messages,
        sessionId: session.sessionId,
        sessionInfo: session,
        inFlightRun: null,
      };
      const context = await suite.newBrowserContext({ viewport: { width: 1200, height: 900 } });
      const page = await context.newPage();
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [session],
        historyMessages: messages,
        subscriptionInitialHistory: false,
        methodResponses: { "chat.startup": history, "chat.history": history },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread-inner");
      const savings = page.getByText("saved 183.7k tokens (73.1%)", { exact: true });
      const working = page.locator(".chat-working-indicator");
      await thread.locator(".chat-compaction-activity summary").click();
      await savings.waitFor();
      await working.waitFor();
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const frame = await takeControlUiScreenshotFrame(page, thread, [savings, working], {
        animations: "disabled",
      });
      await writeFile(
        join(
          suite.artifactDir,
          sessionKey === "agent:main:main" ? "background-running.png" : "dashboard-running.png",
        ),
        frame.png,
      );
      expect(await thread.getByText("Interrupted", { exact: true }).count()).toBe(0);
      expect((await gateway.getRequests("chat.send")).length).toBe(0);
      const final = {
        role: "assistant",
        content: "All checks completed successfully.",
        stopReason: "stop",
        timestamp: timestamp + 1000,
        __openclaw: { id: "final", seq: 5, runId, runTerminal: true },
      };
      const finishedSession = {
        ...session,
        status: "done",
        hasActiveRun: false,
        activeRunIds: [],
        lastRunId: runId,
      };
      const finished = { ...history, messages: [...messages, final], sessionInfo: finishedSession };
      await gateway.setMethodResponse("chat.startup", finished);
      await gateway.setMethodResponse("chat.history", finished);
      await gateway.emitChatFinal({ runId, text: "All checks completed successfully." });
      await thread
        .locator(".chat-text")
        .getByText("All checks completed successfully.", { exact: true })
        .waitFor();
      await expect.poll(() => working.count()).toBe(0);
      expect(await thread.getByText("Interrupted", { exact: true }).count()).toBe(0);
    },
  );
});

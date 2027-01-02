import type { Page } from "playwright";
import { expect, it } from "vitest";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expectCount, expectVisible } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Deferred steering custody" });

async function verifyCustody(page: Page) {
  const sessionKey = "agent:main:main";
  const runId = "active-run";
  const timestamp = Date.now();
  const progress = "Checking the shared queue now.";
  const messages = [
    {
      role: "user",
      content: "Investigate the shared chat state",
      timestamp,
      __openclaw: { id: "original", seq: 1, idempotencyKey: runId + ":user" },
    },
  ];
  const sessionInfo = {
    key: sessionKey,
    sessionId: "session:" + sessionKey,
    kind: "direct",
    hasActiveRun: true,
    activeRunIds: [runId],
    status: "running",
    startedAt: timestamp,
  };
  const history = {
    ...prepareChatHistoryFixture(messages),
    sessionId: sessionInfo.sessionId,
    sessionInfo,
    inFlightRun: { runId, text: progress, startedAt: timestamp },
  };
  const gateway = await installMockGateway(page, {
    sessionKey,
    historyMessages: messages,
    sessionInfo,
    inFlightRun: history.inFlightRun,
  });
  await page.goto(`${suite.server.baseUrl}settings/appearance`);
  await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
  await page.locator('[data-test-id="send-shortcut-enter"]').click();
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  const composer = page.locator(".agent-chat__input textarea");
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await stop.waitFor();
  await gateway.emitGatewayEvent("chat", {
    sessionKey,
    runId,
    state: "delta",
    message: { role: "assistant", content: progress },
  });
  await page.locator(".chat-bubble").getByText(progress, { exact: true }).waitFor();
  const correction = "This also happens outside Claude CLI";
  const bubble = page.locator(".chat-group.user .chat-bubble", { hasText: correction });
  const steering = page.locator('.chat-group.user .chat-bubble[data-steering="true"]', {
    hasText: correction,
  });
  await composer.fill(correction);
  await gateway.deferNext("chat.send");
  await composer.press("Control+Enter");
  const queued = page.locator(".chat-queue__item", { hasText: correction });
  const sent = await gateway.waitForRequest("chat.send");
  expect(sent.params).toMatchObject({ queueMode: "steer" });
  const pendingRunId = (sent.params as { idempotencyKey: string }).idempotencyKey;
  await gateway.resolveDeferred("chat.send", { runId: pendingRunId, status: "started" });
  await expectCount(steering, 1);
  await expectCount(bubble, 1);
  await expectCount(queued, 0);
  await gateway.setMethodResponse("chat.history", {
    ...history,
    inputReceipts: [{ runId: pendingRunId, state: "pending", queued: true }],
    pendingInputs: {
      items: [
        {
          id: "deferred-correction",
          runId: pendingRunId,
          acceptedAt: Date.now(),
          state: "queued",
          queued: true,
          message: { role: "user", content: correction, timestamp: Date.now() },
        },
      ],
      total: 1,
      queuedCount: 1,
    },
  });
  const reads = (await gateway.getRequests("chat.history")).length;
  await gateway.emitGatewayEvent("sessions.changed", {
    ...sessionInfo,
    sessionKey,
    reason: "agent.input.settled",
    updatedAt: Date.now(),
  });
  await gateway.waitForRequest("chat.history", { after: reads });
  await expectCount(queued, 1);
  await expectCount(bubble, 0);
  await expectVisible(stop);
}

suite.define(() => {
  it("steers the older tied input on empty Enter after Earlier replaces queue discovery", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const sessionKey = "agent:main:main";
      const sessionId = "session:" + sessionKey;
      const startedAt = Date.now() - 1_000;
      const sessionInfo = {
        key: sessionKey,
        sessionId,
        kind: "direct",
        status: "running",
        hasActiveRun: true,
        activeRunIds: ["active-run"],
      };
      const history = {
        ...prepareChatHistoryFixture([
          { role: "user", content: "Review the changes", timestamp: startedAt },
        ]),
        sessionId,
        sessionInfo,
        inFlightRun: { runId: "active-run", text: "Reviewing the changes.", startedAt },
      };
      const queued = (id: string, runId: string) => ({
        id,
        runId,
        acceptedAt: startedAt + 1,
        queued: true,
        state: "queued",
        message: { role: "user", content: id },
      });
      const first = queued("z-first", "run-A");
      const second = queued("a-second", "run-B");
      const cancelled = Array.from({ length: 19 }, (_, i) => ({
        id: `saved-${i}`,
        state: "cancelled",
        acceptedAt: startedAt + 2 + i,
        message: { role: "user", content: `Cancelled follow-up ${i}` },
      }));
      const counts = { total: 21, queuedCount: 2 };
      const latest = {
        ...history,
        pendingInputs: { ...counts, items: [second, ...cancelled], nextBefore: 2 },
      };
      const older = {
        sessionId,
        pendingInputs: { ...counts, items: [first] },
        inputReceipts: [{ runId: "run-B", state: "pending", queued: true }],
      };
      const match = { sessionKey, agentId: "main", pendingBefore: 2, inputRunIds: ["run-B"] };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [sessionInfo],
        historyMessages: history.messages,
        deferredRequests: [{ method: "chat.history", match }],
        methodResponses: {
          "chat.startup": latest,
          "chat.history": {
            cases: [
              { match, response: older },
              { match: {}, response: latest },
            ],
          },
          "chat.steerNow": { status: "queued", reason: "busy" },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("chat.history", { match });
      const rows = page.locator(".chat-queue__item:visible");
      await rows.getByText("a-second", { exact: true }).waitFor();
      await page.locator(".chat-thread").hover();
      await page.mouse.wheel(0, -10000);
      await page.getByRole("button", { name: "Show earlier unsent messages", exact: true }).click();
      await gateway.waitForRequest("chat.history", { match, after: 1 });
      await rows.getByText("z-first", { exact: true }).waitFor();
      await gateway.resolveDeferred(
        "chat.history",
        {
          ...older,
          pendingInputs: {
            total: 21,
            queuedCount: 1,
            items: [{ ...first, queued: undefined, state: "cancelled" }],
          },
        },
        { match },
      );

      await expectCount(rows, 2);
      expect(await rows.locator(".chat-queue__text").allTextContents()).toEqual([
        "z-first",
        "a-second",
      ]);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const composer = page.locator(".agent-chat__input textarea");
      expect(await composer.inputValue()).toBe("");
      await composer.press("Enter");
      await gateway.waitForRequest("chat.steerNow");
      expect((await gateway.getRequests("chat.steerNow")).map((request) => request.params)).toEqual(
        [expect.objectContaining({ sessionKey, sessionId, runId: "run-A", retryQueued: true })],
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("moves a deferred steer into the queue on custody publication without another reply", () =>
    suite.withPage({ viewport: { width: 393, height: 852 } }, ({ page }) => verifyCustody(page)));
});

import { expect, it } from "vitest";
import { waitForControlUiGatewayReconnecting } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
  reconnectMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { captureUiProofEnabled, requireRecord, requireString } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI composer outbox" });

suite.define(() => {
  it.each([
    { name: "mobile", viewport: { width: 393, height: 852 } },
    { name: "desktop", viewport: { width: 1280, height: 900 } },
  ])(
    "holds messages during suspension and resumes exactly once ($name)",
    async ({ name, viewport }) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        await page.clock.install();
        const sessionKey = "agent:main:main";
        const prompt = "Keep this message queued through the Gateway restart.";
        const gateway = await installMockGateway(page, { sessionKey });
        await page.goto(suite.server.baseUrl + "chat");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.waitFor();
        await gateway.waitForRequest("sessions.messages.subscribe");
        await pauseVirtualClock(page);
        await gateway.setMethodResponse("chat.send", {
          __mockError: {
            code: "UNAVAILABLE",
            message: "chat.send unavailable during gateway suspension",
            retryable: true,
            retryAfterMs: 500,
            details: { reason: "gateway-suspending", phase: "draining" },
          },
        });
        await gateway.emitGatewayEvent("gateway.suspension", { phase: "draining" });
        await composer.fill(prompt);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await page.clock.runFor(2_000);
        const queue = page.locator(".chat-queue__item");
        await queue.getByText(prompt, { exact: true }).waitFor();
        if (captureUiProofEnabled) {
          await page.screenshot({ path: suite.artifactDir + "/" + name + "-suspended.png" });
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await composer.inputValue()).toBe("");
        expect(await queue.count()).toBe(1);
        expect(
          await page
            .getByText("The Gateway asked us to retry this message shortly.", { exact: true })
            .count(),
        ).toBe(0);

        await gateway.setMethodResponse("chat.send", { status: "started", messageSeq: 1 });
        await gateway.emitGatewayEvent("gateway.suspension", { phase: "accepting" });
        await page.clock.resume();
        const request = await gateway.waitForRequest("chat.send");
        const runId = requireString(
          requireRecord(request.params).idempotencyKey,
          "resumed send id",
        );
        const message = {
          role: "user",
          content: prompt,
          __openclaw: { id: "restart-queued-message", seq: 1, idempotencyKey: runId + ":user" },
        };
        await gateway.setMethodResponse("chat.history", {
          sessionId: "session:" + sessionKey,
          sessionInfo: {
            key: sessionKey,
            sessionId: "session:" + sessionKey,
            hasActiveRun: false,
            status: "done",
          },
          messages: [message],
          inputReceipts: [
            { runId, state: "consumed", consumedByEventId: "restart-queued-message" },
          ],
        });
        await gateway.emitGatewayEvent("session.message", {
          sessionKey,
          message,
          messageId: "restart-queued-message",
          messageSeq: 1,
          clientRunId: runId,
        });
        await page.locator(".chat-group.user").getByText(prompt, { exact: true }).waitFor();
        await queue.waitFor({ state: "detached" });
        await reconnectMockGateway(page, gateway);
        await page.locator(".chat-group.user").getByText(prompt, { exact: true }).waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        expect(await page.getByText(prompt, { exact: true }).count()).toBe(1);
        if (captureUiProofEnabled) {
          await page.screenshot({ path: suite.artifactDir + "/" + name + "-resumed.png" });
        }
      });
    },
  );

  it("keeps server-queued inputs in the composer through reconnect until consumption or cancellation", async () => {
    const contextOptions = {
      serviceWorkers: "block" as const,
      viewport: { width: 1280, height: 900 },
      ...(captureUiProofEnabled
        ? { recordVideo: { dir: suite.artifactDir, size: { width: 1280, height: 900 } } }
        : {}),
    };
    const video = await suite.withPage(contextOptions, async ({ page }) => {
      const sessionKey = "agent:main:main";
      const sessionId = "session:" + sessionKey;
      const prompt = "Please also review the installation notes.";
      const gateway = await installMockGateway(page, {
        sessionKey,
        featureMethods: [...defaultControlUiFeatureMethods, "chat.pendingInputs.dismiss"],
        models: [{ id: "fixture-model", name: "Fixture model", provider: "fixture" }],
        agentModel: "fixture/fixture-model",
      });
      const finished = new Set<string>();
      page.on("requestfinished", (request) => finished.add(request.url()));
      await page.goto(suite.server.baseUrl + "chat");
      await gateway.waitForRequest("sessions.messages.subscribe");
      await page.locator('link[rel="modulepreload"][href*="/chat-effort-picker-panel-"]').waitFor({
        state: "attached",
      });
      const idleBatch = await page.evaluate(() =>
        Array.from(
          document.head.querySelectorAll<HTMLLinkElement>('link[fetchpriority="low"]'),
          (link) => link.href,
        ),
      );
      await expect.poll(() => idleBatch.filter((url) => !finished.has(url))).toEqual([]);
      await page.context().setOffline(true);
      await gateway.setOnline(false);
      await page.locator(".agent-chat__input--offline").waitFor();
      await waitForControlUiGatewayReconnecting(page);

      const statusBand = page.locator(".agent-chat__composer-status-band");
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      expect(await statusBand.count()).toBe(0);
      await composer.fill(prompt);
      expect(await statusBand.count()).toBe(0);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const queue = page.locator(".chat-queue__item");
      await queue.getByText(prompt, { exact: true }).waitFor();
      expect(await queue.count()).toBe(1);
      await queue.getByText("Waiting for reconnect", { exact: true }).waitFor();
      expect(
        await page.locator(".chat-group.user").getByText(prompt, { exact: true }).count(),
      ).toBe(0);
      expect(await composer.inputValue()).toBe("");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      expect(await statusBand.count()).toBe(0);

      await gateway.deferNext("chat.send");
      await page.context().setOffline(false);
      await gateway.setOnline(true);
      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({ sessionKey, message: prompt });
      const runId = requireString(requireRecord(request.params).idempotencyKey, "queued send id");
      const pendingMessage = {
        role: "user",
        content: prompt,
        timestamp: Date.now(),
        __openclaw: { id: "pending:composer-queued-input" },
      };
      const pending = {
        id: "composer-queued-input",
        runId,
        state: "queued",
        queued: true,
        acceptedAt: pendingMessage.timestamp,
        message: pendingMessage,
      };
      const history = {
        sessionId,
        messages: [],
        sessionInfo: { key: sessionKey, sessionId, hasActiveRun: false, status: "done" },
      };
      const queuedHistory = {
        ...history,
        pendingInputs: { items: [pending], total: 1, queuedCount: 1 },
        inputReceipts: [{ runId, state: "pending", queued: true }],
      };
      await gateway.setMethodResponse("chat.history", queuedHistory);
      await gateway.setMethodResponse("chat.startup", queuedHistory);
      await gateway.resolveDeferred("chat.send", { runId, status: "queued" });
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey,
        agentId: "main",
        reason: "agent.input.settled",
      });
      // The ACK retires local delivery; the Gateway's pending input owns the queued row.
      await expect
        .poll(() =>
          page
            .locator("openclaw-chat-pane")
            .evaluate(
              (pane) =>
                (pane as HTMLElement & { state: { chatQueue: unknown[] } }).state.chatQueue.length,
            ),
        )
        .toBe(0);
      await queue.getByText(prompt, { exact: true }).waitFor();
      expect(await page.getByText(prompt, { exact: true }).count()).toBe(1);
      expect(await queue.count()).toBe(1);
      expect(
        await page.locator(".chat-group.user").getByText(prompt, { exact: true }).count(),
      ).toBe(0);
      expect(
        await queue.locator(".chat-queue__steer, .chat-queue__retry, .chat-queue__grip").count(),
      ).toBe(0);
      expect(await statusBand.count()).toBe(0);
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/queued-message.png" });
      }

      await reconnectMockGateway(page, gateway);
      await queue.getByText(prompt, { exact: true }).waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      const cancelRunId = "server-queued-other-client";
      const cancelPrompt = "upgrade-notes.pdf";
      const cancelText = "Review these upgrade notes after the current task.";
      const cancelInput = {
        ...pending,
        id: "other-client-input",
        runId: cancelRunId,
        message: {
          role: "user",
          content: [
            { type: "text", text: cancelText },
            {
              type: "attachment",
              attachment: {
                kind: "document",
                label: cancelPrompt,
                url: "/media/upgrade-notes.pdf",
              },
            },
          ],
        },
      };
      const olderText = "An earlier cancelled request.";
      const olderHistory = {
        ...history,
        pendingInputs: {
          items: [
            {
              ...pending,
              id: "earlier-input",
              runId: "earlier-run",
              queued: undefined,
              state: "cancelled",
              message: { role: "user", content: olderText },
            },
          ],
          total: 3,
        },
      };
      const historyResponses = <
        T extends {
          pendingInputs: { total: number; queuedCount: number };
          inputReceipts: unknown[];
        },
      >(
        latest: T,
      ) => ({
        cases: [
          {
            match: { pendingBefore: 21 },
            response: {
              ...olderHistory,
              pendingInputs: {
                ...olderHistory.pendingInputs,
                total: latest.pendingInputs.total,
                queuedCount: latest.pendingInputs.queuedCount,
              },
              // Exact custody receipts cover all requested inputs, independent of pagination.
              inputReceipts: latest.inputReceipts,
            },
          },
          { match: {}, response: latest },
        ],
      });
      await gateway.setMethodResponse(
        "chat.history",
        historyResponses({
          ...history,
          pendingInputs: {
            items: [pending, cancelInput],
            total: 3,
            nextBefore: 21,
            queuedCount: 2,
          },
          inputReceipts: [
            { runId, state: "pending", queued: true },
            { runId: cancelRunId, state: "pending", queued: true },
          ],
        }),
      );
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey,
        agentId: "main",
        reason: "agent.input.settled",
      });
      await page.locator('[data-chat-queue-item="pending-input:other-client-input"]').waitFor();
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/queued-attachment.png" });
      }
      await queue.getByText(cancelText, { exact: true }).waitFor();
      expect(await queue.count()).toBe(2);
      const remove = queue
        .filter({ hasText: cancelText })
        .getByRole("button", { name: "Remove queued message" });
      const otherRemove = queue
        .filter({ hasText: prompt })
        .getByRole("button", { name: "Remove queued message" });
      await gateway.deferNext("chat.abort");
      await remove.click();
      await gateway.waitForRequest("chat.abort");
      if (captureUiProofEnabled) {
        await page.mouse.move(0, 0);
        await page
          .locator(".chat-queue")
          .screenshot({ path: suite.artifactDir + "/queue.png", animations: "disabled" });
      }
      expect(await remove.isDisabled()).toBe(true);
      expect(await remove.locator(".btn__spinner").isVisible()).toBe(true);
      expect(await otherRemove.isEnabled()).toBe(true);
      await gateway.rejectDeferred("chat.abort", {
        message: "Could not cancel the queued message",
      });
      await expect.poll(() => remove.isEnabled()).toBe(true);
      expect(await remove.locator("svg").isVisible()).toBe(true);
      await page.getByRole("button", { name: "Show earlier unsent messages", exact: true }).click();
      await page.locator(".chat-group.user").getByText(olderText, { exact: true }).waitFor();
      expect(await queue.count()).toBe(2);
      expect(await queue.getByText(prompt, { exact: true }).count()).toBe(1);
      expect(await queue.getByText(cancelText, { exact: true }).count()).toBe(1);
      expect(
        await page.locator(".chat-group.user").getByText(prompt, { exact: true }).count(),
      ).toBe(0);
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/queued-attachment-history.png" });
      }

      const promoted = {
        ...pendingMessage,
        __openclaw: { id: "composer-queued-input", seq: 1, idempotencyKey: runId + ":user" },
      };
      await gateway.setMethodResponse(
        "chat.history",
        historyResponses({
          ...history,
          messages: [promoted],
          pendingInputs: { items: [cancelInput], total: 2, nextBefore: 21, queuedCount: 1 },
          // Ordinary consumption deletes the pending row rather than retaining a receipt.
          inputReceipts: [{ runId: cancelRunId, state: "pending", queued: true }],
        }),
      );
      await gateway.emitGatewayEvent("session.message", {
        sessionKey,
        message: promoted,
        messageId: "composer-queued-input",
        messageSeq: 1,
        clientRunId: runId,
      });
      await page
        .locator('.chat-bubble[data-entry-id="composer-queued-input"]')
        .getByText(prompt, { exact: true })
        .waitFor();
      expect(await page.getByText(prompt, { exact: true }).count()).toBe(1);
      expect(await queue.count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      const recentReply = "The earlier installation review is complete. Continuing recent work.";
      const recentHistory = {
        ...history,
        messages: [
          {
            role: "assistant",
            content: recentReply,
            __openclaw: { id: "recent-response", seq: 100 },
          },
        ],
        totalMessages: 100,
        hasMore: true,
        nextOffset: 1,
        olderCursor: "older-outbox-history",
        pendingInputs: { items: [cancelInput], total: 2, nextBefore: 21, queuedCount: 1 },
        inputReceipts: [{ runId: cancelRunId, state: "pending", queued: true }],
      };
      await gateway.setMethodResponse("chat.history", historyResponses(recentHistory));
      // Case-based history responses are not copied into the mock's startup method.
      await gateway.setMethodResponse("chat.startup", recentHistory);
      await reconnectMockGateway(page, gateway);
      await page.locator(".chat-group.assistant").getByText(recentReply, { exact: true }).waitFor();
      if (captureUiProofEnabled) {
        await page.screenshot({
          path: suite.artifactDir + "/queue-after-consumption-reconnect.png",
        });
      }
      expect(await queue.getByText(prompt, { exact: true }).count()).toBe(0);
      expect(await queue.count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      await gateway.deferNext("chat.abort");
      await remove.click();
      const cancellation = await gateway.waitForRequest("chat.abort", { after: 1 });
      expect(cancellation.params).toEqual({
        sessionKey,
        agentId: "main",
        runId: cancelRunId,
        discardPendingInput: true,
      });
      expect(await queue.count()).toBe(1);
      const cancelledHistory = {
        ...history,
        messages: [promoted],
        pendingInputs: {
          items: [
            {
              ...cancelInput,
              queued: undefined,
              state: "cancelled",
              message: { role: "user", content: [], display: false },
            },
          ],
          total: 2,
          nextBefore: 21,
          queuedCount: 0,
        },
        inputReceipts: [{ runId: cancelRunId, state: "pending", cancelled: true }],
      };
      await gateway.setMethodResponse("chat.history", historyResponses(cancelledHistory));
      await gateway.resolveDeferred("chat.abort", { aborted: true, runIds: [cancelRunId] });
      await queue.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Show latest unsent messages", exact: true }).click();
      await page
        .getByRole("button", { name: "Show latest unsent messages", exact: true })
        .waitFor({ state: "detached" });
      const expectRemoved = async () => {
        await page
          .locator('.chat-bubble[data-entry-id="composer-queued-input"]')
          .getByText(prompt, { exact: true })
          .waitFor();
        expect(await queue.count()).toBe(0);
        expect(await page.getByText(cancelText, { exact: true }).count()).toBe(0);
        expect(await page.getByText(cancelPrompt, { exact: true }).count()).toBe(0);
        expect(
          await page
            .getByText("This message was not sent to the agent. Copy it and send again.", {
              exact: true,
            })
            .count(),
        ).toBe(0);
      };
      await expectRemoved();
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/removed-message.png" });
      }
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      await gateway.setMethodResponse("chat.startup", cancelledHistory);
      await reconnectMockGateway(page, gateway);
      await expectRemoved();
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      await page.reload();
      await gateway.waitForRequest("sessions.messages.subscribe");
      await expectRemoved();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/removed-message-after-reload.png" });
      }

      const stopRunId = "ordinary-stopped-input";
      const stopText = "Keep this stopped request available to send again.";
      const stoppedInput = {
        ...pending,
        id: "stopped-input",
        runId: stopRunId,
        queued: undefined,
        message: { role: "user", content: stopText },
      };
      const activeHistory = {
        ...cancelledHistory,
        sessionInfo: {
          ...history.sessionInfo,
          hasActiveRun: true,
          activeRunIds: [stopRunId],
          status: "running",
        },
        inFlightRun: { runId: stopRunId, text: "Preparing the retained request." },
        pendingInputs: {
          ...cancelledHistory.pendingInputs,
          items: [...cancelledHistory.pendingInputs.items, stoppedInput],
          total: 3,
        },
      };
      await gateway.setMethodResponse("chat.history", historyResponses(activeHistory));
      await gateway.setMethodResponse("chat.startup", activeHistory);
      await reconnectMockGateway(page, gateway);
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      await stop.waitFor();

      const stoppedHistory = {
        ...activeHistory,
        sessionInfo: history.sessionInfo,
        inFlightRun: null,
        pendingInputs: {
          ...activeHistory.pendingInputs,
          items: [
            ...cancelledHistory.pendingInputs.items,
            { ...stoppedInput, state: "cancelled", endCause: "user-stop" },
          ],
        },
      };
      await gateway.setMethodResponse("chat.history", historyResponses(stoppedHistory));
      await gateway.setMethodResponse("chat.startup", stoppedHistory);
      await gateway.setMethodResponse("sessions.abort", {
        status: "aborted",
        abortedRunId: stopRunId,
      });
      await stop.click();
      const stopped = await gateway.waitForRequest("sessions.abort");
      expect(stopped.params).toMatchObject({ key: sessionKey, userInitiated: true });
      await stop.waitFor({ state: "detached" });
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey,
        agentId: "main",
        reason: "agent.input.settled",
      });
      await page.getByText(stopText, { exact: true }).waitFor();
      const notice = page.getByText(
        "Canceled before the agent started. Copy the message and send it again.",
        { exact: true },
      );
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/user-stopped-message.png" });
      }
      expect(await notice.count()).toBe(0);
      expect(await page.getByRole("button", { name: "Dismiss all", exact: true }).count()).toBe(0);
      expect(await page.getByRole("button", { name: /Dismiss unsent message/ }).count()).toBe(0);
      expect(stopped.params).toMatchObject({ userInitiated: true });
      expect(await page.getByText(cancelText, { exact: true }).count()).toBe(0);
      expect(await page.getByText(cancelPrompt, { exact: true }).count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/stopped-message-retained.png" });
      }
      await page.reload();
      await gateway.waitForRequest("sessions.messages.subscribe");
      await page.getByText(stopText, { exact: true }).waitFor();
      expect(await notice.count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);

      const externalText = "Keep an externally cancelled request available to send again.";
      const externalHistory = {
        ...stoppedHistory,
        pendingInputs: {
          ...stoppedHistory.pendingInputs,
          total: 4,
          items: [
            ...stoppedHistory.pendingInputs.items,
            {
              ...stoppedInput,
              id: "external-cancelled-input",
              runId: "external-cancelled-run",
              state: "cancelled",
              message: { role: "user", content: externalText },
            },
          ],
        },
      };
      await gateway.setMethodResponse("chat.history", historyResponses(externalHistory));
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey,
        agentId: "main",
        reason: "agent.input.settled",
      });
      await page.getByText(externalText, { exact: true }).waitFor();
      await notice.waitFor();
      expect(await notice.count()).toBe(1);
      await page
        .getByRole("button", {
          name: /Dismiss unsent message: Keep an externally cancelled request/,
        })
        .waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      if (captureUiProofEnabled) {
        await page.screenshot({ path: suite.artifactDir + "/external-cancelled-message.png" });
      }
      return page.video();
    });
    if (captureUiProofEnabled) {
      await video?.saveAs(suite.artifactDir + "/user-stop.webm");
    }
  });
});

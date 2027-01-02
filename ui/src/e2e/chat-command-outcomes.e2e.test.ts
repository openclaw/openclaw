import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  composer as chatComposer,
  newChatPage,
  persistedText,
  transcript as chatTranscript,
} from "./chat-flow-fixtures.test-support.ts";
import {
  createChatFlowE2eSuite,
  installMockGateway,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each([
    {
      command: "steer",
      mode: "steer",
      completed: "Steered.",
    },
    {
      command: "redirect",
      mode: "interrupt",
      requested: "Redirecting…",
      completed: "Redirected.",
    },
  ])(
    "distinguishes /$command acceptance from completion",
    async ({ command, mode, requested, completed }) => {
      const { page } = await newChatPage(suite);
      const runId = "original-run";
      const sessionKey = "agent:main:main";
      const history = {
        historyMessages: [
          persistedText("user", "Compare these release notes.", { id: "original-user", seq: 1 }),
        ],
        inFlightRun: { runId, text: "Reviewing the release notes." },
        sessionInfo: { key: sessionKey, activeRunIds: [runId], hasActiveRun: true },
      };
      const gateway = await installMockGateway(page, history);
      await page.goto(`${suite.server.baseUrl}chat`);
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      await stop.waitFor();
      const composer = chatComposer(page);
      const message = "Focus only on breaking changes.";
      await gateway.deferNext("chat.send");
      await composer.fill(`/${command} ${message}`);
      await composer.press("Control+Enter");
      const sent = await gateway.waitForRequest("chat.send");
      expect(sent.params).toMatchObject({ sessionKey, message, queueMode: mode });
      expect(await page.getByText(completed, { exact: true }).count()).toBe(0);
      const requestRunId = requireString(
        requireRecord(sent.params).idempotencyKey,
        "command request identity",
      );
      await gateway.resolveDeferred("chat.send", { runId: requestRunId, status: "started" });
      if (command === "steer") {
        const waitingGroup = page.locator('.chat-group.user[data-steering="true"]');
        const waiting = waitingGroup.locator('.chat-bubble[data-steering="true"]');
        const prompts = page.locator('.chat-group.user:not([data-steering="true"])');
        await expect.poll(() => waiting.count()).toBe(1);
        expect(await waitingGroup.textContent()).toContain("Steering…");
        expect(await page.locator(".chat-queue__item").count()).toBe(0);
        expect(await prompts.count()).toBe(1);
        const second = "Keep the examples short.";
        await gateway.deferNext("chat.send");
        await composer.fill("/steer " + second);
        await composer.press("Control+Enter");
        const followup = await gateway.waitForRequest("chat.send", { after: 1 });
        const secondRunId = requireString(
          requireRecord(followup.params).idempotencyKey,
          "second correction",
        );
        await gateway.resolveDeferred("chat.send", { runId: secondRunId, status: "started" });
        await expect.poll(() => waiting.count()).toBe(2);
        expect(await waitingGroup.count()).toBe(1);
        expect(await waitingGroup.locator(".chat-send-status").count()).toBe(1);
        expect(await waitingGroup.locator(".chat-avatar").count()).toBeLessThanOrEqual(1);
        expect(await waiting.first().locator('.sr-only[role="status"]').textContent()).toBe(
          "Steering…",
        );
        expect(await waiting.nth(1).locator('.sr-only[role="status"]').count()).toBe(0);
        const firstBox = await waiting.nth(0).boundingBox();
        const secondBox = await waiting.nth(1).boundingBox();
        expect(firstBox && secondBox ? secondBox.y - (firstBox.y + firstBox.height) : -1).toBe(8);
        const reads = (await gateway.getRequests("chat.history")).length;
        await gateway.setMethodResponse("chat.history", {
          ...history,
          messages: history.historyMessages,
          sessionId: "session:" + sessionKey,
          pendingInputs: {
            items: [requestRunId, secondRunId].map((id, index) => ({
              id,
              runId: id,
              acceptedAt: Date.now() + index,
              state: "queued",
              message: persistedText("user", index === 0 ? message : second, {
                id: "pending:" + id,
              }),
              steerNow: { status: "blocked", tools: [] },
            })),
            total: 2,
          },
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          ...history.sessionInfo,
          sessionKey,
          reason: "agent.input.steering",
          updatedAt: Date.now(),
        });
        await gateway.waitForRequest("chat.history", { after: reads });
        await expect.poll(() => waiting.count()).toBe(2);
        for (const text of [message, second]) {
          expect(await page.getByText(text, { exact: true }).count()).toBe(1);
        }
        expect(await waitingGroup.count()).toBe(1);
        expect(await waitingGroup.locator(".chat-send-status").count()).toBe(1);
        expect(await waitingGroup.locator(".chat-avatar").count()).toBeLessThanOrEqual(1);
        expect(await waitingGroup.getByText("Steering…", { exact: true }).count()).toBe(2);
        expect(await page.locator(".chat-queue__item").count()).toBe(0);
        expect(await prompts.count()).toBe(1);
      }
      const notice = page.getByText(requested ?? message, { exact: true }).first();
      await notice.waitFor();
      await stop.waitFor();
      const root = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
      if (root) {
        const directory = createControlUiE2eArtifactDir(`slash-${command}-outcome`, root);
        const frame = await takeControlUiScreenshotFrame(
          page,
          chatTranscript(page),
          [notice, stop],
          { animations: "disabled" },
        );
        await fs.writeFile(path.join(directory, "acknowledged.png"), frame.png);
      }
      expect(await page.getByText(completed, { exact: true }).count()).toBe(0);
      expect(await composer.inputValue()).toBe("");
      expect(await gateway.getRequests("chat.send")).toHaveLength(command === "steer" ? 2 : 1);
      expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
    },
  );
});

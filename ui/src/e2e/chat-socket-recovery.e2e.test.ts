import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e.ts";
import { chatDelta, chatEvent } from "./chat-flow-fixtures.test-support.ts";
import {
  createChatFlowE2eSuite,
  exactButton,
  installMockGateway,
  pauseVirtualClock,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each([
    ["retries a lost acknowledgment after the socket falls silent", "silent"],
    ["retries a lost acknowledgment on the same socket through a delayed heartbeat", "live"],
    ["keeps one send on the original socket while its reply streams before ACK", "streaming"],
  ] as const)("%s", async (_name, mode) => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const sessionKey = "agent:main:main";
      const sessionId = "schedule-conversation";
      const prompt = "Check the release schedule.";
      const reply = "The next release is on Friday.";
      await page.clock.install();
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [{ key: sessionKey, sessionId, kind: "direct" }],
        historyMessages: [{ role: "assistant", content: "Ready to check the schedule." }],
        deferredMethods: ["chat.send"],
      });
      const sockets = () =>
        page.evaluate(() =>
          (window as MockGatewayWindow).openclawControlUiE2eGateway
            ?.socketStates()
            .map(({ state }) => state),
        );
      await page.goto(suite.server.baseUrl + "chat");
      await gateway.waitForRequest("sessions.messages.subscribe");
      for (const method of ["artifacts.list", "sessions.processes.list", "cron.list"]) {
        await gateway.waitForRequest(method);
      }
      await page.locator(".agent-chat__composer-combobox textarea").fill(prompt);
      await pauseVirtualClock(page);
      await page.clock.runFor(150);
      await gateway.setMethodDelay("health.ping", "forever");
      const answeredPings = (await gateway.getRequests("health.ping")).length;
      await exactButton(page, "Send message").click();
      const first = requireRecord((await gateway.waitForRequest("chat.send")).params);
      const runId = requireString(first.idempotencyKey, "submission key");
      expect(first).toMatchObject({ sessionKey, sessionId, message: prompt });
      expect(first).not.toHaveProperty("__controlUiReconnectResume");
      const user = page.locator(".chat-group.user").getByText(prompt, { exact: true });
      await expectBrowser(user).toBeVisible();

      const sentAt = await page.evaluate(() => Date.now());
      const advanceTo = async (elapsedMs: number) => {
        const now = await page.evaluate(() => Date.now());
        await page.clock.runFor(sentAt + elapsedMs - now);
      };
      if (mode === "streaming") {
        await advanceTo(20_000);
        await gateway.emitGatewayEvent(
          "chat",
          chatDelta(runId, "The next", sessionKey, { seq: 1 }),
        );
        await advanceTo(45_000);
        await gateway.emitGatewayEvent(
          "chat",
          chatEvent(runId, sessionKey, "delta", { seq: 2, deltaText: " release is" }),
        );
        await advanceTo(61_000);
        expect(await sockets()).toEqual(["open"]);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        const bubble = page.locator(".chat-bubble.streaming");
        await expectBrowser(bubble).toContainText("The next release is");
        await gateway.resolveDeferred("chat.send", { runId, status: "started" });
        await page.clock.resume();
        await gateway.emitChatFinal({ runId, text: reply });
        const assistant = page.locator(".chat-group.assistant").getByText(reply, { exact: true });
        await expectBrowser(assistant).toBeVisible();
        await expectBrowser(page.locator(".chat-send-status")).toHaveCount(0);
        expect(await sockets()).toEqual(["open"]);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        return;
      }
      const silent = mode === "silent";
      await gateway.suspendLatest();
      if (silent) {
        await gateway.deferNext("progressCard.get");
        await gateway.deferNext("cron.list");
      }
      await advanceTo(20_503);
      expect(await gateway.getRequests("health.ping")).toHaveLength(answeredPings + 2);
      if (!silent) {
        await gateway.emitGatewayEvent("tick", {});
        await advanceTo(44_000);
        await gateway.emitGatewayEvent("presence", { presence: [] });
      }
      await advanceTo(silent ? 32_999 : 59_999);
      expect(await sockets()).toEqual(["open"]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await advanceTo(silent ? 35_000 : 60_000);
      expect((await sockets())?.[0]).toBe(silent ? "closed" : "open");
      if (!silent) {
        await advanceTo(61_000);
        await gateway.emitGatewayEvent("tick", {});
        expect(await sockets()).toEqual(["open"]);
      }
      await page.clock.resume();

      const retry = await gateway.waitForRequest("chat.send", { after: 1 });
      expect(retry.params).toEqual(silent ? { ...first, __controlUiReconnectResume: true } : first);
      await gateway.emitChatFinal({ runId, text: reply });
      const assistant = page.locator(".chat-group.assistant").getByText(reply, { exact: true });
      await expectBrowser(assistant).toBeVisible();
      await expectBrowser(user).toBeVisible();
      await expectBrowser(page.locator(".chat-send-status")).toHaveCount(0);
      await expectBrowser(user).toHaveCount(1);
      expect(await sockets()).toEqual(silent ? ["closed", "open"] : ["open"]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(2);
    });
  });
});

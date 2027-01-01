import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e.ts";
import {
  createChatFlowE2eSuite,
  exactButton,
  installMockGateway,
  pauseVirtualClock,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it("recovers a lost acknowledgment after 60 seconds without resending", async () => {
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
      await advanceTo(20_503);
      expect(await gateway.getRequests("health.ping")).toHaveLength(answeredPings + 2);
      await gateway.emitGatewayEvent("tick", {});
      await advanceTo(21_000);
      expect(await sockets()).toEqual(["open"]);
      await advanceTo(45_000);
      await gateway.emitGatewayEvent("presence", { presence: [] });
      await advanceTo(59_999);
      expect(await sockets()).toEqual(["open"]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await advanceTo(60_000);
      expect((await sockets())?.[0]).toBe("closed");
      const subscription = "sessions.messages.subscribe";
      const after = (await gateway.getRequests(subscription)).length;
      await gateway.resolveDeferred("chat.send");
      await page.clock.resume();

      await gateway.waitForRequest(subscription, { after });
      await expectBrowser(page.locator(".chat-send-status")).toHaveCount(0);
      await expectBrowser(user).toBeVisible();
      const opening = await getInitialHistoryRequests(gateway, sessionKey);
      const history = await gateway.getRequests("chat.history", { sessionKey });
      const reads = [...opening, ...history].map(
        ({ params }) => requireRecord(params).initialHistory ?? params,
      );
      expect(reads).toContainEqual(expect.objectContaining({ inputRunIds: [runId] }));
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await gateway.emitChatFinal({ runId, text: reply });
      const assistant = page.locator(".chat-group.assistant").getByText(reply, { exact: true });
      await expectBrowser(assistant).toBeVisible();
      await expectBrowser(user).toBeVisible();
      await expectBrowser(page.locator(".chat-send-status")).toHaveCount(0);
      expect(await sockets()).toEqual(["closed", "open"]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });
});

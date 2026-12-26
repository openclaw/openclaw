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

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it("keeps a responsive socket until a lost chat acknowledgment needs one retry", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const sessionKey = "agent:main:main";
      const prompt = "Check the release schedule.";
      const reply = "The next release is on Friday.";
      await page.clock.install();
      const gateway = await installMockGateway(page, {
        sessionKey,
        historyMessages: [{ role: "assistant", content: "Ready to check the schedule." }],
        deferredMethods: ["chat.send"],
        heldRequests: [{ method: "health", match: { probe: false } }],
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
      // Own the heartbeat phase: an automatic tick after chat.send cancels silence probing.
      await gateway.suspendLatest();
      await pauseVirtualClock(page);
      await page.clock.runFor(150);
      await exactButton(page, "Send message").click();
      const first = requireRecord((await gateway.waitForRequest("chat.send")).params);
      const runId = requireString(first.idempotencyKey, "submission key");
      expect(first).toMatchObject({ sessionKey, message: prompt });
      const user = page.locator(".chat-group.user").getByText(prompt, { exact: true });
      await expectBrowser(user).toBeVisible();

      const sentAt = await page.evaluate(() => Date.now());
      const advanceTo = async (elapsedMs: number) => {
        const now = await page.evaluate(() => Date.now());
        await page.clock.runFor(sentAt + elapsedMs - now);
      };
      // Respond as soon as both probes arrive, before the silence deadline can retire the socket.
      for (let elapsed = 5_000; elapsed <= 12_000; elapsed += 1_000) {
        await advanceTo(elapsed);
        if ((await gateway.getRequests("health", { probe: false })).length >= 2) {
          break;
        }
      }
      expect(await gateway.getRequests("health", { probe: false })).toHaveLength(2);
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
      await page.clock.resume();

      const retry = await gateway.waitForRequest("chat.send", { after: 1 });
      expect(retry.params).toEqual({ ...first, __controlUiReconnectResume: true });
      await gateway.emitChatFinal({ runId, text: reply });
      const assistant = page.locator(".chat-group.assistant").getByText(reply, { exact: true });
      await expectBrowser(assistant).toBeVisible();
      await expectBrowser(user).toBeVisible();
      await expectBrowser(page.locator(".chat-send-status")).toHaveCount(0);
      expect(await sockets()).toEqual(["closed", "open"]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(2);
    });
  });
});

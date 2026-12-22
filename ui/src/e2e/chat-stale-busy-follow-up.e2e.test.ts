import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Stale chat busy follow-up" });
const sessionKey = "agent:main:stale-busy";
const runId = "missed-terminal-run";
const sessionId = "stale-busy-session";
const reply = "The previous request completed.";
const followUp = "Continue with the next request.";
const active = {
  key: sessionKey,
  sessionId,
  kind: "direct",
  label: "Stale busy recovery",
  updatedAt: 1,
  hasActiveRun: true,
  activeRunIds: [runId],
  status: "running",
};
const idle = {
  ...active,
  updatedAt: 2,
  hasActiveRun: false,
  activeRunIds: [],
  lastRunId: runId,
  status: "done",
};
const completed = {
  sessionId,
  sessionInfo: idle,
  messages: [
    {
      role: "assistant",
      content: reply,
      __openclaw: { id: "stale-busy-reply", seq: 1, runId },
    },
  ],
  inFlightRun: null,
};

suite.define(() => {
  it.each(["still visible", "returning to foreground", "status unavailable"])(
    "shows a saved answer without terminal events: %s",
    async (scene) => {
      await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
        await page.clock.install();
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [active],
          sessionInfo: active,
          inFlightRun: { runId, text: "Checking" },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.getByText("Checking", { exact: true }).first().waitFor();
        await pauseVirtualClock(page);
        const historyReads = () => gateway.getRequests("chat.history", { sessionKey });
        const baseline = (await historyReads()).length;
        const sockets = await gateway.getSocketCount();
        const tick = async () => {
          await gateway.emitGatewayEvent("tick", { ts: Date.now() });
          await page.clock.fastForward(5_000);
          await page.clock.runFor(32);
        };
        for (let seq = 1; seq <= 8; seq++) {
          await gateway.emitGatewayEvent("chat", {
            sessionKey,
            runId,
            seq,
            state: "delta",
            message: { role: "assistant", content: "Checking" + ".".repeat(seq) },
          });
          await tick();
        }
        expect(await historyReads()).toHaveLength(baseline);
        if (scene === "still visible") {
          for (let n = 0; n < 23; n++) {
            await tick();
          }
          expect(await historyReads()).toHaveLength(baseline);
        }
        if (scene === "status unavailable") {
          await gateway.deferNext("sessions.describe", { key: sessionKey });
        }
        await gateway.setMethodResponse("chat.history", completed);
        await gateway.setSessionRow(idle);
        await gateway.deferNext("chat.history", { sessionKey });
        const result = page.locator(".chat-group.assistant").getByText(reply, { exact: true });
        if (scene === "returning to foreground") {
          await page.evaluate(() => {
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              value: "hidden",
            });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          for (let n = 0; n < 8; n++) {
            await tick();
          }
          expect(await historyReads()).toHaveLength(baseline);
          await page.evaluate(() => {
            Reflect.deleteProperty(document, "visibilityState");
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await page.clock.runFor(32);
        } else {
          const ticks = scene === "status unavailable" ? 14 : 10;
          for (let n = 0; n < ticks && (await historyReads()).length === baseline; n++) {
            await tick();
          }
        }
        expect(await historyReads()).toHaveLength(baseline + 1);
        if (scene === "status unavailable") {
          await gateway.rejectDeferred(
            "sessions.describe",
            { code: "UNAVAILABLE", message: "Status unavailable" },
            { match: { key: sessionKey } },
          );
        }
        expect(await result.count()).toBe(0);
        await tick();
        expect(await historyReads()).toHaveLength(baseline + 1);
        await gateway.resolveDeferred("chat.history", completed, { match: { sessionKey } });
        await page.clock.runFor(200);
        await result.waitFor();
        for (let n = 0; n < 8; n++) {
          await tick();
        }
        expect(await historyReads()).toHaveLength(baseline + 1);
        expect(await result.count()).toBe(1);
        expect(await page.locator(".chat-group.assistant .chat-text").count()).toBe(1);
        expect(await gateway.getSocketCount()).toBe(sockets);
      });
    },
  );

  it("delivers a queued follow-up after a missed terminal without refreshing the browser", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      await page.clock.install();
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [active],
        sessionInfo: active,
        inFlightRun: { runId, text: "Working on the previous request." },
      });
      await page.goto(suite.server.baseUrl + "settings/appearance");
      await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      await stop.waitFor();
      await pauseVirtualClock(page);
      await gateway.setHistoryMessages(completed.messages);
      await gateway.setMethodResponse("chat.history", completed);
      await gateway.setMethodResponse("chat.startup", completed);
      await gateway.setSessionsListResponse({ ts: 2, count: 1, sessions: [idle] });

      const freshContext = await suite.newBrowserContext({
        viewport: { width: 1280, height: 900 },
      });
      const fresh = await freshContext.newPage();
      await installMockGateway(fresh, {
        sessionKey,
        sessions: [idle],
        sessionInfo: idle,
        historyMessages: completed.messages,
      });
      await fresh.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await fresh.getByText(reply, { exact: true }).waitFor();
      expect(await fresh.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0);
      await suite.closeBrowserContext(freshContext);

      await page.locator(".agent-chat__input textarea").fill(followUp);
      await page.getByRole("button", { name: "Queue message", exact: true }).click();
      await page.clock.resume();
      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({ sessionKey, message: followUp });
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await page.locator(".chat-group.user").getByText(followUp, { exact: true }).waitFor();
      await page.locator(".chat-group.assistant").getByText(reply, { exact: true }).waitFor();
      expect(await page.locator(".chat-queue__item").count()).toBe(0);
      expect(
        await page.locator(".chat-group.assistant").getByText(reply, { exact: true }).count(),
      ).toBe(1);
      expect(
        await page.getByText("Working on the previous request.", { exact: true }).count(),
      ).toBe(0);
      await page.screenshot({ path: suite.artifactDir + "/recovered-without-refresh.png" });
    });
  });
});

import { expect, it } from "vitest";
import { pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { expectText } from "./activity-assertions.test-support.ts";
import { chatSessionListResponse, installMockGateway } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Committed Activity recaps" });
const key = "agent:main:activity-recap";
const ensureMethod = "sessions.activitySummary.ensure";
const oldText = "Duplicate notification repair needs verification.";
const newText = "Duplicate notifications are fixed and verified. Release review remains.";
const session = (state: "current" | "stale" | "unavailable", text: string, updatedAt = 1) => ({
  key,
  kind: "direct" as const,
  label: "Repair duplicate notifications",
  agentId: "main",
  sessionId: "activity-recap-fixture",
  archived: true,
  updatedAt,
  activitySummary: { state, canEnsure: true, text, updatedAt },
});

suite.define(() => {
  it("reads and updates cached cumulative recaps without requesting generation", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          deferredMethods: [ensureMethod],
          methodResponses: {
            "sessions.list": chatSessionListResponse([session("stale", oldText)]),
          },
        });
        await page.goto(suite.server.baseUrl + "activity");
        const recap = page.locator('[data-activity-recap="' + key + '"]');
        await expectText(recap).toContain(oldText);
        expect(await recap.locator("button").count()).toBe(0);
        expect(await recap.getAttribute("aria-busy")).not.toBe("true");
        expect(await gateway.getRequests(ensureMethod)).toHaveLength(0);
        await page.clock.install();
        await pauseVirtualClock(page);
        for (const row of [session("unavailable", oldText, 2), session("current", newText, 3)]) {
          await gateway.setSessionsListResponse(chatSessionListResponse([row]));
          await gateway.emitGatewayEvent("sessions.changed", {
            sessionKey: key,
            reason: "activity-summary",
          });
          await page.clock.runFor(5_001);
          await expectText(recap).toContain(row.activitySummary.text);
          expect(await recap.locator("button").count()).toBe(0);
          expect(await recap.textContent()).not.toContain("Recap unavailable");
          expect(await gateway.getRequests(ensureMethod)).toHaveLength(0);
        }
        expect((await gateway.getRequests("sessions.list")).length).toBeGreaterThan(0);
        await page.clock.resume();
      },
    );
  });
});

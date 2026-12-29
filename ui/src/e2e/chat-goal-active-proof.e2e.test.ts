import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { exactButton } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Start a goal during a reply" });
suite.define(() => {
  it("renders the result of starting a goal while the current reply stays active", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 }, colorScheme: "light" }, async ({ page }) => {
      const stage = process.env.GOAL_PROOF_STAGE!;
      const dir = process.env.GOAL_PROOF_DIR!;
      const sessionKey = "agent:main:main";
      const sessionId = "release-checklist-session";
      const turn = "release-checklist-turn";
      const objective = "Verify the release checklist and write the rollout notes";
      const now = Date.now();
      const row = createControlUiSessionRow(sessionKey, "Release checklist", now, {
        sessionId, hasActiveRun: true, activeRunIds: [turn], status: "running",
      });
      const gateway = await installMockGateway(page, {
        sessionKey, sessions: [row], sessionInfo: row, heldMethods: ["chat.send"],
        inFlightRun: { runId: turn, text: "I’m checking the release checklist and verifying the deployment steps." },
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const stop = exactButton(page, "Stop");
      await stop.waitFor();
      const input = page.locator(".agent-chat__composer-combobox textarea");
      await input.fill("/goal start " + objective);
      await exactButton(page, "Start goal").click();
      let target;
      if (stage === "before") {
        target = page.getByText("Wait for this reply to finish. Your draft is unchanged.", { exact: true });
        await target.waitFor();
        expect(await input.inputValue()).toBe(objective);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      } else {
        const request = await gateway.waitForRequest("chat.send");
        expect(request.params).toMatchObject({ message: objective, sessionId, intent: { kind: "session-goal-start" } });
        const goal = { schemaVersion: 1, id: "release-goal", objective, status: "active", createdAt: now, updatedAt: now, tokensUsed: 0, tokenStart: 0, continuationTurns: 0 };
        await gateway.setSessionsListResponse({ sessions: [{ ...row, goal }] });
        await gateway.resolveDeferred("chat.send", { status: "started", runId: (request.params as { idempotencyKey: string }).idempotencyKey, goal });
        await gateway.emitGatewayEvent("sessions.changed", { ...row, goal, reason: "goal" });
        target = page.locator(".agent-chat__goal-objective").getByText(objective, { exact: true });
        if (await target.count() === 0) target = page.locator(".agent-chat__goal-objective").filter({ hasText: objective });
        await target.waitFor();
        expect(await input.inputValue()).toBe("");
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      }
      await page.getByText("I’m checking the release checklist and verifying the deployment steps.", { exact: true }).waitFor();
      expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
      await mkdir(dir, { recursive: true });
      const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [target], { elements: [target], animations: "disabled" });
      await writeFile(path.join(dir, stage + ".png"), frame.png);
    });
  });
});

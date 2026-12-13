import { expect, it } from "vitest";
import type { SessionGoal } from "../../../packages/gateway-protocol/src/schema/sessions-goal.ts";
import { createSessionGoalFixture } from "../../../src/gateway/session-goal.test-support.js";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { chatMessage, exactButton, requireRecord } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { captureFrame, expectFocused } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI goal actions" });
const viewport = { width: 1440, height: 900 };
const pageOptions = { viewport, colorScheme: "light" } as const;

function goalFixture(now: number, id: string, overrides: Partial<SessionGoal> = {}): SessionGoal {
  return createSessionGoalFixture(id, "Verify the sample deployment", {
    status: "paused",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function goalSessions(
  now: number,
  sessionId: string,
  goal: SessionGoal,
  extra: { displayName?: string } = {},
) {
  return {
    ts: now,
    path: "",
    count: 1,
    defaults: { model: "test-model", modelProvider: "test", contextTokens: 128_000 },
    sessions: [
      { key: "agent:main:main", sessionId, kind: "direct", updatedAt: now, goal, ...extra },
    ],
  };
}

suite.define(() => {
  it("confirms a blocked Goal with fresh context from the desktop card and mobile sheet", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const now = Date.now();
      const lastNote = "Waiting for the coordinator to publish the proof branch.";
      const goal = goalFixture(now, "blocked-goal", {
        status: "blocked",
        blockedAt: now,
        lastStatusNote: lastNote,
      });
      const row = createControlUiSessionRow("agent:main:main", "Deployment checks", now, {
        sessionId: "blocked-goal-session",
        goal,
      });
      const method = "sessions.goal.update";
      const gateway = await installMockGateway(page, {
        sessionKey: row.key,
        heldMethods: [method],
        sessions: [row],
        sessionInfo: row,
        historyMessages: [
          chatMessage("assistant", "The proof branch is ready for the coordinator."),
        ],
      });
      const capture = async (
        name: string,
        surface: ReturnType<typeof page.locator>,
        content: ReturnType<typeof page.locator>[],
      ) => {
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await captureFrame(suite.artifactDir, name, surface, content);
        }
      };
      await page.goto(`${suite.server.baseUrl}chat/main`);
      const card = page.locator(".agent-chat__goal");
      const resume = exactButton(card, "Resume goal");
      await resume.waitFor();
      await capture("blocked-goal-card.png", card, [resume]);
      await resume.click();
      const prompt = page.getByRole("dialog", { name: "Retry blocked goal?" });
      const note = prompt.getByLabel("What changed? (optional)", { exact: true });
      const keep = exactButton(prompt, "Keep blocked");
      const retry = exactButton(prompt, "Retry goal");
      await prompt.waitFor();
      expect(await prompt.getByText(lastNote, { exact: true }).isVisible()).toBe(true);
      expect(await prompt.getByText("Last goal note", { exact: true }).isVisible()).toBe(true);
      await expectFocused(keep, true);
      expect(await gateway.getRequests(method)).toHaveLength(0);
      await capture("blocked-goal-confirm-desktop.png", prompt, [note, keep, retry]);
      await keep.click();
      await prompt.waitFor({ state: "hidden" });
      await expectFocused(resume);
      expect(await gateway.getRequests(method)).toHaveLength(0);

      await resume.click();
      await note.fill("Draft for the previous block");
      const nextGoal = goalFixture(now + 1_000, goal.id, {
        status: "blocked",
        blockedAt: now + 1_000,
      });
      const nextRow = { ...row, goal: nextGoal, updatedAt: now + 1_000 };
      await gateway.setSessionsListResponse({ sessions: [nextRow] });
      await gateway.emitGatewayEvent("sessions.changed", { ...nextRow, reason: "goal" });
      await prompt.waitFor({ state: "hidden" });
      expect(await gateway.getRequests(method)).toHaveLength(0);
      await resume.click();
      expect(await note.inputValue()).toBe("");
      await keep.click();
      await prompt.waitFor({ state: "hidden" });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('.chat-activity-pills [data-family="goal"]').click();
      const mobileGoal = page.locator('.chat-mobile-details-page[data-details-page="goal"]');
      await exactButton(mobileGoal, "Resume goal").click();
      expect(await note.inputValue()).toBe("");
      expect(await prompt.getByText("Last goal note", { exact: true }).count()).toBe(0);
      expect(
        await prompt
          .getByText("This goal is blocked. Retrying starts a new agent turn.", { exact: true })
          .isVisible(),
      ).toBe(true);
      await capture("blocked-goal-confirm-mobile.png", prompt, [note, keep, retry]);
      await note.fill("  The coordinator published the proof branch.  ");
      await retry.click();
      const params = requireRecord((await gateway.waitForRequest(method)).params);
      expect(params).toMatchObject({
        action: "resume",
        goalId: goal.id,
        sessionId: row.sessionId,
        note: "The coordinator published the proof branch.",
      });
      expect(await gateway.getRequests(method)).toHaveLength(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("lets an invalid Goal edit be corrected without reload", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const now = Date.now();
      const goal = goalFixture(now, "goal-edit");
      const method = "sessions.goal.update";
      const gateway = await installMockGateway(page, {
        sessionKey: "agent:main:main",
        heldMethods: [method],
        methodResponses: {
          "sessions.list": goalSessions(now, "goal-edit-session", goal),
        },
      });
      await page.goto(`${suite.server.baseUrl}chat/main`);
      await exactButton(page, "Edit goal").click();
      const objective = page.locator(".agent-chat__composer-combobox textarea");
      const save = exactButton(page, "Save goal");
      const invalid = page.getByText(
        "Couldn’t update the goal. Check the objective and try again.",
        {
          exact: true,
        },
      );
      await objective.fill("x".repeat(16_001));
      await save.click();
      await expect
        .poll(
          async () => (await gateway.getRequests(method)).length > 0 || (await invalid.isVisible()),
        )
        .toBe(true);
      expect(await gateway.getRequests(method)).toHaveLength(0);
      expect(await invalid.isVisible()).toBe(true);

      const corrected = "Verify only the sample deployment";
      await objective.fill(corrected);
      await save.click();
      const request = await gateway.waitForRequest(method);
      expect(request.params).toMatchObject({ action: "edit", objective: corrected });
      const committed = { ...goal, objective: corrected, updatedAt: now + 1 };
      // The real Gateway commits before ACK; later reads must see the same Goal.
      await gateway.setSessionsListResponse({
        sessions: [{ ...(await gateway.getSessionRow("agent:main:main")), goal: committed }],
      });
      await gateway.resolveDeferred(method, {
        status: "updated",
        goalId: goal.id,
        goal: committed,
      });
      await expect.poll(() => save.count()).toBe(0);
      await page.clock.install();
      // Release the Goal refresh after the ACK to exercise the losing read order.
      const lists = await gateway.deferNext("sessions.list");
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey: "agent:main:main",
        agentId: "main",
        reason: "goal",
      });
      await page.clock.fastForward(5_001);
      await gateway.waitForRequest("sessions.list", { after: lists });
      await gateway.resolveDeferred("sessions.list");
      await expect
        .poll(() => page.locator(".agent-chat__goal-objective").textContent())
        .toBe(corrected);
      expect(await gateway.getRequests(method)).toHaveLength(1);
      expect(await invalid.count()).toBe(0);
    });
  });
});

import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createSessionGoal, updateSessionGoalStatus } from "../config/sessions/goals.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

it(
  "keeps ordinary chat independent, and resumes, clears, or finishes a goal on request",
  { timeout: 120_000 },
  async () => {
    await withOpenClawTestState(
      {
        label: "goal-tool-resume-clear",
        env: {
          ...KERNEL_TEST_ENV,
          VITEST: process.env.VITEST,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        },
      },
      async () => {
        let calls = 0;
        let goalId = "";
        const objective = "Check the second item";
        const fixture = createChatFixture("goal-tool-resume-clear", {
          configure: (config) => ({
            ...config,
            plugins: { slots: { memory: "none" } },
            tools: {
              allow: ["get_goal", "update_goal"],
              toolSearch: false,
              codeMode: { enabled: false },
            },
          }),
          respond: async (body, _sessionId, response) => {
            if (body.includes("conversationLabelSource")) {
              return "Goal test";
            }
            switch (++calls) {
              case 1:
                expect(body).toContain("What is two plus two?");
                return "Four.";
              case 2:
                writeToolCall(response, "get_goal", {});
                return undefined;
              case 3:
                expect(body).toContain(goalId);
                writeToolCall(response, "update_goal", { status: "resume", goal_id: goalId });
                return undefined;
              case 4:
                return "First check done; the second item still needs attention.";
              case 5:
                expect(body).toContain("Advance the active goal");
                expect(body).toContain("Active goal: " + objective);
                writeToolCall(response, "update_goal", { status: "clear", goal_id: goalId });
                return undefined;
              case 6:
                return "Second check done; goal cleared as requested.";
              case 7:
                writeToolCall(response, "get_goal", {});
                return undefined;
              case 8:
                expect(body).toContain(goalId);
                writeToolCall(response, "update_goal", { status: "resume", goal_id: goalId });
                return undefined;
              case 9:
                writeToolCall(response, "update_goal", { status: "complete", goal_id: goalId });
                return undefined;
              case 10:
                return "I verified the final item.";
              default:
                throw new Error("An inactive goal started another turn");
            }
          },
        });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            const { key: sessionKey } = await fixture.client.request<{ key: string }>(
              "sessions.create",
              { agentId: "main" },
            );
            const scope = { sessionKey, agentId: "main" };
            goalId = (await createSessionGoal({ ...scope, objective })).id;
            await updateSessionGoalStatus({ ...scope, status: "blocked" });
            await sendChatAndWait(fixture.client, sessionKey, "What is two plus two?");
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(calls).toBe(1);
            expect(loadSessionEntry(scope)?.goal).toMatchObject({
              id: goalId,
              status: "blocked",
              objective,
              continuationTurns: 0,
            });

            await sendChatAndWait(
              fixture.client,
              sessionKey,
              "Resume this goal. After the second check, clear it.",
            );
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(fixture.errors).toEqual([]);
            expect(calls).toBe(6);
            expect(loadSessionEntry(scope)?.goal).toBeUndefined();

            goalId = (await createSessionGoal({ ...scope, objective: "Verify the final item" })).id;
            await updateSessionGoalStatus({ ...scope, status: "blocked" });
            await sendChatAndWait(
              fixture.client,
              sessionKey,
              "Resume the current goal and verify the final item now.",
            );
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(fixture.errors).toEqual([]);
            expect(calls).toBe(10);
            expect(loadSessionEntry(scope)?.goal).toMatchObject({
              id: goalId,
              status: "complete",
              continuationTurns: 0,
            });
          },
          () => fixture.close(),
        );
      },
    );
  },
);

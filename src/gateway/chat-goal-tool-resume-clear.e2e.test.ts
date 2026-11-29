import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createSessionGoal, updateSessionGoalStatus } from "../config/sessions/goals.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

// Only the provider's choices are scripted. Resume must actually return to the Goal queue;
// flipping the stored status without admitting a successor would stop at the first final.
it(
  "resumes a blocked goal from chat and stops after the requested clear",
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
                writeToolCall(response, "get_goal", {});
                return;
              case 2:
                expect(body).toContain(goalId);
                writeToolCall(response, "update_goal", { status: "resume", goal_id: goalId });
                return;
              case 3:
                return "First check done; the second item still needs attention.";
              case 4:
                expect(body).toContain("Advance the active goal");
                expect(body).toContain("Active goal: " + objective);
                writeToolCall(response, "update_goal", { status: "clear", goal_id: goalId });
                return;
              case 5:
                return "Second check done; goal cleared as requested.";
              default:
                throw new Error("Cleared goal started another turn");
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
            await sendChatAndWait(
              fixture.client,
              sessionKey,
              "Resume this goal. After the second check, clear it.",
            );
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(fixture.errors).toEqual([]);
            expect(calls).toBe(5);
            expect(loadSessionEntry(scope)?.goal).toBeUndefined();
          },
          () => fixture.close(),
        );
      },
    );
  },
);

import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

const PROMPT = "Ask a helper to check the build.";
const TASK = "HELPER_TASK: check the build.";
const RESULT = "HELPER_RESULT: the build passed.";
const REPORT = "The helper says the build passed.";
const FOLLOWUP = "What should I do next?";
const ANSWER = "Ship it.";

it(
  "answers a queued message after the result of the helper the agent waits for",
  { timeout: 120_000 },
  async ({ signal }) => {
    const releaseHelper = createDeferredCore();
    const answered = createDeferredCore();
    const said: string[] = [];
    let parentCalls = 0;
    await withOpenClawTestState(
      {
        label: "followup-waits-for-helper",
        env: {
          ...KERNEL_TEST_ENV,
          VITEST: process.env.VITEST,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        },
      },
      async () => {
        const fixture = createChatFixture("followup-waits-for-helper", {
          configure: (config) => ({
            ...config,
            agents: { ...config.agents, ownership: "explicit", entries: { main: {} } },
            plugins: { slots: { memory: "none" } },
            tools: { profile: "coding", toolSearch: false },
          }),
          respond: async (body, _sessionId, response) => {
            if (body.includes("conversationLabelSource")) {
              return "Helper test";
            }
            if (!body.includes(PROMPT)) {
              await releaseHelper.promise;
              return RESULT;
            }
            if (isCompletionCheckRequest(body)) {
              return "NO_REPLY";
            }
            parentCalls++;
            if (parentCalls === 1) {
              writeToolCall(response, "sessions_spawn", {
                task: TASK,
                agentId: "main",
                runtime: "subagent",
                context: "isolated",
                completionTarget: "parent",
              });
              return undefined;
            }
            if (parentCalls === 2) {
              writeToolCall(response, "sessions_yield", {});
              return undefined;
            }
            const answer = body.includes(FOLLOWUP) ? ANSWER : REPORT;
            said.push(answer);
            if (answer === ANSWER) {
              answered.resolve();
            }
            return answer;
          },
        });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            const created = await fixture.client.request<{ key: string }>("sessions.create", {
              agentId: "main",
              label: "Helper",
            });
            const sessionKey = created.key;
            const send = (message: string, queueMode?: "followup") =>
              fixture.client.request<{ runId: string }>("chat.send", {
                sessionKey,
                message,
                ...(queueMode ? { queueMode } : {}),
                idempotencyKey: randomUUID(),
              });
            await send(PROMPT);
            await expect
              .poll(
                async () =>
                  (
                    await fixture.client.request<{ sessions: { key: string }[] }>(
                      "sessions.list",
                      {},
                    )
                  ).sessions.find((row) => row.key === sessionKey),
                { timeout: 30_000 },
              )
              .toMatchObject({ hasActiveRun: false, yieldWaitReasons: ["children"] });
            const followup = await send(FOLLOWUP, "followup");
            await expect
              .poll(
                async () =>
                  (
                    await fixture.client.request<{ inputReceipts?: unknown[] }>("chat.history", {
                      sessionKey,
                      inputRunIds: [followup.runId],
                    })
                  ).inputReceipts,
                { timeout: 20_000 },
              )
              .toMatchObject([{ state: "pending", queued: true }]);
            expect(said).toEqual([]);
            releaseHelper.resolve();
            await withinTest(answered.promise, signal);
            expect(said).toEqual([REPORT, ANSWER]);
          },
          async () => {
            releaseHelper.resolve();
            await fixture.close();
          },
        );
      },
    );
  },
);

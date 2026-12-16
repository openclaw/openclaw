import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { retryAsync } from "../../packages/retry/src/index.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForSessionRunEnd } from "../sessions/session-controller.native-runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { isGatewayProtocolResponseError } from "./client.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "resumes a person's new chat turn in the visible task where they sent it",
  { timeout: 90_000 },
  async ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("visible-chat-restart"), async () => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:kept-task",
        sessionId: randomUUID(),
      };
      const parent = "agent:main:main";
      const oldRun = randomUUID();
      const prompt = "Finish the remaining items in this chat.";
      const answer = "Remaining items accounted for.";
      const reached = createDeferred();
      const resumed = createDeferred();
      const restartNotice = "The Gateway restarted while you were working.";
      const fixture = createChatFixture("visible-chat-restart", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body) {
          if (body.includes(restartNotice)) {
            resumed.resolve();
            return answer;
          }
          if (body.includes(prompt)) {
            reached.resolve();
            return undefined;
          }
          throw new Error("Unexpected fixture model request");
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await replaceSessionEntry(target, {
            sessionId: target.sessionId,
            updatedAt: Date.now(),
            status: "done",
            displayName: "Retained task chat",
            createdVia: "spawn",
            spawnedBy: parent,
            spawnDepth: 1,
          });
          subagentRuns.set(
            oldRun,
            createSubagentRunRecord({
              runId: oldRun,
              childSessionKey: target.sessionKey,
              childAgentId: target.agentId,
              childSessionIdentity: { sessionId: target.sessionId },
              requesterSessionKey: parent,
              requesterAgentId: target.agentId,
              endedAt: 1,
            }),
          );
          expect(
            await fixture.client.request("chat.send", {
              sessionKey: target.sessionKey,
              message: prompt,
              idempotencyKey: randomUUID(),
            }),
          ).toMatchObject({ status: "started" });
          await withinTest(reached.promise, signal);
          await fixture.restart();
          await withinTest(resumed.promise, signal);
          const timeoutMs = 10_000;
          const deadline = performance.now() + timeoutMs;
          expect(
            await waitForSessionRunEnd(target.sessionId, timeoutMs),
            "resumed task settled before reading history",
          ).toBe(true);
          const readHistory = async (phase: "task" | "parent", sessionKey: string) => {
            const remaining = () => Math.floor(deadline - performance.now());
            try {
              return await retryAsync(
                async () => {
                  const budget = remaining();
                  if (budget <= 0) {
                    throw new Error("History read budget exhausted");
                  }
                  return fixture.client.request<{ messages: unknown[] }>(
                    "chat.history",
                    { sessionKey },
                    { timeoutMs: budget, signal },
                  );
                },
                {
                  attempts: Math.ceil(timeoutMs / 250),
                  minDelayMs: 0,
                  shouldRetry: (error) =>
                    isGatewayProtocolResponseError(error) &&
                    error.code === "UNAVAILABLE" &&
                    error.retryable === true &&
                    error.retryAfterMs !== undefined &&
                    Number.isSafeInteger(error.retryAfterMs) &&
                    error.retryAfterMs > 0 &&
                    error.retryAfterMs < remaining(),
                  retryAfterMs: (error) =>
                    isGatewayProtocolResponseError(error) ? error.retryAfterMs : undefined,
                },
              );
            } catch (error) {
              throw new Error(`${phase} chat.history failed`, { cause: error });
            }
          };
          const task = await readHistory("task", target.sessionKey);
          expect(JSON.stringify(task.messages).includes(answer), "reply in task chat").toBe(true);
          expect(fixture.requests.map((body) => body.includes(restartNotice))).toEqual([
            false,
            true,
          ]);
          const parentHistory = await readHistory("parent", parent);
          expect(JSON.stringify(parentHistory.messages), "no reply in parent chat").not.toContain(
            answer,
          );
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
        () => {
          subagentRuns.delete(oldRun);
        },
      );
    }),
);

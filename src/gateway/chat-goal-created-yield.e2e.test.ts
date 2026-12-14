import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { subscribeSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { getSubagentRunByRunId } from "../agents/subagents/registry/subagent-registry.js";
import * as queueLifecycle from "../auto-reply/reply/queue/lifecycle.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

function records(value: unknown): Record<string, unknown>[] {
  if (typeof value === "string") {
    try {
      return records(JSON.parse(value) as unknown);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    return value.flatMap(records);
  }
  const record = asOptionalRecord(value);
  return record ? [record, ...Object.values(record).flatMap(records)] : [];
}

it(
  "continues a Goal once after creation or delegated work, with or without explicit yield",
  {
    timeout: 120_000,
  },
  async ({ signal }) => {
    const scenarios = [
      { name: "automatic", delegated: true, queued: false },
      { name: "delegated", delegated: true, queued: false },
      { name: "direct", delegated: false, queued: false },
      { name: "queued", delegated: true, queued: true },
      { name: "collected", delegated: true, queued: false },
    ].map(({ name, delegated, queued }) => {
      const nonce = randomUUID();
      return {
        name,
        delegated,
        queued,
        automatic: name === "automatic",
        reportText: `WAITING_FOR_ITEM_${nonce}`,
        collect: name === "collected",
        predecessorPrompt: `PREDECESSOR_${nonce}`,
        predecessorCalls: 0,
        predecessorStarted: createDeferredCore(),
        releasePredecessor: createDeferredCore(),
        enqueued: createDeferredCore(),
        finalText: `GOAL_DONE_${nonce}`,
        finalMessages: [] as unknown[],
        finalReceived: createDeferredCore(),
        prompt: `GOAL_CREATE_${nonce}: Create the requested Goal, finish the first item, then continue the remaining item.`,
        childTask: `CHILD_ITEM_${nonce}: Return the first-item finding only.`,
        childResult: `CHILD_DONE_${nonce}`,
        parentCalls: 0,
        childCalls: 0,
        sessionKey: "",
        childRunId: undefined as string | undefined,
        releaseChild: createDeferredCore(),
        childStarted: createDeferredCore(),
        waitingForChild: createDeferredCore(),
        committed: createDeferredCore(),
        failed: createDeferredCore<never>(),
      };
    });
    for (const scenario of scenarios) {
      void scenario.failed.promise.catch(() => {});
    }
    const enqueue = queueLifecycle.markFollowupRunEnqueued;
    const observeQueue = vi
      .spyOn(queueLifecycle, "markFollowupRunEnqueued")
      .mockImplementation((run) => {
        const enqueued = enqueue(run);
        if (enqueued) {
          scenarios
            .find((scenario) => scenario.queued && run.prompt.includes(scenario.prompt))
            ?.enqueued.resolve();
        }
        return enqueued;
      });
    onTestFinished(() => observeQueue.mockRestore());
    await withOpenClawTestState(
      {
        label: "goal-created-yield",
        env: {
          ...KERNEL_TEST_ENV,
          VITEST: process.env.VITEST,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        },
      },
      async () => {
        const fixture = createChatFixture("goal-created-yield", {
          onEvent: ({ event, payload: value }) => {
            const payload = asOptionalRecord(value);
            const scenario = scenarios.find((entry) => entry.sessionKey === payload?.sessionKey);
            if (event !== "session.message" || !scenario) {
              return;
            }
            const parts = records(payload?.message);
            if (
              scenario.automatic &&
              parts.some((part) => part.type === "text" && part.text === scenario.reportText)
            ) {
              scenario.waitingForChild.resolve();
            }
            if (parts.some((part) => part.type === "text" && part.text === scenario.finalText)) {
              scenario.finalMessages.push(payload?.message);
              scenario.finalReceived.resolve();
            }
          },
          configure: (config) => ({
            ...config,
            agents: { ...config.agents, ownership: "explicit", entries: { main: {} } },
            plugins: { slots: { memory: "none" } },
            tools: { profile: "coding", toolSearch: false },
            messages: { queue: { mode: "followup", debounceMsByChannel: { webchat: 0 } } },
          }),
          respond: async (body, _sessionId, response) => {
            if (body.includes("conversationLabelSource")) {
              return "Goal test";
            }
            const scenario =
              scenarios.find((candidate) => body.includes(candidate.prompt)) ??
              scenarios.find((candidate) => body.includes(candidate.childTask)) ??
              scenarios.find((candidate) => body.includes(candidate.predecessorPrompt));
            assert(scenario, "only fixture conversations may call this provider");
            try {
              if (
                scenario.queued &&
                body.includes(scenario.predecessorPrompt) &&
                !body.includes(scenario.prompt)
              ) {
                scenario.predecessorCalls++;
                expect(scenario.predecessorCalls).toBe(1);
                scenario.predecessorStarted.resolve();
                await scenario.releasePredecessor.promise;
                return "The predecessor is complete; no Goal was created.";
              }
              if (!body.includes(scenario.prompt) && body.includes(scenario.childTask)) {
                scenario.childCalls++;
                expect(scenario.childCalls).toBe(1);
                scenario.childStarted.resolve();
                await scenario.releaseChild.promise;
                return scenario.childResult;
              }
              if (isCompletionCheckRequest(body)) {
                return "NO_REPLY";
              }
              scenario.parentCalls++;
              const output = records(JSON.parse(body) as unknown).findLast(
                (record) => record.type === "function_call_output",
              );
              const toolOutput = records(output?.output);
              const call = scenario.parentCalls;
              const spawnCall = scenario.automatic ? 3 : 2;
              const completeCall = scenario.delegated ? spawnCall + 3 : 3;
              if (call === 2) {
                expect(toolOutput).toContainEqual(expect.objectContaining({ status: "created" }));
                if (!scenario.delegated) {
                  return "First item done; the remaining item is unfinished.";
                }
                if (scenario.automatic) {
                  return "Goal started; I will delegate the first item next.";
                }
              }
              if (call === 1) {
                writeToolCall(response, "create_goal", { objective: scenario.prompt });
              } else if (scenario.delegated && call === spawnCall) {
                if (scenario.automatic) {
                  expect(body).toContain("Advance the active goal");
                }
                writeToolCall(response, "sessions_spawn", {
                  task: scenario.childTask,
                  agentId: "main",
                  runtime: "subagent",
                  context: "isolated",
                  cleanup: "keep",
                  ...(scenario.collect ? { collect: true } : { completionTarget: "parent" }),
                });
              } else if (scenario.delegated && call === spawnCall + 1) {
                const receipt = toolOutput.find(
                  (record) =>
                    typeof record.runId === "string" && typeof record.childSessionKey === "string",
                );
                assert(receipt && typeof receipt.runId === "string", "real spawn receipt required");
                scenario.childRunId = receipt.runId;
                if (scenario.automatic) {
                  return scenario.reportText;
                }
                if (scenario.collect) {
                  writeToolCall(response, "agents_wait", {
                    ids: [receipt.runId],
                    awaitResults: true,
                  });
                } else {
                  writeToolCall(response, "sessions_yield", {});
                }
              } else if (scenario.delegated && call === spawnCall + 2) {
                if (scenario.collect) {
                  expect(toolOutput).toContainEqual(
                    expect.objectContaining({
                      runId: scenario.childRunId,
                      status: "done",
                      result: scenario.childResult,
                    }),
                  );
                }
                expect(body).toContain(scenario.childResult);
                return "Delegated item done; the remaining item is unfinished.";
              } else if (call === completeCall) {
                expect(body).toContain("Advance the active goal");
                writeToolCall(response, "update_goal", { status: "complete" });
              } else if (call === completeCall + 1) {
                expect(toolOutput).toContainEqual(expect.objectContaining({ status: "updated" }));
                return scenario.finalText;
              } else {
                throw new Error(`Unexpected Goal request ${scenario.parentCalls}`);
              }
              return undefined;
            } catch (error) {
              scenario.failed.reject(error);
              return "Fixture assertion failed; stop this turn.";
            }
          },
        });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            for (const scenario of scenarios) {
              const wait = <T>(promise: Promise<T>) =>
                withinTest(Promise.race([promise, scenario.failed.promise]), signal);
              const created = await fixture.client.request<{ key: string }>("sessions.create", {
                agentId: "main",
                label: `Goal ${scenario.name}`,
              });
              scenario.sessionKey = created.key;
              expect(
                await fixture.client.request("sessions.messages.subscribe", {
                  key: scenario.sessionKey,
                }),
              ).toMatchObject({ subscribed: true });
              const unsubscribe = subscribeSubagentRunChanges("persistence", () => {
                const child = scenario.childRunId && getSubagentRunByRunId(scenario.childRunId);
                if (!child) {
                  return;
                }
                if (
                  !scenario.automatic &&
                  child.requesterSettleWake?.requesterYieldBatch &&
                  !child.requesterTurnRunId
                ) {
                  scenario.waitingForChild.resolve();
                }
                if (child.cleanupCompletedAt !== undefined && !child.requesterSettleWake) {
                  scenario.committed.resolve();
                }
                if (child.delivery?.status === "suspended") {
                  scenario.failed.reject(
                    new Error("Child delivery suspended: " + child.delivery.lastError),
                  );
                }
              });
              try {
                if (scenario.queued) {
                  await fixture.client.request("chat.send", {
                    sessionKey: scenario.sessionKey,
                    message: scenario.predecessorPrompt,
                    idempotencyKey: randomUUID(),
                  });
                  await wait(scenario.predecessorStarted.promise);
                }
                const accepted = await fixture.client.request<{ status: string; runId: string }>(
                  "chat.send",
                  {
                    sessionKey: scenario.sessionKey,
                    message: scenario.prompt,
                    ...(scenario.queued ? { queueMode: "followup" } : {}),
                    idempotencyKey: randomUUID(),
                  },
                );
                expect(accepted.status).toBe("started");
                if (scenario.queued) {
                  await wait(scenario.enqueued.promise);
                  expect(
                    await fixture.client.request("chat.history", {
                      sessionKey: scenario.sessionKey,
                      inputRunIds: [accepted.runId],
                    }),
                  ).toMatchObject({
                    inputReceipts: [{ runId: accepted.runId, state: "pending", queued: true }],
                  });
                  expect(
                    loadSessionEntry({ agentId: "main", sessionKey: scenario.sessionKey })?.goal,
                  ).toBeUndefined();
                  expect(scenario.parentCalls).toBe(0);
                  scenario.releasePredecessor.resolve();
                }
                if (scenario.delegated) {
                  await wait(scenario.childStarted.promise);
                  if (!scenario.collect) {
                    await wait(scenario.waitingForChild.promise);
                    expect(scenario.parentCalls).toBe(scenario.automatic ? 4 : 3);
                  }
                  scenario.releaseChild.resolve();
                  if (!scenario.collect) {
                    await wait(scenario.committed.promise);
                  }
                } else {
                  expect(
                    await wait(
                      fixture.client.request("agent.wait", {
                        runId: accepted.runId,
                        timeoutMs: 30_000,
                      }),
                    ),
                  ).toMatchObject({ status: "ok" });
                }
                const drained = await wait(waitForGatewayActiveWork(30_000));
                expect(drained.drained, JSON.stringify(drained.snapshot.blockers)).toBe(true);
                expect(
                  loadSessionEntry({ agentId: "main", sessionKey: scenario.sessionKey })?.goal,
                  scenario.name,
                ).toMatchObject({
                  status: "complete",
                  continuationTurns: scenario.automatic ? 2 : 1,
                });
                expect(scenario.parentCalls).toBe(
                  (scenario.delegated ? 6 : 4) + Number(scenario.automatic),
                );
                expect(scenario.childCalls).toBe(Number(scenario.delegated));
                expect(scenario.predecessorCalls).toBe(Number(scenario.queued));
                await wait(scenario.finalReceived.promise);
                const finalMessage = expect.objectContaining({
                  role: "assistant",
                  content: [expect.objectContaining({ type: "text", text: scenario.finalText })],
                });
                expect(scenario.finalMessages).toEqual([finalMessage]);
                const history = await fixture.client.request<{ messages: unknown[] }>(
                  "chat.history",
                  { sessionKey: scenario.sessionKey, limit: 100 },
                );
                expect(
                  history.messages.filter((message) =>
                    records(message).some(
                      (part) => part.type === "text" && part.text === scenario.finalText,
                    ),
                  ),
                ).toEqual([finalMessage]);
                expect(fixture.errors).toEqual([]);
              } finally {
                scenario.releasePredecessor.resolve();
                scenario.releaseChild.resolve();
                unsubscribe();
              }
            }
          },
          async () => {
            for (const scenario of scenarios) {
              scenario.releasePredecessor.resolve();
              scenario.releaseChild.resolve();
            }
            await fixture.close();
          },
        );
      },
    );
  },
);

import { beforeEach, expect, it, vi } from "vitest";
import { buildEmbeddedAgentHookContext } from "../../agents/embedded-agent-runner/run/agent-hook-context.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  createFollowupTurnTestTurn as createTurn,
  executeFollowupTurnForTest as executeFollowupTurn,
  getFollowupTurnTestState,
  resetFollowupTurnTestState,
} from "./followup-turn-execution.test-support.js";
import {
  buildChannelSourceTurnId,
  markChannelIngressSourceTurn,
  carryChannelIngressSourceTurn,
} from "./source-turn-id.js";
import { createMockTypingController } from "./test-helpers.js";

const state = getFollowupTurnTestState();
beforeEach(resetFollowupTurnTestState);

const turnIdFor = (messageId: string) =>
  buildChannelSourceTurnId({
    provider: "examplechat",
    accountId: "default",
    conversationId: "examplechat:7001",
    messageId,
  });

function queuedTurn(runId: string, messageId: string, keyed = true, ingress = keyed) {
  const turn = createTurn({ runId });
  turn.queued.messageId = messageId;
  turn.queued.sourceTurnId = keyed ? turnIdFor(messageId) : undefined;
  if (ingress) {
    markChannelIngressSourceTurn(turn.queued, turnIdFor(messageId));
  }
  turn.queued.prompt = "same text";
  turn.queued.run.senderId = "7001";
  turn.queued.run.messageProvider = "examplechat";
  return turn;
}

let runIds: string[] = [];

function observeRunHookContexts() {
  const runHookContexts: ReturnType<typeof buildEmbeddedAgentHookContext>[] = [];
  state.execute.mockImplementation(async (params: AgentTurnParams) => {
    const runId = runIds[runHookContexts.length];
    const attempt = { runId, sessionKey: "main", sessionId: "session" } as Parameters<
      typeof buildEmbeddedAgentHookContext
    >[0];
    carryChannelIngressSourceTurn(attempt, params.sessionCtx);
    runHookContexts.push(buildEmbeddedAgentHookContext(attempt, "agent", undefined));
    return { runId: runId!, outcome: { kind: "rejected", payload: { text: "done" } } };
  });
  return runHookContexts;
}

async function runQueued(turn: ReturnType<typeof queuedTurn>) {
  await executeFollowupTurn({
    turn,
    defaults: { typing: createMockTypingController(), typingMode: "never", defaultModel: "m" },
    onToolResult: vi.fn(async () => {}),
    onCompactionNoticePayload: vi.fn(async () => {}),
  });
}

it("gives two queued turns from one sender distinct source turn ids that match their messages", async () => {
  runIds = ["run-b", "run-c", "run-d"];
  const runHookContexts = observeRunHookContexts();

  for (const [runId, messageId, keyed] of [
    ["run-b", "815", true],
    ["run-c", "816", true],
    ["run-d", "817", false],
  ] as const) {
    await runQueued(queuedTurn(runId, messageId, keyed));
  }

  expect(state.execute).toHaveBeenCalledTimes(3);
  expect(runHookContexts.map((ctx) => [ctx.runId, ctx.sourceTurnId])).toEqual([
    ["run-b", turnIdFor("815")],
    ["run-c", turnIdFor("816")],
    ["run-d", undefined],
  ]);
  expect(turnIdFor("815")).not.toBe(turnIdFor("816"));
});

it("never shows a queued Gateway turn's caller run id, even when it runs as its channel", async () => {
  runIds = ["run-e", "run-f"];
  const runHookContexts = observeRunHookContexts();
  const gateway = queuedTurn("run-e", "818", true, false);
  gateway.queued.sourceTurnId = "chat-send-client-run-41";
  await runQueued(gateway);
  await runQueued(queuedTurn("run-f", "819"));

  expect(runHookContexts.map((ctx) => [ctx.runId, ctx.sourceTurnId])).toEqual([
    ["run-e", undefined],
    ["run-f", turnIdFor("819")],
  ]);
});

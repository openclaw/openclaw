import { vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { reserveSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import {
  bindGoalContinuationExecution,
  finishGoalContinuationSettlement,
  prepareGoalContinuationContext,
  promoteGoalContinuationYield,
  readGoalContinuationContext,
  recordGoalContinuationSettlement,
  withGoalContinuationSettlement,
} from "./goal-continuation-return.js";
import { createGoalContinuationReturn, type enqueueGoalContinuation } from "./goal-continuation.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import type { FollowupRun } from "./queue/types.js";

// Callers mock ./queue/enqueue.js; queuedStarter reads that mock.

export const identity = {
  sessionId: "goal-session",
  lifecycleRevision: "revision-2",
  goalId: "goal-1",
};
export const normal: EmbeddedAgentRunResult = {
  meta: { durationMs: 0, stopReason: "end_turn" },
  payloads: [{ text: "More work remains." }],
};
export const operations = new Set<ReplyOperation>();
export function entry(): SessionEntry {
  return {
    sessionId: identity.sessionId,
    lifecycleRevision: "revision-2",
    updatedAt: 2000,
    goal: {
      schemaVersion: 1,
      id: identity.goalId,
      status: "active",
      objective: "Finish the checklist",
      createdAt: 1000,
      updatedAt: 1000,
      tokenStart: 0,
      tokensUsed: 0,
      continuationTurns: 0,
    },
  };
}
export function fixture() {
  const controller = new AbortController();
  const operation = createReplyOperation({
    sessionKey: "agent:main:goal",
    sessionId: identity.sessionId,
    resetTriggered: false,
    upstreamAbortSignal: controller.signal,
  });
  operations.add(operation);
  const base: FollowupRun = {
    prompt: "Initial user request",
    enqueuedAt: 1000,
    abortSignal: controller.signal,
    run: {
      agentId: "main",
      agentDir: "/fixture",
      sessionId: identity.sessionId,
      sessionKey: "agent:main:goal",
      sessionFile: "agent:main:goal",
      workspaceDir: "/fixture",
      config: {},
      provider: "test",
      model: "test",
      timeoutMs: 10000,
      blockReplyBreak: "text_end",
    },
  };
  const params: Parameters<typeof enqueueGoalContinuation>[0] = {
    base,
    result: normal,
    initialGoalId: identity.goalId,
    expectedSession: identity,
    sessionKey: "agent:main:goal",
    storePath: "/fixture/sessions.json",
    queueKey: "agent:main:goal",
    settings: { mode: "followup", debounceMs: 0 },
    sourceRunId: "run-1",
    operation,
    runFollowup: vi.fn(async () => {}),
  };
  const reserveInput = () =>
    reserveSessionControllerSource(params.queueKey, {
      policy: params.settings,
      target: captureSessionTarget({
        storeScope: params.storePath,
        sessionKey: params.sessionKey,
        agentId: params.base.run.agentId,
        incarnation: params.expectedSession.sessionId,
      }),
    });
  return { params, controller, operation, reserveInput };
}
export const person = (profileId: string) =>
  createTestOperatorAuthority({ profileId, scopes: ["operator.write"] });
export const BASE_SOURCE_KEY = "agent:main:goal-base-turn";
/** The base turn's own finished source, with the person its ingress recorded as its starter. */
export function bindBaseSource(
  f: ReturnType<typeof fixture>,
  starter: ReturnType<typeof person>,
  startsGoal = false,
) {
  // The producer reads only the finished base turn's adapter. Keeping that source in its own
  // mailbox leaves the Goal session with no queued turn, as after a real turn ends.
  f.params.base.controllerInput = reserveSessionControllerSource(BASE_SOURCE_KEY, {
    policy: f.params.settings,
    target: captureSessionTarget({
      storeScope: "/fixture/base-turn/sessions.json",
      sessionKey: BASE_SOURCE_KEY,
      agentId: "main",
      incarnation: "base-turn-session",
    }),
    adapter: { initiatingPersonalOperator: starter, ...(startsGoal ? { startsGoal } : {}) },
  });
}
/** The starter recorded on the one Goal turn the producer queued. */
export function queuedStarter() {
  const calls = vi.mocked(enqueueFollowupRun).mock.calls;
  if (calls.length !== 1) {
    throw new Error(`expected one queued Goal turn, got ${calls.length}`);
  }
  return calls[0]![1].controllerInput?.sourceAdapter?.initiatingPersonalOperator;
}
export function retainedGoal(existingChild?: SubagentRunRecord) {
  const f = fixture();
  const child: SubagentRunRecord = existingChild ?? {
    runId: "goal-child",
    childSessionKey: "agent:main:subagent:goal-child",
    childAgentId: "main",
    requesterSessionKey: f.params.sessionKey,
    requesterAgentId: "main",
    requesterDisplayKey: f.params.sessionKey,
    task: "Verify the first item",
    cleanup: "keep",
    createdAt: 1000,
    execution: { status: "terminal", endedAt: 1100, outcome: { status: "ok" } },
    completionRequesterSessionId: identity.sessionId,
    completionRequesterLifecycleRevision: identity.lifecycleRevision,
    requesterSettleWake: {
      status: "dispatching",
      attemptCount: 1,
      requesterYieldBatch: true,
      rearmGeneration: 1,
      batchRunIds: ["goal-child"],
    },
  };
  const publish = (
    verifiedSettlement = true,
    runId = "settle-run",
    result = normal,
    succeeded = true,
    entries: SubagentRunRecord[] = [child],
  ) =>
    withGoalContinuationSettlement(
      entries,
      "settle-run",
      () => true,
      () => {
        if (verifiedSettlement) {
          prepareGoalContinuationContext({
            runId,
            sessionKey: f.params.sessionKey,
            sessionEntry: entry(),
          });
        }
        const context = readGoalContinuationContext({ runId, sessionKey: f.params.sessionKey });
        recordGoalContinuationSettlement({
          runId,
          sessionKey: f.params.sessionKey,
          result,
          succeeded,
        });
        return context;
      },
    );
  const retain = (beforeYield?: () => void) =>
    createGoalContinuationReturn(f.params)(() => {
      bindGoalContinuationExecution(f.params.sourceRunId, f.params.sessionKey);
      beforeYield?.();
      promoteGoalContinuationYield({
        requesterTurnRunId: f.params.sourceRunId,
        entries: [child],
        rearmGeneration: child.requesterSettleWake?.rearmGeneration,
      });
    });
  return {
    ...f,
    child,
    retain,
    publish,
    finish: (delivered = true) => finishGoalContinuationSettlement([child], delivered),
  };
}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { runWithCliTurn } from "../../agents/cli-runner/turn-admission.js";
import { runEmbeddedAttempt } from "../../agents/embedded-agent-runner/run/attempt.js";
import { createOpenClawAgentHarness } from "../../agents/harness/builtin-openclaw.js";
import { runAgentHarnessLifecycleAttempt } from "../../agents/harness/lifecycle.js";
import {
  createAttemptParams,
  createBaseAttemptParams,
  createAttemptResult,
  createLifecycleHarness,
} from "../../agents/harness/lifecycle.test-support.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import {
  resolveMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { createChatSendLateFollowupDisposition } from "../../gateway/server-methods/chat-send-late-followup.js";
import type { WorkerSessionPlacementRecord } from "../../gateway/worker-environments/placement-record.js";
import { localPlacement } from "../../gateway/worker-environments/placement-suite.test-support.js";
import { rotateAgentRunRegistryLifecycleGeneration } from "../../infra/agent-run-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  sessionControllerMailboxes,
  submitSessionControllerTask,
  submitSessionControllerInput,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import {
  captureSessionControllerStop,
  stopSession,
} from "../../sessions/session-controller.stop.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { mintReplyMessageActionTurnCapability } from "./agent-runner-utils.js";
import {
  bindGoalContinuationExecution,
  bindCreatedGoalContinuation,
  promoteGoalContinuationYield,
  withGoalContinuationSettlement,
  readGoalContinuationContext,
  prepareGoalContinuationContext,
  recordGoalContinuationSettlement,
  finishGoalContinuationSettlement,
  adoptGoalContinuationReturn,
  revokeGoalContinuationReturn,
} from "./goal-continuation-return.js";
import {
  doesTurnSupersedeGoalWait,
  enqueueTurnSuccessor,
  isAutomaticSuccessorCurrent,
  isGoalContinuationPlacementCurrent,
  createGoalContinuationReturn,
} from "./goal-continuation.js";
import {
  entry,
  fixture,
  identity,
  normal,
  operations,
  retainedGoal,
} from "./goal-continuation.test-support.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";

// mock-isolation: This unit contract observes the actual built-in context consumer without a provider call.
vi.mock("../../agents/embedded-agent-runner/run/attempt.js", () => ({
  runEmbeddedAttempt: vi.fn(async () => createAttemptResult()),
}));

const coordinator = vi.hoisted(() => ({ decide: vi.fn() }));
// mock-isolation: This owner test forces the coordinator's bookkeeping to fail without a real session store, decision model, or verifier.
vi.mock("./goal-verification-coordinator.js", () => ({
  decideGoalTurnEndContinuation: coordinator.decide,
}));

const children = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
// mock-isolation: the wait gate must be observed without a real session store; only the
// conditional clear is replaced, every other goal-store export stays the real one.
const goalStore = vi.hoisted(() => ({ clearWait: vi.fn(async () => ({ cleared: true })) }));
vi.mock("../../config/sessions/goals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/goals.js")>()),
  clearSessionGoalWait: goalStore.clearWait,
}));
// mock-isolation: Child custody is supplied without restoring the process registry.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  listUnsettledRequesterChildren: children,
}));

// mock-isolation: This owner test controls worker publications without opening a database.
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: vi.fn(),
}));
// mock-isolation: Queue insertion is observed here; real draining is covered by server.chat-goal.
vi.mock("./queue/enqueue.js", () => ({
  enqueueFollowupRun: vi.fn(() => true),
}));

const workerPlacement = vi.hoisted(() => ({
  current: vi.fn<() => WorkerSessionPlacementRecord | undefined>(),
  supported: true,
}));
// mock-isolation: The live Gateway owner supplies placement facts; RPC proof uses SQLite.
vi.mock("../../plugins/runtime/gateway-request-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/runtime/gateway-request-scope.js")>()),
  getInProcessGatewayRequestContext: () => ({
    workerSessionPlacementService: {
      prepareSessionPlacement: async () => ({
        prepareRead: () => undefined,
        current: workerPlacement.current,
        release: () => {},
      }),
    },
  }),
}));
// mock-isolation: Only the installed harness's remote-exec support is variable here.
vi.mock("../../agents/harness/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness/registry.js")>()),
  getRegisteredAgentHarness: () =>
    workerPlacement.supported
      ? {
          harness: {
            id: "codex",
            label: "Codex",
            cloudPlacement: { mode: "remote-exec" },
            supports: () => ({ supported: true }),
            runAttempt: async () => normal,
          },
        }
      : undefined,
}));

const cliCompletion = { finishReason: "stop", stopReason: "completed" };
const cliSuccess = { meta: { durationMs: 0, completion: { ...cliCompletion, refusal: false } } };
beforeEach(() => {
  vi.useFakeTimers();
  children.mockResolvedValue([]);
  workerPlacement.supported = true;
  workerPlacement.current.mockReset();
  vi.mocked(enqueueFollowupRun).mockClear();
  goalStore.clearWait.mockClear();
  vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(entry());
  coordinator.decide.mockReset().mockResolvedValue({ queue: true });
});
afterEach(async () => {
  for (const mailbox of sessionControllerMailboxes()) {
    if (mailbox.key === "agent:main:goal") {
      const inputs = [...mailbox.entries];
      inputs.forEach(retireSessionControllerInput);
      await Promise.all(inputs.map((input) => input.settlement.promise));
    }
  }
  try {
    for (const operation of operations) {
      operation.complete();
    }
    await Promise.all([...operations].map((operation) => operation.ownerSettlement));
  } finally {
    operations.clear();
    vi.useRealTimers();
  }
});

describe("Goal continuation eligibility", () => {
  it.each([
    [true, "remote-exec", "workerGoal"],
    [true, "local", "localCodexGoal"],
    [true, "local-no-authority", "localCodexGoal"],
    [true, "worker-turn", undefined],
    [true, "wrong-session", undefined],
    [true, "unsupported", undefined],
    [true, "no-authority", undefined],
    [false, "local", "localCodexGoal"],
    [false, "worker-required", undefined],
    [false, "no-authority", "localCodexGoal"],
  ] as const)("checks Codex Goal admission (placed=%s, %s)", async (placed, mode, marker) => {
    const f = fixture();
    const codexSession = { ...entry(), agentHarnessId: "codex" };
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(codexSession);
    workerPlacement.supported = mode !== "unsupported";
    if (placed) {
      workerPlacement.current.mockReturnValue({
        ...localPlacement(identity.sessionId),
        sessionKey: mode === "wrong-session" ? "other" : f.params.sessionKey,
        state: mode === "local" || mode === "local-no-authority" ? "local" : "requested",
        executionMode: mode === "worker-turn" ? "worker-turn" : "remote-exec",
      });
    }
    if (mode !== "no-authority" && mode !== "local-no-authority") {
      f.params.base.operatorAuthority = createTestOperatorAuthority({
        profileId: "operator",
        scopes: ["operator.admin"],
      });
    }
    if (mode === "worker-required") {
      f.params.base.run.config = { cloudWorkers: { requiredProfile: "worker" } };
    }
    expect(await enqueueTurnSuccessor(f.params)).toBe(Boolean(marker));
    expect(enqueueFollowupRun).toHaveBeenCalledTimes(marker ? 1 : 0);
    if (marker) {
      const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
      expect(queued.goalContinuation).toEqual({ ...identity, [marker]: true });
      const input = submitSessionControllerInput(f.params.queueKey, queued, f.params.settings, {
        storePath: f.params.storePath,
      });
      expect(input.sourceAdapter?.initiatingPersonalOperator).toBe(f.params.base.operatorAuthority);
    }
  });
  it.each([
    ["localCodexGoal", "local", false, true, true],
    ["localCodexGoal", "local", false, false, true],
    ["localCodexGoal", "worker", false, true, false],
    ["localCodexGoal", "worker", false, false, false],
    ["workerGoal", "local", false, true, false],
    ["workerGoal", "worker", false, true, true],
    ["workerGoal", "worker", false, false, false],
    ["localCodexGoal", "local", true, true, false],
    ["localCodexGoal", "local", true, false, false],
  ] as const)(
    "checks %s Codex placement against %s (requires worker=%s, operator=%s)",
    async (marker, current, requiresWorker, hasOperatorAuthority, expected) => {
      workerPlacement.current.mockReturnValue({
        ...localPlacement(identity.sessionId),
        sessionKey: "agent:main:goal",
        state: current === "local" ? "local" : "requested",
        executionMode: "remote-exec",
      });
      await expect(
        isGoalContinuationPlacementCurrent({
          continuation: { ...identity, [marker]: true },
          agentId: "main",
          sessionKey: "agent:main:goal",
          hasOperatorAuthority,
          requiresWorker,
        }),
      ).resolves.toBe(expected);
    },
  );
  it("checks current Goal, stop and runtime facts before continuing", () => {
    const current = entry();
    expect(isAutomaticSuccessorCurrent({ goalContinuation: identity }, undefined)).toBe(false);
    for (const [patch, expected, continuation] of [
      [{}, true],
      [{ goal: undefined }, false],
      [{ goal: { ...current.goal!, status: "paused" } }, false],
      [{ sessionId: "replacement" }, true],
      [{ lifecycleRevision: "revision-3" }, true],
      [{ sessionId: "replacement" }, false, { nativeReturn: true }],
      [{ lifecycleRevision: "revision-3" }, false, { nativeReturn: true }],
      [{ abortedLastRun: true }, false],
      [{ agentHarnessId: "codex" }, false],
      [{ agentHarnessId: "codex" }, true, { localCodexGoal: true }],
      [{ agentHarnessId: "external" }, false],
      [{ goal: { ...current.goal!, id: "new-goal" } }, false],
      [{ goal: { ...current.goal!, updatedAt: 3000 } }, true],
    ] satisfies Array<
      [Partial<SessionEntry>, boolean, ({ localCodexGoal: true } | { nativeReturn: true })?]
    >) {
      expect(
        isAutomaticSuccessorCurrent(
          { goalContinuation: { ...identity, ...continuation } },
          { ...current, ...patch },
        ),
        JSON.stringify(patch),
      ).toBe(expected);
    }
  });
  it("does not turn a scheduled CLI result into an automatic Goal turn", async () => {
    const f = fixture();
    f.params.base.run.scheduledAutomation = { ...TEST_SCHEDULED_TURN, job: makeCronJob({}) };
    f.params.result = cliSuccess;
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
  });
  it("observes fresh token exhaustion before scheduling another turn", () => {
    const current = entry();
    current.goal!.tokenBudget = 50;
    current.totalTokens = 50;
    current.totalTokensFresh = true;
    current.totalTokensVersion = SESSION_TOTAL_TOKENS_VERSION;
    expect(isAutomaticSuccessorCurrent({ goalContinuation: identity }, current)).toBe(false);
    expect(current.goal!.status).toBe("active");
  });
  it.each([
    { meta: { aborted: true } },
    { meta: { yielded: true } },
    { meta: { continuationPending: true as const } },
    { meta: { timeoutPhase: "provider" as const } },
    { meta: { error: { kind: "hook_block" as const, message: "Blocked" } } },
    { meta: { pendingToolCalls: [{ id: "tool-1", name: "exec", arguments: "{}" }] } },
    { meta: { stopReason: "refusal", completion: cliCompletion } },
    { meta: { completion: { refusal: true } } },
    { didSendDeterministicApprovalPrompt: true },
    {
      acceptedSessionSpawns: [
        {
          runId: "child",
          childSessionKey: "agent:main:subagent:child",
          expectsCompletionMessage: true,
        },
      ],
    },
    { payloads: [{ text: "failed", isError: true }] },
  ])("preserves an existing continuation, failure or approval owner: %j", async (result) => {
    const f = fixture();
    f.params.result = { ...normal, ...result, meta: { ...normal.meta, ...result.meta } };
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });
});

describe("Goal queue custody", () => {
  it.each(["direct", "completion"] as const)(
    "leaves the next turn of a scheduled occurrence to the scheduler (%s)",
    async (source) => {
      const f = fixture();
      if (source === "direct") {
        f.params.base.run.scheduledAutomation = { ...TEST_SCHEDULED_TURN, job: makeCronJob({}) };
      } else {
        f.params.base.run.internalEventExecution = { onStarted: vi.fn(), onTerminal: vi.fn() };
        f.params.base.operatorAuthority = createTestOperatorAuthority({
          profileId: "operator",
          scopes: ["operator.write"],
          originStartGrant: "operator.cron",
        });
      }

      expect(await enqueueTurnSuccessor(f.params)).toBe(false);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );

  it.each([
    { calls: undefined, queued: false },
    { calls: 0, queued: false },
    { calls: 2, queued: true },
  ])("continues after an automatic turn only when it called tools ($calls)", async (row) => {
    const f = fixture();
    f.params.base.goalContinuation = identity;
    if (row.calls !== undefined) {
      f.params.result.meta.toolSummary = { calls: row.calls, tools: [] };
    }
    expect(await enqueueTurnSuccessor(f.params)).toBe(row.queued);
  });

  it("queues hidden individual work without cloning the source turn's identity or lifecycle", async () => {
    const f = fixture();
    f.params.base.sourceTurnId = "accepted-source";
    f.params.base.turnAdoptionLifecycle = { onAdopted: () => {} };
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
    expect(queued.prompt).toContain("Advance");
    expect(queued.goalContinuation).toEqual(identity);
    expect(queued.sourceTurnId).toBeUndefined();
    expect(queued.turnAdoptionLifecycle).toBeUndefined();
    expect(queued.disableCollectBatching).toBe(true);
    expect(queued.run.suppressNextUserMessagePersistence).toBe(true);
    expect(queued.run.inputProvenance?.sourceTool).toBe("session_goal_continue");
    expect(vi.mocked(enqueueFollowupRun).mock.calls[0]!.slice(3, 6)).toEqual([
      "message-id",
      f.params.runFollowup,
      false,
    ]);
    f.operation.complete();
    expect(queued.abortSignal?.aborted).toBe(false);
  });
  it.each([
    { source: "a user turn", event: undefined },
    { source: "a background completion", event: {} },
    { source: "a silent completion", event: { deliver: false } },
  ] as const)("binds channel-turn authority only for successors of $source", async ({ event }) => {
    const f = fixture();
    const { base } = f.params;
    Object.assign(base.run, { messageProvider: "discord", agentAccountId: "default" });
    Object.assign(base, { originatingChannel: "discord", originatingTo: "channel:123" });
    if (event) {
      base.run.internalEventExecution = { ...event, onStarted: vi.fn(), onTerminal: vi.fn() };
    }
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
    const runId = "goal-successor";
    const sessionCtx = { Provider: "discord", To: "channel:123", AccountId: "default" };
    const token = mintReplyMessageActionTurnCapability(
      { followupRun: queued, sessionCtx, opts: { runId } },
      runId,
    );
    try {
      const lookup = { token, agentId: "main", runId, sessionKey: "agent:main:goal" };
      Object.assign(lookup, { sessionId: identity.sessionId });
      if (event) {
        // The event's captured route never becomes current-conversation authority.
        expect(token).toBeUndefined();
        expect(queued.run.internalEventExecution).toBeUndefined();
        expect(queued.run.sessionEventOrigin).toEqual(event);
      } else {
        expect(resolveMessageActionTurnCapability(lookup)).toMatchObject({
          toolContext: { currentChannelProvider: "discord", currentChannelId: "channel:123" },
        });
        const otherSession = { ...lookup, sessionKey: "agent:main:other" };
        expect(resolveMessageActionTurnCapability(otherSession)).toBeUndefined();
        revokeMessageActionTurnCapability(token);
        expect(resolveMessageActionTurnCapability(lookup)).toBeUndefined();
      }
    } finally {
      revokeMessageActionTurnCapability(token);
    }
  });
  it("leaves announcing children from earlier turns with their continuation owner", async () => {
    const f = fixture();
    children.mockResolvedValue([{ runId: "earlier-child" }]);
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });
  it("allocates each successor before settling the previous one-shot delivery", async () => {
    const delivered = vi.fn(async () => ({ kind: "delivered" as const }));
    const source = createChatSendLateFollowupDisposition({
      runId: "source",
      originatingChannel: "webchat",
      logGateway: createSubsystemLogger("goal-test"),
      deliver: delivered,
    });
    const first = fixture();
    first.params.base.originatingChannel = "webchat";
    first.params.base.queuedFollowupReplyDisposition = { kind: "deliver", deliver: source.deliver };
    await enqueueTurnSuccessor(first.params);
    let current = vi.mocked(enqueueFollowupRun).mock.calls.at(-1)![1];
    first.operation.complete();
    for (let index = 0; index < 3; index++) {
      const f = fixture();
      f.params.base = current;
      f.params.sourceRunId = "continuation-" + index;
      expect(await enqueueTurnSuccessor(f.params)).toBe(true);
      const next = vi.mocked(enqueueFollowupRun).mock.calls.at(-1)![1];
      if (current.queuedFollowupReplyDisposition?.kind !== "deliver") {
        throw new Error("Missing delivery owner");
      }
      await current.queuedFollowupReplyDisposition.deliver({
        kind: "queued-followup",
        runId: f.params.sourceRunId,
        originatingChannel: "webchat",
        payloads: [{ text: "Progress" }],
        completion: { kind: "completed" },
      });
      f.operation.complete();
      current = next;
    }
    expect(delivered).toHaveBeenCalledTimes(3);
  });
  it.each(["stop", "new input", "goal replacement"])(
    "rechecks %s after the worker read yields",
    async (change) => {
      const f = fixture();
      const read = createDeferred<SessionEntry | undefined>();
      vi.mocked(readSessionEntryReadOnlyInWorker).mockReturnValue(read.promise);
      const pending = enqueueTurnSuccessor(f.params);
      const current = entry();
      if (change === "stop") {
        f.controller.abort();
      }
      if (change === "new input") {
        f.reserveInput();
      }
      if (change === "goal replacement") {
        current.goal!.id = "new-goal";
      }
      read.resolve(current);
      expect(await pending).toBe(false);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );
  // Post-turn session maintenance waits in the mailbox as a native task. It never evaluates
  // the Goal, so deferring to it would stall the Goal until the next message.
  it("continues past queued post-turn upkeep but defers to a queued reply turn", async () => {
    const f = fixture();
    const upkeep = submitSessionControllerTask(f.params.queueKey, {
      target: captureSessionTarget({
        storeScope: f.params.storePath,
        sessionKey: f.params.sessionKey,
        agentId: f.params.base.run.agentId,
        incarnation: f.params.expectedSession.sessionId,
      }),
      projectSessionActive: false,
      start: () => {},
    });
    upkeep.catch(() => {});
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    f.reserveInput();
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
  });
  it("invalidates an enqueued nudge when source delivery subsequently fails", async () => {
    const f = fixture();
    await enqueueTurnSuccessor(f.params);
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
    f.operation.fail("run_failed", new Error("delivery failed"));
    f.operation.complete();
    expect(queued.abortSignal?.aborted).toBe(true);
  });
  it("finalizes the turn exactly as today when verification bookkeeping throws", async () => {
    // F8 FAIL-OPEN: a store error after a verifier timeout must not reject turn
    // finalization. The turn proceeds as if the gate were absent: today's nudge
    // is queued, nothing is authorized, and no error escapes.
    const f = fixture();
    coordinator.decide.mockRejectedValue(new Error("verification store unavailable"));
    await expect(enqueueTurnSuccessor(f.params)).resolves.toBe(true);
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]![1];
    expect(queued.prompt).toContain("Advance");
    expect(queued.goalContinuation).toEqual(identity);
  });
  it("falls back to today's behavior when only the budget write fails", async () => {
    const f = fixture();
    coordinator.decide.mockRejectedValue(new Error("session store closed"));
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
  });
});

describe("Goal return from committed child custody", () => {
  it.each([
    "created",
    "no creation",
    "other run",
    "missing run",
    "other session",
    "other agent",
    "other store",
    "stopped",
    "terminal source",
    "retired generation",
    "mutated entry handle",
    "replacement Goal",
    "scheduled turn",
    "scheduled completion",
  ])("binds a newly created Goal only to its admitted chat return: %s", async (mode) => {
    const f = retainedGoal();
    f.params.initialGoalId = undefined;
    f.params.expectedSession = { ...identity };
    if (mode === "scheduled turn") {
      f.params.base.run.scheduledAutomation = { ...TEST_SCHEDULED_TURN, job: makeCronJob({}) };
    } else if (mode === "scheduled completion") {
      f.params.base.operatorAuthority = createTestOperatorAuthority({
        profileId: "operator",
        scopes: ["operator.write"],
        originStartGrant: "operator.cron",
      });
    }
    f.retain(() => {
      if (mode === "no creation") {
        return;
      }
      if (mode === "stopped") {
        f.controller.abort();
      } else if (mode === "terminal source") {
        f.operation.complete();
      } else if (mode === "retired generation") {
        rotateAgentRunRegistryLifecycleGeneration();
      } else if (mode === "mutated entry handle") {
        f.params.expectedSession.sessionId = "different-session";
        f.params.expectedSession.lifecycleRevision = "different-revision";
      }
      const created = {
        runId:
          mode === "missing run"
            ? undefined
            : mode === "other run"
              ? "command-run"
              : f.params.sourceRunId,
        sessionKey: mode === "other session" ? "agent:main:other" : f.params.sessionKey,
        agentId: mode === "other agent" ? "other" : "main",
        storePath: mode === "other store" ? "/other/sessions.json" : f.params.storePath,
        goalId: identity.goalId,
      };
      bindCreatedGoalContinuation(created);
      if (mode === "replacement Goal") {
        bindCreatedGoalContinuation({ ...created, goalId: "replacement-goal" });
      }
    });
    f.operation.complete();
    const shouldContinue = ["created", "mutated entry handle", "replacement Goal"].includes(mode);
    const context = f.publish();
    if (shouldContinue) {
      expect(context?.text).toContain("Active goal: Finish the checklist");
    } else {
      expect(context).toBeUndefined();
    }
    await f.finish();
    expect(enqueueFollowupRun).toHaveBeenCalledTimes(Number(shouldContinue));
    if (shouldContinue) {
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].goalContinuation).toEqual(identity);
    }
  });

  it.each([false, true])(
    "resumes the Goal on its last partition (retired peer: %s)",
    async (retiredPeer) => {
      const f = retainedGoal();
      const batchRunIds = ["goal-child", "goal-sibling", ...(retiredPeer ? ["retired-child"] : [])];
      f.child.requesterSettleWake = { ...f.child.requesterSettleWake!, batchRunIds };
      const sibling: SubagentRunRecord = {
        ...f.child,
        runId: "goal-sibling",
        childSessionKey: `${f.child.childSessionKey}-sibling`,
        requesterSettleWake: {
          ...f.child.requesterSettleWake!,
          batchRunIds,
        },
      };
      createGoalContinuationReturn(f.params)(() => {
        bindGoalContinuationExecution(f.params.sourceRunId, f.params.sessionKey);
        promoteGoalContinuationYield({
          requesterTurnRunId: f.params.sourceRunId,
          entries: [f.child, sibling],
          rearmGeneration: 1,
        });
      });
      f.operation.complete();
      // The first ready result is an ordinary settle turn while its sibling still works.
      // Dispatch records only the ready partition in each member's wake.
      f.child.requesterSettleWake = {
        ...f.child.requesterSettleWake!,
        batchRunIds: [f.child.runId],
      };
      expect(f.publish()).toBeUndefined();
      await f.finish();
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      const context = f.publish(true, "settle-run", normal, true, [sibling]);
      expect(context?.text).toContain("Active goal: Finish the checklist");
      sibling.requesterSettleWake = {
        ...sibling.requesterSettleWake!,
        batchRunIds: [sibling.runId],
      };
      await finishGoalContinuationSettlement([sibling], true);
      expect(enqueueFollowupRun).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["openclaw", "settle-run", true],
    ["codex", "settle-run", true],
    ["codex", "independent-command", false],
    ["external", "settle-run", false],
    ["cli", "settle-run", true],
  ] as const)(
    "carries Goal context through %s admission for %s and rechecks queue eligibility",
    async (runtime, runId, shouldQueue) => {
      const { child, retain, finish, operation, params: goalParams } = retainedGoal();
      const { sessionKey } = goalParams;
      retain();
      operation.complete();
      const sessionEntry = { ...entry(), agentHarnessId: runtime === "cli" ? undefined : runtime };
      vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(sessionEntry);
      await withGoalContinuationSettlement(
        [child],
        "settle-run",
        () => true,
        async () => {
          prepareGoalContinuationContext({ runId: "settle-run", sessionKey, sessionEntry });
          const params = {
            ...createBaseAttemptParams(),
            runId,
            sessionKey,
            sessionId: identity.sessionId,
            currentInboundContext: { text: "Preserve the requester context." },
          };
          let context: string | undefined;
          let result = normal;
          if (runtime === "cli") {
            const cliParams = { ...params, provider: "fixture-cli", model: params.modelId };
            result = await runWithCliTurn(cliParams, async (attempt) => {
              context = attempt.currentInboundContext?.text;
              return cliSuccess;
            });
          } else {
            const embeddedAttempt = vi.mocked(runEmbeddedAttempt).mockClear();
            const runHarness = vi.fn<AgentHarness["runAttempt"]>(async () => createAttemptResult());
            const harness =
              runtime === "openclaw"
                ? createOpenClawAgentHarness()
                : createLifecycleHarness({ id: runtime, runAttempt: runHarness });
            await runAgentHarnessLifecycleAttempt(harness, { ...createAttemptParams(), ...params });
            const call =
              runtime === "openclaw" ? embeddedAttempt.mock.calls[0] : runHarness.mock.lastCall;
            context = call?.[0].currentInboundContext?.text;
          }
          expect(context).toContain("Preserve the requester context.");
          const expectGoalContext = runId === "settle-run";
          expect(context?.includes("Active goal: Finish the checklist")).toBe(expectGoalContext);
          recordGoalContinuationSettlement({ runId, sessionKey, result, succeeded: true });
        },
      );
      await finish();
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(Number(shouldQueue));
    },
  );

  it("keeps the original route and independently retained operator restriction until queue handoff", async () => {
    const f = retainedGoal();
    const { base } = f.params;
    let holds = 1;
    const source = createTestOperatorAuthority({
      profileId: "goal-owner",
      scopes: ["operator.write"],
      retain() {
        holds++;
        return () => {
          holds--;
        };
      },
    });
    base.operatorAuthority = source;
    const released = vi.fn();
    base[replyCallbackCustody] = { retain: () => released };
    base.originatingThreadId = "original-thread";
    base.originatingChannel = "webchat";
    const delivered = vi.fn(async () => ({ kind: "delivered" as const }));
    const sourceReply = createChatSendLateFollowupDisposition({
      runId: "source",
      originatingChannel: "webchat",
      logGateway: createSubsystemLogger("goal-return-test"),
      deliver: delivered,
    });
    sourceReply.recordQueued();
    base.queuedFollowupReplyDisposition = { kind: "deliver", deliver: sourceReply.deliver };
    f.retain();
    await sourceReply.deliver({
      kind: "queued-followup",
      runId: "source",
      originatingChannel: "webchat",
      payloads: [],
      completion: { kind: "completed" },
    });
    f.operation.complete();
    holds--; // The original chat input has settled, but child custody is independent.
    expect(holds).toBe(1);
    expect(released).not.toHaveBeenCalled();
    expect(f.publish()?.text).toContain("Active goal: Finish the checklist");
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
    await f.finish();
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1];
    expect(queued?.originatingThreadId).toBe("original-thread");
    expect(queued?.operatorAuthority).toBe(source);
    expect(queued?.controllerInput?.sourceAdapter?.initiatingPersonalOperator).toBe(source);
    expect(queued?.goalContinuation).toEqual(identity);
    if (queued?.queuedFollowupReplyDisposition?.kind !== "deliver") {
      throw new Error("Goal lost its original reply route");
    }
    await queued.queuedFollowupReplyDisposition.deliver({
      kind: "queued-followup",
      runId: "goal-nudge",
      originatingChannel: "webchat",
      payloads: [{ text: "Checklist work continued" }],
      completion: { kind: "completed" },
    });
    expect(delivered).toHaveBeenCalledTimes(2);
    expect(holds).toBe(0);
    expect(released).toHaveBeenCalledOnce();
    await f.finish();
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });

  it.each(["resumed", "replaced session", "unknown session", "stopped"])(
    "retains a yielded goal across paused child adoption: %s",
    async (state) => {
      const f = retainedGoal();
      const release = vi.fn();
      f.params.base.operatorAuthority = createTestOperatorAuthority({
        profileId: "goal-owner",
        scopes: ["operator.write"],
        retain: () => release,
      });
      f.child.childSessionIdentity = { sessionId: "worker", lifecycleRevision: "first" };
      f.retain();
      f.operation.complete();
      const next = {
        ...f.child,
        runId: "resumed-child",
        taskRunId: f.child.runId,
        requesterSettleWake: { ...f.child.requesterSettleWake!, batchRunIds: ["resumed-child"] },
      };
      const admitted =
        state === "unknown session"
          ? undefined
          : {
              sessionId: "worker",
              lifecycleRevision: state === "replaced session" ? "other" : "first",
            };
      adoptGoalContinuationReturn(f.child, next, admitted);
      if (state === "stopped") {
        revokeGoalContinuationReturn(next);
      }
      expect(f.publish()).toBeUndefined();
      const context = f.publish(true, "settle-run", normal, true, [next]);
      expect(context !== undefined).toBe(state === "resumed");
      await finishGoalContinuationSettlement([next], true);
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(state === "resumed" ? 1 : 0);
      expect(release).toHaveBeenCalled();
    },
  );

  it("does not lend a chat Goal to a different command executing in inherited context", async () => {
    const f = retainedGoal();
    createGoalContinuationReturn(f.params)(() => {
      bindGoalContinuationExecution(f.params.sourceRunId, f.params.sessionKey);
      promoteGoalContinuationYield({
        requesterTurnRunId: "independent-command",
        entries: [f.child],
        rearmGeneration: 1,
      });
    });
    expect(f.publish()).toBeUndefined();
    await f.finish();
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it("cancels the retained return when Stop arrives while children own the turn", async () => {
    const f = retainedGoal();
    f.retain();
    f.operation.complete();
    f.controller.abort();
    expect(f.publish()).toBeUndefined();
    await f.finish();
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it("does not carry a revoked settle capability into context or terminal publication", async () => {
    const f = retainedGoal();
    f.retain();
    f.operation.complete();
    let current = true;
    withGoalContinuationSettlement(
      [f.child],
      "settle-run",
      () => current,
      () => {
        prepareGoalContinuationContext({
          runId: "settle-run",
          sessionKey: f.params.sessionKey,
          sessionEntry: entry(),
        });
        current = false;
        expect(
          readGoalContinuationContext({ runId: "settle-run", sessionKey: f.params.sessionKey }),
        ).toBeUndefined();
        recordGoalContinuationSettlement({
          runId: "settle-run",
          sessionKey: f.params.sessionKey,
          result: normal,
          succeeded: true,
        });
      },
    );
    await f.finish();
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it("releases an obsolete return when a newer requester owns the same child cohort", async () => {
    const first = retainedGoal();
    const release = vi.fn();
    const authority = createTestOperatorAuthority({
      profileId: "goal-owner",
      scopes: ["operator.write"],
      retain: () => release,
    });
    first.params.base.operatorAuthority = authority;
    first.retain();
    first.operation.complete();
    const next = retainedGoal(first.child);
    next.params.sourceRunId = "new-source-run";
    next.params.base.operatorAuthority = authority;
    next.retain();
    expect(release).toHaveBeenCalledOnce();
    next.operation.complete();
    next.publish();
    await next.finish();
    expect(release).toHaveBeenCalledTimes(2);
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });

  it.each(["settle-run", "new-attempt"])(
    "reuses only the exact terminal command receipt on transport replay (%s)",
    async (runId) => {
      const f = retainedGoal();
      f.retain();
      f.operation.complete();
      f.publish();
      withGoalContinuationSettlement(
        [f.child],
        runId,
        () => true,
        () => {},
      );
      await f.finish();
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(runId === "settle-run" ? 1 : 0);
    },
  );

  it.each([
    ...(["paused", "blocked", "complete", "usage_limited", "budget_limited"] as const).map(
      (status) => ({ change: status, patch: { goal: { ...entry().goal!, status } } }),
    ),
    { change: "cleared", patch: { goal: undefined } },
    { change: "replaced", patch: { goal: { ...entry().goal!, id: "new-goal" } } },
    { change: "stopped", patch: { abortedLastRun: true } },
  ])("rechecks $change after the command final and batch commit", async ({ patch }) => {
    const f = retainedGoal();
    f.retain();
    f.operation.complete();
    f.publish();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue({ ...entry(), ...patch });
    await f.finish();
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it.each([
    "queued input",
    "unsettled sibling",
    "delivery failure",
    "command failure",
    "timeout",
    "yield",
    "unverified command",
    "different run",
  ])("does not turn %s into autonomous command work", async (boundary) => {
    const f = retainedGoal();
    f.retain();
    f.operation.complete();
    const result =
      boundary === "timeout"
        ? { ...normal, meta: { ...normal.meta, timeoutPhase: "provider" as const } }
        : boundary === "yield"
          ? { ...normal, meta: { ...normal.meta, yielded: true } }
          : normal;
    f.publish(
      boundary !== "unverified command",
      boundary === "different run" ? "other-run" : "settle-run",
      result,
      boundary !== "command failure" && boundary !== "unverified command",
    );
    if (boundary === "queued input") {
      f.reserveInput();
    }
    if (boundary === "unsettled sibling") {
      children.mockResolvedValue([{ runId: "sibling" }]);
    }
    await f.finish(boundary !== "delivery failure");
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it.each(["Stop", "source retirement"])(
    "checks %s again after asynchronous final enqueue preparation",
    async (boundary) => {
      const f = retainedGoal();
      f.retain();
      f.operation.complete();
      f.publish();
      const readStarted = createDeferred();
      const read = createDeferred<SessionEntry | undefined>();
      vi.mocked(readSessionEntryReadOnlyInWorker).mockImplementation(() => {
        readStarted.resolve();
        return read.promise;
      });
      const finishing = f.finish();
      await readStarted.promise;
      let stopped: ReturnType<typeof stopSession> | undefined;
      if (boundary === "Stop") {
        const capture = captureSessionControllerStop({
          targets: [
            captureSessionTarget({
              storeScope: f.params.storePath,
              sessionKey: f.params.sessionKey,
              agentId: f.params.base.run.agentId,
              incarnation: identity.sessionId,
            }),
          ],
        });
        expect(capture.queuedInputs).toHaveLength(1);
        stopped = stopSession({
          source: "client-session",
          capture,
          hookContext: { sessionKey: f.params.sessionKey },
        });
        expect(await stopped.completed).toMatchObject({ queuedCancelled: 1 });
        expect(f.controller.signal.aborted).toBe(false);
      }
      if (boundary === "source retirement") {
        revokeGoalContinuationReturn(f.child);
      }
      read.resolve(entry());
      await finishing;
      await stopped?.settled;
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );
});

// The wait gate must not cancel the wait with the very turn that armed it: this is
// the central "call goal_wait again in the follow-up turn" flow. Only a genuine
// later user turn supersedes a pending wait; an internal wake turn never does.
describe("Goal wait cancellation", () => {
  const waitFor = (setAtMs: number) => ({
    untilMs: Date.now() + 600_000,
    reason: "waiting for CI",
    kind: "duration" as const,
    setAtMs,
    waitCount: 1,
    totalWaitMs: 60_000,
  });
  const armWait = (f: ReturnType<typeof fixture>, setAtMs: number) => {
    f.params.base.run.config = {
      agents: { defaults: { experimental: { goalWait: true } } },
    } as ReturnType<typeof fixture>["params"]["base"]["run"]["config"];
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue({
      ...entry(),
      goal: { ...entry().goal!, wait: waitFor(setAtMs), waitCount: 1, totalWaitMs: 60_000 },
    });
    return f;
  };

  it.each([
    ["the arming turn", 0],
    ["a later ordinal within the same turn", 500],
  ])("keeps the wait armed for %s", async (_label, offset) => {
    const prepared = fixture();
    const f = armWait(prepared, prepared.params.base.enqueuedAt + offset);
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(goalStore.clearWait).not.toHaveBeenCalled();
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it("cancels the wait for a genuine user turn admitted after it was armed", async () => {
    const f = armWait(fixture(), 100);
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    expect(goalStore.clearWait).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
  });

  it("never cancels the wait on an internal session-event wake turn", async () => {
    const f = armWait(fixture(), 100);
    f.params.base.run.internalEventExecution = {};
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(goalStore.clearWait).not.toHaveBeenCalled();
  });

  it("never cancels the wait on an automatic goal continuation", async () => {
    const f = armWait(fixture(), 100);
    f.params.base.goalContinuation = { ...identity };
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(goalStore.clearWait).not.toHaveBeenCalled();
  });

  it("classifies the turn, not the clock, for internal and automatic turns", () => {
    const f = fixture();
    expect(doesTurnSupersedeGoalWait(f.params.base, waitFor(900))).toBe(true);
    f.params.base.run.internalEventExecution = {};
    expect(doesTurnSupersedeGoalWait(f.params.base, waitFor(900))).toBe(false);
    delete f.params.base.run.internalEventExecution;
    f.params.base.goalContinuation = { ...identity };
    expect(doesTurnSupersedeGoalWait(f.params.base, waitFor(900))).toBe(false);
  });
});

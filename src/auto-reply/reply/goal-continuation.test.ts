import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createRequesterSettleBatchCompletion } from "../../agents/subagents/announce/subagent-announce.requester-settle-state.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../../cron/scheduled-occurrence.test-support.js";
import {
  resolveMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { createChatSendLateFollowupDisposition } from "../../gateway/server-methods/chat-send-late-followup.js";
import type { WorkerSessionPlacementRecord } from "../../gateway/worker-environments/placement-record.js";
import { localPlacement } from "../../gateway/worker-environments/placement-suite.test-support.js";
import { SessionAccessRefusedError } from "../../infra/operator-authority-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { waitForGatewayRootWorkIdle } from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { withSessionControllerSource } from "../../sessions/session-controller.context.js";
import {
  attachSessionControllerInputOperation,
  deferSessionControllerClaimBeforeExecution,
} from "../../sessions/session-controller.mailbox-claim.js";
import {
  claimSessionControllerInput,
  claimSessionControllerTask,
  holdSessionControllerSourceWithdrawal,
  releaseSessionControllerClaim,
  releaseSessionControllerSourceTurn,
  reserveSessionControllerSource,
  sessionControllerMailboxes,
  submitSessionControllerTask,
  submitSessionControllerInput,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { mintReplyMessageActionTurnCapability } from "./agent-runner-utils.js";
import {
  deliverGoalCommandResult,
  enqueueTurnSuccessor,
  isAutomaticSuccessorCurrent,
  isGoalContinuationPlacementCurrent,
  readGoalStarter,
  recordGoalCommandSettlement,
  resumeGoalAfterWithdrawal,
  resumeParkedGoal,
} from "./goal-continuation.js";
import { entry, fixture, identity, normal, operations } from "./goal-continuation.test-support.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";

const children = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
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
  vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(entry());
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
      [{ abortedLastRun: true }, false],
      [{ agentHarnessId: "codex" }, false],
      [{ agentHarnessId: "codex" }, true, { localCodexGoal: true }],
      [{ agentHarnessId: "external" }, false],
      [{ goal: { ...current.goal!, id: "new-goal" } }, false],
      [{ goal: { ...current.goal!, updatedAt: 3000 } }, true],
    ] satisfies Array<[Partial<SessionEntry>, boolean, { localCodexGoal: true }?]>) {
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
  it("checks committed spend rather than context before scheduling another turn", () => {
    const current = entry();
    current.goal!.tokenBudget = 50;
    current.totalTokens = 50;
    current.totalTokensFresh = true;
    current.totalTokensVersion = SESSION_TOTAL_TOKENS_VERSION;
    expect(isAutomaticSuccessorCurrent({ goalContinuation: identity }, current)).toBe(true);
    current.goal!.tokensUsed = 50;
    expect(isAutomaticSuccessorCurrent({ goalContinuation: identity }, current)).toBe(false);
    expect(current.goal!.status).toBe("active");
  });
  it("does not start a CLI successor after settlement limits the Goal", async () => {
    const f = fixture();
    const current = entry();
    current.goal!.tokenBudget = 50;
    current.goal!.status = "usage_limited";
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(current);
    f.params.result = {
      ...normal,
      meta: { ...normal.meta, executionTrace: { runner: "cli", fallbackUsed: false } },
    };
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });
  it("starts the first continuation for a Goal created during an unmetered CLI fallback", async () => {
    const f = fixture();
    const current = entry();
    current.goal!.tokenBudget = 50;
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(current);
    f.params.result = {
      ...normal,
      meta: { ...normal.meta, executionTrace: { runner: "cli", fallbackUsed: true } },
    };
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
  });
  it("continues a budgeted Goal after a CLI turn that reports usage", async () => {
    const f = fixture();
    const current = entry();
    current.goal!.tokenBudget = 50_000;
    current.goal!.tokensUsed = 12_000;
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue(current);
    f.params.result = {
      ...normal,
      meta: {
        ...normal.meta,
        executionTrace: { runner: "cli", fallbackUsed: false },
        agentMeta: {
          sessionId: "cli-session",
          provider: "anthropic",
          model: "claude",
          usage: { input: 9_000, output: 3_000 },
        },
      },
    };
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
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

it.each(["withdrawal", "helper result"] as const)(
  "drains only the matching store when two parked Goals share a session key (%s)",
  async (cause) => {
    const queue = await vi.importActual<typeof import("./queue/enqueue.js")>("./queue/enqueue.js");
    const park = async (storePath: string, runId: string) => {
      const f = fixture(storePath);
      f.params.sourceRunId = runId;
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const waiting = f.reserveInput();
      waiting.custody.rpcAccepted = true;
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      retireSessionControllerInput(starter);
      await starter.settlement.promise;
      await f.operation.ownerSettlement;
      return { waiting, ...f.params };
    };
    const a = await park("/fixture/store-a/sessions.json", "first");
    const b = await park("/fixture/store-b/sessions.json", "second");
    expect(a.waiting.mailbox.owner).not.toBe(b.waiting.mailbox.owner);
    const wake = "shared-command";
    if (cause === "helper result") {
      const deliver = (turn: typeof a, run: () => Promise<void>) =>
        deliverGoalCommandResult(
          { sessionKey: turn.sessionKey, runId: wake, input: turn.waiting },
          run,
        );
      const record = (turn: typeof a) =>
        recordGoalCommandSettlement({
          sessionKey: turn.sessionKey,
          storePath: turn.storePath,
          agentId: "main",
          runId: wake,
          result: normal,
          succeeded: true,
        });
      await deliver(a, async () => {
        await deliver(b, async () => record(b));
        record(a);
      });
      for (const turn of [a, b]) {
        await resumeParkedGoal(turn.sessionKey, wake, {
          storePath: turn.storePath,
          agentId: "main",
        });
      }
    }
    try {
      await vi.mocked(enqueueFollowupRun).withImplementation(queue.enqueueFollowupRun, async () => {
        for (const turn of [a, b]) {
          expect(holdSessionControllerSourceWithdrawal(turn.waiting).commit("rpc")).toBe(true);
          await resumeGoalAfterWithdrawal(turn.sessionKey, turn.waiting);
          await vi.advanceTimersByTimeAsync(0);
          await waitForGatewayRootWorkIdle({});
          expect(turn.runFollowup).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              messageId: [
                "goal",
                identity.sessionId,
                identity.goalId,
                cause === "helper result" ? wake : turn.sourceRunId,
              ].join(":"),
              controllerInput: expect.objectContaining({
                target: expect.objectContaining({ storeScope: turn.storePath }),
              }),
            }),
          );
          if (turn === a) {
            expect(b.runFollowup).not.toHaveBeenCalled();
          }
        }
      });
    } finally {
      await vi.runOnlyPendingTimersAsync();
    }
  },
);

describe("Goal queue custody", () => {
  it("recognizes a preparing input when its RPC is accepted after deferral", async () => {
    const f = fixture();
    const starter = f.reserveInput();
    f.params.base.controllerInput = starter;
    const queued = f.reserveInput();
    expect(queued.custody.rpcAccepted).toBeUndefined();
    expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
      false,
    );
    queued.custody.rpcAccepted = true;
    const waiting = claimSessionControllerTask(queued, () => {}, "queued_followup");
    const hold = holdSessionControllerSourceWithdrawal(queued);
    f.operation.complete();
    retireSessionControllerInput(starter);
    await starter.settlement.promise;
    expect(hold.commit("rpc")).toBe(true);
    await expect(waiting).rejects.toBe("rpc");
    await resumeGoalAfterWithdrawal(f.params.sessionKey, queued);
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });
  it.each(["failed", "refused", "put back"] as const)(
    "withdraws the older input after a priority turn is %s",
    async (outcome) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const queued = f.reserveInput();
      queued.custody.rpcAccepted = true;
      queued.fromPerson = false;
      const waiting = claimSessionControllerTask(queued, () => {}, "queued_followup");
      const hold = holdSessionControllerSourceWithdrawal(queued);
      try {
        expect(
          await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params)),
        ).toBe(false);
        f.operation.complete();
        retireSessionControllerInput(starter);
        await starter.settlement.promise;
        const later = f.reserveInput();
        later.fromPerson = true;
        const claim = await claimSessionControllerTask(later, () => {}, "visible");
        expect(queued.claim).toBeUndefined();
        if (outcome === "failed") {
          const turn = createReplyOperation({
            sessionKey: f.params.sessionKey,
            sessionId: identity.sessionId,
            turnKind: "visible",
            resetTriggered: false,
            mailboxClaim: claim,
          });
          turn.setPhase("running");
          turn.fail("run_failed", new Error("later turn failed"));
          turn.complete();
        } else if (outcome === "refused") {
          later.custody.failure = new Error("queued request refused");
        } else {
          expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
        }
        releaseSessionControllerClaim(claim);
        if (outcome === "refused") {
          await expect(claim.settlement.promise).rejects.toThrow("Source cleanup failed");
        } else {
          await claim.settlement.promise;
        }
        if (outcome === "put back") {
          expect(later.phase).toBe("waiting");
          expect(later.claim).toBeUndefined();
          expect(holdSessionControllerSourceWithdrawal(later).commit("rpc")).toBe(true);
          await later.settlement.promise;
        }
        expect(hold.commit("rpc")).toBe(true);
        await expect(waiting).rejects.toBe("rpc");
        await resumeGoalAfterWithdrawal(f.params.sessionKey, queued);
        expect(enqueueFollowupRun).toHaveBeenCalledTimes(outcome === "put back" ? 1 : 0);
      } finally {
        hold.release();
      }
    },
  );

  it.each(["before", "after"] as const)(
    "resumes after withdrawing a later input observed %s operation installation",
    async (when) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const first = f.reserveInput();
      first.custody.rpcAccepted = true;
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      retireSessionControllerInput(starter);
      await starter.settlement.promise;
      const later =
        when === "before"
          ? f.reserveInput()
          : submitSessionControllerInput(
              f.params.queueKey,
              { ...f.params.base, controllerInput: undefined },
              f.params.settings,
              { storePath: f.params.storePath },
            );
      later.custody.rpcAccepted = true;
      expect(holdSessionControllerSourceWithdrawal(first).commit("rpc")).toBe(true);
      const claim = await claimSessionControllerTask(later, () => {}, "queued_followup");
      const operation =
        when === "after"
          ? createReplyOperation({
              sessionKey: f.params.sessionKey,
              sessionId: identity.sessionId,
              turnKind: "queued_followup",
              resetTriggered: false,
              mailboxClaim: claim,
            })
          : undefined;
      await resumeGoalAfterWithdrawal(f.params.sessionKey, first);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      operation?.fail("run_failed", new Error("Preparation unavailable"));
      operation?.complete();
      expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;
      expect(later.phase).toBe("waiting");
      expect(holdSessionControllerSourceWithdrawal(later).commit("rpc")).toBe(true);
      await resumeGoalAfterWithdrawal(f.params.sessionKey, later);
      expect(enqueueFollowupRun).toHaveBeenCalledOnce();
    },
  );

  it.each(["foreground", "upkeep"] as const)(
    "handles withdrawal after a failed direct %s turn without an RPC input",
    async (kind) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const failure = new Error("direct turn failed");
      const direct = withSessionTurn(
        {
          sessionKey: f.params.sessionKey,
          sessionId: identity.sessionId,
          target: starter.target,
          projectSessionActive: kind === "upkeep" ? false : undefined,
        },
        async (operation) => {
          expect(operation).toBeDefined();
          throw failure;
        },
      );
      const rejected = expect(direct).rejects.toBe(failure);
      const waiting = f.reserveInput();
      waiting.custody.rpcAccepted = true;
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      f.operation.complete();
      retireSessionControllerInput(starter);
      await starter.settlement.promise;
      await rejected;
      expect(holdSessionControllerSourceWithdrawal(waiting).commit("rpc")).toBe(true);
      await resumeGoalAfterWithdrawal(f.params.sessionKey, waiting);
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(kind === "upkeep" ? 1 : 0);
    },
  );

  it("keeps a foreground takeover visible during the last withdrawal read", async () => {
    const f = fixture();
    const starter = f.reserveInput();
    f.params.base.controllerInput = starter;
    const waiting = f.reserveInput();
    waiting.custody.rpcAccepted = true;
    expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
      false,
    );
    f.operation.complete();
    retireSessionControllerInput(starter);
    await starter.settlement.promise;
    await f.operation.ownerSettlement;
    expect(holdSessionControllerSourceWithdrawal(waiting).commit("rpc")).toBe(true);
    await waiting.settlement.promise;
    const failure = new Error("Foreground turn failed");
    const read = createDeferred();
    const release = createDeferred();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockImplementationOnce(async () => {
      read.resolve();
      await release.promise;
      return entry();
    });
    const check = resumeGoalAfterWithdrawal(f.params.sessionKey, waiting);
    await read.promise;
    try {
      await expect(
        withSessionTurn(
          {
            sessionKey: f.params.sessionKey,
            sessionId: identity.sessionId,
            target: waiting.target,
          },
          async (operation) => {
            expect(operation).toBeDefined();
            throw failure;
          },
        ),
      ).rejects.toBe(failure);
    } finally {
      release.resolve();
    }
    await check;
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
    expect(waiting.mailbox.owner.mailbox).toBeUndefined();
  });

  it("does not resume a stale goal after a direct agent turn fails", async () => {
    const f = fixture();
    const starter = f.reserveInput();
    f.params.base.controllerInput = starter;
    const first = f.reserveInput();
    first.protocolRunId = "ordinary-agent-turn";
    const second = f.reserveInput();
    first.custody.rpcAccepted = true;
    second.custody.rpcAccepted = true;
    expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
      false,
    );
    f.operation.complete();
    retireSessionControllerInput(starter);
    await starter.settlement.promise;
    const failure = new Error("direct agent request failed");
    await expect(
      withSessionTurn(
        {
          controllerInput: first,
          sessionKey: f.params.sessionKey,
          sessionId: identity.sessionId,
          target: first.target,
        },
        async (operation) => {
          expect(operation).toBeDefined();
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    expect(holdSessionControllerSourceWithdrawal(second).commit("rpc")).toBe(true);
    await resumeGoalAfterWithdrawal(f.params.sessionKey, second);
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it.each(["channel", "rpc"] as const)(
    "does not revive the starter when a queued %s turn fails and the second is withdrawn",
    async (kind) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const first = f.reserveInput();
      const second = f.reserveInput();
      if (kind === "rpc") {
        first.custody.rpcAccepted = true;
      } else {
        first.fromPerson = true;
      }
      second.custody.rpcAccepted = true;
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      retireSessionControllerInput(starter);
      await starter.settlement.promise;
      const claim = await claimSessionControllerInput({ ...f.params.base, controllerInput: first });
      const next = createReplyOperation({
        sessionKey: f.params.sessionKey,
        sessionId: identity.sessionId,
        turnKind: "queued_followup",
        resetTriggered: false,
        mailboxClaim: claim,
      });
      next.setPhase("running");
      next.fail("run_failed", new Error("follow-up failed"));
      next.complete();
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;
      retireSessionControllerInput(second);
      await resumeGoalAfterWithdrawal(f.params.sessionKey, second);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );
  it.each(["failed read", "failed placement lookup", "denied placement"] as const)(
    "releases the parked Goal after a %s",
    async (failure) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const queued = f.reserveInput();
      queued.custody.rpcAccepted = true;
      const release = vi.fn();
      f.params.base[replyCallbackCustody] = { retain: () => release };
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      const error = new Error("lookup failed");
      if (failure === "failed read") {
        vi.mocked(readSessionEntryReadOnlyInWorker).mockRejectedValueOnce(error);
      } else {
        vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValueOnce({
          ...entry(),
          agentHarnessId: "codex",
        });
        workerPlacement.current.mockImplementationOnce(() => {
          if (failure === "failed placement lookup") {
            throw error;
          }
          return {
            ...localPlacement(identity.sessionId),
            sessionKey: f.params.sessionKey,
            state: "requested",
            executionMode: "remote-exec",
          };
        });
      }
      retireSessionControllerInput(queued);
      retireSessionControllerInput(starter);
      const wake = resumeGoalAfterWithdrawal(f.params.sessionKey, queued);
      if (failure === "denied placement") {
        await wake;
      } else {
        await expect(wake).rejects.toBe(error);
      }
      expect(release).toHaveBeenCalledOnce();
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );
  it.each(["starter", "withdrawn"] as const)(
    "releases the parked Goal if the %s source fails cleanup",
    async (failure) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const queued = f.reserveInput();
      queued.custody.rpcAccepted = true;
      const release = vi.fn();
      f.params.base.operatorAuthority = createTestOperatorAuthority({
        profileId: "goal-owner",
        scopes: ["operator.write"],
        retain: () => release,
      });
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      const error = new Error("source disposal failed");
      const input = failure === "starter" ? starter : queued;
      input.custody.failure = error;
      const wake = resumeGoalAfterWithdrawal(f.params.sessionKey, queued);
      retireSessionControllerInput(queued);
      retireSessionControllerInput(starter);
      await expect(input.settlement.promise).rejects.toBe(error);
      await wake.catch(() => {});
      expect(release).toHaveBeenCalledOnce();
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );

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
    {
      source: "a turn resumed away from its direct chat",
      event: {
        toolPolicyCeilingOrigin: {
          sessionKey: "agent:main:goal",
          messageProvider: "telegram",
          chatType: "direct",
          conversationId: "2222",
          senderId: "2222",
        },
      },
    },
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
  it.each(["stop", "goal paused"])("rechecks %s after the worker read yields", async (change) => {
    const f = fixture();
    const read = createDeferred<SessionEntry | undefined>();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockReturnValue(read.promise);
    const pending = enqueueTurnSuccessor(f.params);
    const current = entry();
    if (change === "stop") {
      f.controller.abort();
    } else {
      current.goal!.status = "paused";
    }
    read.resolve(current);
    expect(await pending).toBe(false);
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });
  it("continues the Goal that is active when the turn settles", async () => {
    const f = fixture();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue({
      ...entry(),
      goal: { ...entry().goal!, id: "created-by-this-turn" },
    });
    expect(await enqueueTurnSuccessor(f.params)).toBe(true);
    expect(vi.mocked(enqueueFollowupRun).mock.calls[0]![1].goalContinuation).toEqual({
      ...identity,
      goalId: "created-by-this-turn",
    });
  });
  it("continues past upkeep and a pending cost reply but defers to queued input", async () => {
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
    releaseSessionControllerSourceTurn(f.reserveInput());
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
});

describe("Goal parked behind a command turn", () => {
  const yielded = { ...normal, meta: { ...normal.meta, yielded: true } };
  const parked = () => {
    const f = fixture();
    f.params.result = yielded;
    return f;
  };
  const settleCommand = (
    sessionKey: string,
    succeeded = true,
    result = normal,
    runId = "settle-run",
  ) =>
    deliverGoalCommandResult({ sessionKey, runId }, async () =>
      recordGoalCommandSettlement({ runId, sessionKey, result, succeeded }),
    );

  it("settles a helper through the configured path for the parked SQLite store", async () => {
    const physicalStorePath = "/fixture/agents/main/agent/openclaw-agent.sqlite";
    const storePath = "/fixture/agents/main/sessions/sessions.json";
    const f = fixture(physicalStorePath);
    const { sessionKey } = f.params;
    f.params.result = yielded;
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    f.operation.complete();
    await f.operation.ownerSettlement;
    const runId = "helper-result";
    const input = reserveSessionControllerSource(sessionKey, {
      policy: f.params.settings,
      target: captureSessionTarget({
        storeScope: storePath,
        physicalStorePath,
        sessionKey,
        agentId: "main",
        incarnation: identity.sessionId,
      }),
    });
    await deliverGoalCommandResult({ sessionKey, runId, input }, async () =>
      recordGoalCommandSettlement({
        sessionKey,
        runId,
        storePath,
        agentId: "main",
        result: normal,
        succeeded: true,
      }),
    );
    retireSessionControllerInput(input);
    await input.settlement.promise;
    await resumeParkedGoal(sessionKey, runId, { storePath: physicalStorePath, agentId: "main" });
    expect(vi.mocked(enqueueFollowupRun).mock.calls.map(([, run]) => run.messageId)).toEqual([
      ["goal", identity.sessionId, identity.goalId, runId].join(":"),
    ]);
  });

  it.each(["before", "after"] as const)(
    "keeps a direct child result in charge when the Goal parks %s direct admission",
    async (timing) => {
      const f = fixture();
      const { sessionKey, expectedSession } = f.params;
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const input = f.reserveInput();
      input.custody.rpcAccepted = true;
      const runId = "child-command";
      input.protocolRunId = runId;
      const select = () => claimSessionControllerTask(input, () => {}, "direct");
      await deliverGoalCommandResult(
        { sessionKey, runId, input: timing === "after" ? input : undefined },
        async () => {
          const selected = timing === "after" ? select() : undefined;
          expect(
            await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params)),
          ).toBe(false);
          f.operation.complete();
          retireSessionControllerInput(starter);
          await starter.settlement.promise;
          const claim = await (selected ?? select());
          const command = createReplyOperation({
            sessionKey,
            sessionId: expectedSession.sessionId,
            turnKind: "direct",
            resetTriggered: false,
            mailboxClaim: claim,
          });
          command.setPhase("running");
          recordGoalCommandSettlement({ runId, sessionKey, result: normal, succeeded: true });
          command.complete();
          releaseSessionControllerClaim(claim);
          await claim.settlement.promise;
        },
      );
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      await resumeParkedGoal(sessionKey, runId);
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].messageId).toBe(
        ["goal", identity.sessionId, identity.goalId, "child-command"].join(":"),
      );
    },
  );

  it.each(["waiting", "preparing"] as const)(
    "watches a %s message when a child result parks again after the starter retires",
    async (when) => {
      const f = parked();
      const { sessionKey } = f.params;
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      retireSessionControllerInput(starter);
      await starter.settlement.promise;
      await f.operation.ownerSettlement;
      const queued =
        when === "waiting"
          ? f.reserveInput()
          : submitSessionControllerInput(
              f.params.queueKey,
              { ...f.params.base, controllerInput: undefined },
              f.params.settings,
              { storePath: f.params.storePath },
            );
      queued.custody.rpcAccepted = true;
      expect(queued.mailbox).not.toBe(starter.mailbox);
      const claim =
        when === "preparing"
          ? await claimSessionControllerTask(queued, () => {}, "queued_followup")
          : undefined;
      const operation = claim
        ? createReplyOperation({
            sessionKey,
            sessionId: identity.sessionId,
            turnKind: "queued_followup",
            resetTriggered: false,
            mailboxClaim: claim,
          })
        : undefined;
      await settleCommand(sessionKey);
      await resumeParkedGoal(sessionKey, "settle-run");
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      if (claim && operation) {
        operation.fail("run_failed", new Error("Preparation unavailable"));
        operation.complete();
        expect(deferSessionControllerClaimBeforeExecution(claim)).toBe(true);
        releaseSessionControllerClaim(claim);
        await claim.settlement.promise;
        expect(queued.putBack).toBe(true);
        expect(holdSessionControllerSourceWithdrawal(queued).commit("rpc")).toBe(true);
      } else {
        retireSessionControllerInput(queued);
      }
      await resumeGoalAfterWithdrawal(sessionKey, queued);
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].messageId).toBe(
        ["goal", identity.sessionId, identity.goalId, "settle-run"].join(":"),
      );
    },
  );
  it("continues after the child-result turn with the waiting turn's route and authority", async () => {
    const f = parked();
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
      logGateway: createSubsystemLogger("goal-park-test"),
      deliver: delivered,
    });
    sourceReply.recordQueued();
    base.queuedFollowupReplyDisposition = { kind: "deliver", deliver: sourceReply.deliver };
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    await sourceReply.deliver({
      kind: "queued-followup",
      runId: "source",
      originatingChannel: "webchat",
      payloads: [],
      completion: { kind: "completed" },
    });
    f.operation.complete();
    holds--;
    expect(holds).toBe(1);
    expect(released).not.toHaveBeenCalled();
    await settleCommand(f.params.sessionKey);
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1];
    expect(queued?.originatingThreadId).toBe("original-thread");
    expect(queued?.operatorAuthority).toBe(source);
    expect(queued?.goalContinuation).toEqual(identity);
    expect(queued?.messageId).toBe(`goal:${identity.sessionId}:${identity.goalId}:settle-run`);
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
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });

  it("applies no stall check to the child-result turn of an automatic Goal turn", async () => {
    const f = parked();
    f.params.base.goalContinuation = identity;
    f.params.result = {
      ...yielded,
      meta: { ...yielded.meta, toolSummary: { calls: 1, tools: [] } },
    };
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    await settleCommand(f.params.sessionKey);
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });

  it("waits through a failed child-result turn and continues after the next one", async () => {
    const f = parked();
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    await settleCommand(f.params.sessionKey, false);
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    await settleCommand(f.params.sessionKey, true, {
      ...normal,
      meta: { ...normal.meta, timeoutPhase: "provider" as const },
    });
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
    await settleCommand(f.params.sessionKey);
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });

  it("leaves the starter of a Goal to its creation, not to a turn that parks it", async () => {
    const f = parked();
    const alice = createTestOperatorAuthority({ profileId: "alice", scopes: ["operator.write"] });
    f.params.base.operatorAuthority = alice;
    f.params.base.controllerInput = submitSessionControllerInput(
      f.params.queueKey,
      f.params.base,
      f.params.settings,
      { storePath: f.params.storePath },
    );
    expect(await enqueueTurnSuccessor(f.params)).toBe(false);
    expect(readGoalStarter({ sessionKey: f.params.sessionKey, goalId: identity.goalId })).toBe(
      undefined,
    );
  });

  async function claimWaitingInput(refresh: boolean) {
    const f = fixture();
    const starter = f.reserveInput();
    f.params.base.controllerInput = starter;
    const queued = f.reserveInput();
    queued.custody.rpcAccepted = true;
    if (refresh) {
      queued.progressCardRefresh = true;
    }
    expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
      false,
    );
    f.operation.complete();
    retireSessionControllerInput(starter);
    await starter.settlement.promise;
    await f.operation.ownerSettlement;
    const claim = await claimSessionControllerTask(queued, () => {}, "queued_followup");
    return { claim, sessionKey: f.params.sessionKey, base: f.params.base };
  }

  it.each(["stopped", "completed"] as const)(
    "rechecks a Goal after a later refresh when the first was %s",
    async (outcome) => {
      const f = fixture();
      const starter = f.reserveInput();
      f.params.base.controllerInput = starter;
      const first = f.reserveInput();
      const later = f.reserveInput();
      first.progressCardRefresh = true;
      later.progressCardRefresh = true;
      expect(await withSessionControllerSource(starter, () => enqueueTurnSuccessor(f.params))).toBe(
        false,
      );
      f.operation.complete();
      retireSessionControllerInput(starter);
      await starter.settlement.promise;
      await f.operation.ownerSettlement;
      for (const input of [first, later]) {
        const claim = await claimSessionControllerTask(input, () => {}, "queued_followup");
        const refresh = createReplyOperation({
          sessionKey: f.params.sessionKey,
          sessionId: identity.sessionId,
          turnKind: "queued_followup",
          resetTriggered: false,
          mailboxClaim: claim,
        });
        refresh.setPhase("running");
        const stopped = input === first && outcome === "stopped";
        if (stopped) {
          expect(refresh.abortByUser()).toBe(true);
        }
        refresh.complete();
        releaseSessionControllerClaim(claim);
        await input.settlement.promise;
        await claim.settlement.promise;
        await waitForGatewayRootWorkIdle({});
        expect(refresh.result?.kind).toBe(stopped ? "aborted" : "completed");
      }
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(outcome === "stopped" ? 0 : 1);
    },
  );

  it("does not resume a Goal if another source of a refresh claim fails cleanup", async () => {
    const { claim, sessionKey, base } = await claimWaitingInput(true);
    const first = claim.inputs[0];
    if (!first) {
      throw new Error("Missing first refresh");
    }
    const refresh = createReplyOperation({
      sessionKey,
      sessionId: identity.sessionId,
      turnKind: "queued_followup",
      resetTriggered: false,
      mailboxClaim: claim,
    });
    refresh.setPhase("running");
    const cleanup = createDeferred();
    const sibling = reserveSessionControllerSource(sessionKey, {
      target: first.target,
      policy: first.policy,
      adapter: { onSettled: () => cleanup.promise },
    });
    sibling.progressCardRefresh = true;
    attachSessionControllerInputOperation({ ...base, controllerInput: sibling }, refresh);
    refresh.complete();
    releaseSessionControllerClaim(claim);
    await first.settlement.promise;
    await waitForGatewayRootWorkIdle({});
    const error = new Error("Sibling cleanup failed");
    cleanup.reject(error);
    await expect(sibling.settlement.promise).rejects.toBe(error);
    await expect(claim.settlement.promise).rejects.toThrow("Source cleanup failed");
    await waitForGatewayRootWorkIdle({});
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "status without a cleanup error", refresh: true, failure: undefined, wakes: 1 },
    {
      kind: "operator refusal",
      refresh: true,
      failure: new OperatorRefusalError("access-ended"),
      wakes: 1,
    },
    { kind: "session refusal", refresh: true, failure: new SessionAccessRefusedError(), wakes: 1 },
    { kind: "independent cleanup error", refresh: true, failure: new Error("cleanup"), wakes: 0 },
    {
      kind: "ordinary request",
      refresh: false,
      failure: new OperatorRefusalError("access-ended"),
      wakes: 0,
    },
    { kind: "ordinary refusal before execution", refresh: false, failure: undefined, wakes: 0 },
  ])("settles a child result after a pre-execution $kind", async ({ refresh, failure, wakes }) => {
    const { claim, sessionKey } = await claimWaitingInput(refresh);
    const [input] = claim.inputs;
    if (!input) {
      throw new Error("Missing claimed input");
    }
    children.mockResolvedValue([{ runId: "pending-child" }]);
    claim.failedBeforeExecution = true;
    input.custody.failure = failure;
    releaseSessionControllerClaim(claim);
    if (failure) {
      await expect(input.settlement.promise).rejects.toBe(failure);
      await expect(claim.settlement.promise).rejects.toThrow("Source cleanup failed");
    } else {
      await claim.settlement.promise;
    }
    await waitForGatewayRootWorkIdle({});
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
    children.mockResolvedValue([]);
    await settleCommand(sessionKey);
    await resumeParkedGoal(sessionKey, "settle-run");
    expect(enqueueFollowupRun).toHaveBeenCalledTimes(wakes);
  });

  it("resumes the original Goal when a refused refresh was the last blocker", async () => {
    const { claim } = await claimWaitingInput(true);
    const [input] = claim.inputs;
    if (!input) {
      throw new Error("Missing claimed input");
    }
    const failure = new OperatorRefusalError("access-ended");
    claim.failedBeforeExecution = true;
    input.custody.failure = failure;
    releaseSessionControllerClaim(claim);
    await expect(input.settlement.promise).rejects.toBe(failure);
    await expect(claim.settlement.promise).rejects.toThrow("Source cleanup failed");
    await waitForGatewayRootWorkIdle({});
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
    expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].messageId).toBe(
      ["goal", identity.sessionId, identity.goalId, "run-1"].join(":"),
    );
  });

  it("keeps Gateway drain waiting during the queued refresh Goal recheck", async () => {
    const { claim, sessionKey } = await claimWaitingInput(true);
    const refresh = createReplyOperation({
      sessionKey,
      sessionId: identity.sessionId,
      turnKind: "queued_followup",
      resetTriggered: false,
      mailboxClaim: claim,
    });
    refresh.setPhase("running");
    const reading = createDeferred();
    const release = createDeferred();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockImplementationOnce(async () => {
      reading.resolve();
      await release.promise;
      return entry();
    });
    refresh.complete();
    releaseSessionControllerClaim(claim);
    await claim.settlement.promise;
    await reading.promise;
    const waiting = vi.fn();
    const drained = waitForGatewayRootWorkIdle({ onWaiting: waiting });
    try {
      expect(waiting).toHaveBeenCalledOnce();
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await drained;
    }
    expect(enqueueFollowupRun).toHaveBeenCalledOnce();
  });

  it("preserves a waiting goal across a standalone progress refresh", async () => {
    const f = parked();
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    const refresh = fixture();
    refresh.params.base.run.inputProvenance = {
      kind: "internal_system",
      sourceTool: "progress_card_refresh",
    };
    await enqueueTurnSuccessor(refresh.params);
    refresh.operation.complete();
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
    await settleCommand(f.params.sessionKey);
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].messageId).toBe(
      `goal:${identity.sessionId}:${identity.goalId}:settle-run`,
    );
  });

  it("continues only after the command run that delivered the child result", async () => {
    const f = parked();
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    await settleCommand(f.params.sessionKey);
    await settleCommand(f.params.sessionKey, false, normal, "unrelated-run");
    await resumeParkedGoal(f.params.sessionKey, "other-run");
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].messageId).toBe(
      `goal:${identity.sessionId}:${identity.goalId}:settle-run`,
    );
  });

  it.each([false, true])(
    "uses the last result settlement of a committed batch (failed=%s)",
    async (failed) => {
      const f = parked();
      await enqueueTurnSuccessor(f.params);
      f.operation.complete();
      await settleCommand(f.params.sessionKey, true, failed ? normal : yielded, "first-result");
      await settleCommand(f.params.sessionKey, !failed, normal, "last-result");
      const batch = ["first-result", "last-result", "first-result"].map(
        (runId, index): SubagentRunRecord => ({
          runId: `child-${index}`,
          childSessionKey: `agent:main:subagent:${index}`,
          requesterSessionKey: f.params.sessionKey,
          requesterDisplayKey: "main",
          task: "find the next item",
          cleanup: "keep",
          createdAt: 0,
          execution: { status: "terminal", endedAt: 1 },
          delivery: { status: "delivered", requesterDelivery: { state: "consumed", runId, at: 1 } },
        }),
      );
      const commit = createDeferred();
      const complete = createRequesterSettleBatchCompletion({
        requesterSessionKey: f.params.sessionKey,
        pause: false,
        completeBatch: async (_batch, _generation, _delivery, onCommitted) => {
          await commit.promise;
          await onCommitted?.();
        },
      });
      const state = { status: "pending" as const, attemptCount: 0 };
      const delivery = { delivered: true, path: "direct" as const };
      const completion = complete(batch, state, delivery);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      commit.resolve();
      await completion;
      if (failed) {
        expect(enqueueFollowupRun).not.toHaveBeenCalled();
      } else {
        expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].messageId).toBe(
          `goal:${identity.sessionId}:${identity.goalId}:last-result`,
        );
      }
      await complete(batch, state, delivery);
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(failed ? 0 : 1);
    },
  );

  it("saves no settlement from a command run that delivered no child result", async () => {
    const f = parked();
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    recordGoalCommandSettlement({
      runId: "unrelated-run",
      sessionKey: f.params.sessionKey,
      result: normal,
      succeeded: true,
    });
    await resumeParkedGoal(f.params.sessionKey, "unrelated-run");
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it("does not continue a different Goal than the one that was parked", async () => {
    const f = parked();
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue({
      ...entry(),
      goal: { ...entry().goal!, id: "replacement-goal" },
    });
    await settleCommand(f.params.sessionKey);
    await resumeParkedGoal(f.params.sessionKey, "settle-run");
    expect(enqueueFollowupRun).not.toHaveBeenCalled();
  });

  it("releases the parked turn's holds when its source is stopped", async () => {
    const f = parked();
    let holds = 0;
    f.params.base.operatorAuthority = createTestOperatorAuthority({
      profileId: "goal-owner",
      scopes: ["operator.write"],
      retain() {
        holds++;
        return () => {
          holds--;
        };
      },
    });
    await enqueueTurnSuccessor(f.params);
    f.operation.complete();
    expect(holds).toBe(1);
    f.controller.abort();
    expect(holds).toBe(0);
  });

  it.each(["queued turn settled", "Stop", "unsettled sibling", "goal paused", "not settled"])(
    "does not continue the parked Goal after %s",
    async (change) => {
      const f = parked();
      await enqueueTurnSuccessor(f.params);
      f.operation.complete();
      if (change === "queued turn settled") {
        const next = fixture();
        next.params.goalActive = false;
        await enqueueTurnSuccessor(next.params);
      } else if (change === "Stop") {
        f.controller.abort();
      } else if (change === "unsettled sibling") {
        children.mockResolvedValue([{ runId: "sibling" }]);
      } else if (change === "goal paused") {
        vi.mocked(readSessionEntryReadOnlyInWorker).mockResolvedValue({
          ...entry(),
          goal: { ...entry().goal!, status: "paused" },
        });
      }
      if (change !== "not settled") {
        await settleCommand(f.params.sessionKey);
      }
      await resumeParkedGoal(f.params.sessionKey, "settle-run");
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
    },
  );
});

import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import { accountSessionGoalUsage } from "../../config/sessions/goals-transitions.js";
import { matchesSessionGeneration } from "../../config/sessions/session-delivery-generation.types.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { shouldWake } from "../../sessions/owed.js";
import {
  hasSessionControllerQueuedTurn,
  withSessionControllerSource,
} from "../../sessions/session-controller.context.js";
import {
  runAfterReplyOperationClear,
  type ReplyOperation,
} from "../../sessions/session-controller.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
  bindSessionControllerSource,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { transferCommandOwnerAuthorityToSuccessor } from "../command-owner-authority.js";
<<<<<<< 873b5918bef7b2d479c8b73acc7dd6ab5d202e62
import { formatSystemTurnPrompt } from "../../sessions/system-turn-prompt.js";
import { createGoalContinuationReturnScope } from "./goal-continuation-return.js";
=======
import {
  createGoalContinuationReturnScope,
  deferGoalContinuation,
  isNativeGoalBarrier,
} from "./goal-continuation-return.js";
>>>>>>> 6a27c358fd6ccffdaa274b0760eb99085835b588
import type { GoalContinuation } from "./goal-continuation.types.js";
import { refreshActiveGoalContext } from "./inbound-meta.js";
import { scheduleFollowupDrain } from "./queue/drain.js";
import {
  decideGoalTurnEndContinuation,
  type DecideGoalTurnEndParams,
  type GoalTurnEndDecision,
} from "./goal-verification-coordinator.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { isFollowupRunAborted, type FollowupRun, type QueueSettings } from "./queue/types.js";
import { buildTranscriptFollowupRun } from "./transcript-followup-run.js";

const goalVerificationLog = createSubsystemLogger("auto-reply/goal-verification");

/**
 * FAIL-OPEN boundary for the opt-in verification gate: verification decides
 * whether a goal may complete, never whether the session's turn survives. Any
 * bookkeeping failure (a store write after a verifier timeout, a registry error)
 * is logged and the turn continues exactly as it would have without the gate —
 * no completion authorized, no stuck session, no rejected finalization.
 */
async function goalTurnEndDecisionBeforeQueue(
  params: DecideGoalTurnEndParams,
): Promise<GoalTurnEndDecision> {
  try {
    return await decideGoalTurnEndContinuation(params);
  } catch (error) {
    goalVerificationLog.warn("goal verification bookkeeping failed; continuing today's flow", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { queue: true };
  }
}

export type { GoalContinuation } from "./goal-continuation.types.js";

/** Selects supported Codex placement facts; execution still acquires a fresh turn claim. */
async function resolveCodexGoalPlacement(params: {
  agentId?: string;
  sessionKey: string;
  sessionId: string;
  requiresWorker?: boolean;
}): Promise<"local" | "worker" | undefined> {
  const harness = getRegisteredAgentHarness("codex")?.harness;
  if (!harness) {
    return undefined;
  }
  const service = getInProcessGatewayRequestContext()?.workerSessionPlacementService;
  const prepared = await service?.prepareSessionPlacement?.(params.sessionId);
  if (!prepared) {
    return params.requiresWorker ? undefined : "local";
  }
  try {
    const pending = prepared.prepareRead();
    if (pending) {
      await pending;
    }
    const placement = prepared.current();
    if (!placement) {
      return params.requiresWorker ? undefined : "local";
    }
    if (
      placement.agentId !== params.agentId ||
      placement.sessionKey !== params.sessionKey ||
      placement.sessionId !== params.sessionId
    ) {
      return undefined;
    }
    if (placement.state === "local") {
      return params.requiresWorker ? undefined : "local";
    }
    return placement.executionMode === "remote-exec" &&
      harness.cloudPlacement?.mode === "remote-exec"
      ? "worker"
      : undefined;
  } finally {
    prepared.release();
  }
}

function isGoalActive(continuation: GoalContinuation, entry: SessionEntry | undefined): boolean {
  const goal = entry && accountSessionGoalUsage(entry, Date.now());
  return Boolean(
    entry &&
    goal?.id === continuation.goalId &&
    goal.status === "active" &&
    !entry.abortedLastRun &&
    (!continuation.nativeReturn ||
      matchesSessionGeneration({ ...continuation, exact: "transcript" }, entry)),
  );
}

export function isGoalContinuationCurrent(
  continuation: GoalContinuation,
  entry: SessionEntry | undefined,
): boolean {
  return Boolean(
    entry &&
    isGoalActive(continuation, entry) &&
    (entry.agentHarnessId === undefined ||
      entry.agentHarnessId === "openclaw" ||
      (entry.agentHarnessId === "codex" &&
        (continuation.workerGoal === true || continuation.localCodexGoal === true))),
  );
}

/** Revalidates Codex placement at admission; built-in runs have no placement marker. */
export async function isGoalContinuationPlacementCurrent(params: {
  continuation: GoalContinuation;
  agentId?: string;
  sessionKey: string;
  hasOperatorAuthority: boolean;
  requiresWorker: boolean;
}): Promise<boolean> {
  const { continuation } = params;
  if (!continuation.workerGoal && !continuation.localCodexGoal) {
    return true;
  }
  // Local continuations reuse the admitted source, just like built-in turns.
  // Only remote execution needs a Gateway operator capability for placement.
  if (continuation.workerGoal && !params.hasOperatorAuthority) {
    return false;
  }
  if (continuation.localCodexGoal && params.requiresWorker) {
    return false;
  }
  const placement = await resolveCodexGoalPlacement({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: continuation.sessionId,
    requiresWorker: continuation.workerGoal === true,
  });
  return continuation.workerGoal ? placement === "worker" : placement === "local";
}

function isGoalContinuationOutcome(result: EmbeddedAgentRunResult): boolean {
  const meta = result.meta;
  return (
    (meta.stopReason === "end_turn" ||
      meta.stopReason === "stop" ||
      (meta.stopReason === undefined &&
        meta.completion?.stopReason === "completed" &&
        meta.completion.finishReason === "stop")) &&
    !meta.completion?.refusal &&
    !meta.aborted &&
    !meta.error &&
    !meta.timeoutPhase &&
    !meta.yielded &&
    !meta.continuationPending &&
    !meta.pendingToolCalls?.length &&
    !hasCompletionMessageSessionSpawn(result.acceptedSessionSpawns) &&
    !result.didSendDeterministicApprovalPrompt &&
    !result.payloads?.some((payload) => payload.isError)
  );
}

/** Queue custody, not a second scheduler, owns every automatic Goal turn. */
type GoalContinuationParams = {
  base: FollowupRun;
  result: EmbeddedAgentRunResult;
  initialGoalId?: string;
  expectedSession: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  sessionKey: string;
  storePath: string;
  reader?: SessionEntryCohortReader;
  queueKey: string;
  settings: QueueSettings;
  sourceRunId: string;
  operation: ReplyOperation;
  isCurrent?: () => boolean;
  controllerInput?: SessionControllerInput;
  runFollowup: (run: FollowupRun) => Promise<void>;
  /**
   * Delivers the one-time "needs attention" notice when automation stops.
   * Callers route it through their own visible delivery path; absence only
   * affects a stopped loop's notice, never the goal state itself.
   */
  onNotice?: (text: string) => void | Promise<void>;
};

function hasIndependentGoalSource(base: FollowupRun): boolean {
  // A completion can retain its originating scheduled requester without the job metadata.
  // A scheduled occurrence can work on the Goal, but the scheduler owns the next occurrence.
  return (
    !base.run.scheduledAutomation &&
    !base.run.internalEventExecution?.scheduledOrigin &&
    base.operatorAuthority?.originStartGrant !== "operator.cron"
  );
}

export async function enqueueGoalContinuation(params: GoalContinuationParams): Promise<boolean> {
  const native = new Set<SessionControllerInput>();
  const deferNative = (input: SessionControllerInput) => {
    if (!isNativeGoalBarrier(input)) {
      return false;
    }
    native.add(input);
    return true;
  };
  const eligible = () =>
    params.isCurrent?.() !== false &&
    !params.controllerInput?.abortSignal.aborted &&
    !params.operation.abortSignal.aborted &&
    params.operation.result?.kind !== "failed" &&
    params.operation.result?.kind !== "aborted" &&
    !isFollowupRunAborted(params.base) &&
    !hasSessionControllerQueuedTurn(
      params.storePath,
      [params.sessionKey, params.expectedSession.sessionId],
      params.base.run.agentId,
      deferNative,
    );
  if (
    !hasIndependentGoalSource(params.base) ||
    !isGoalContinuationOutcome(params.result) ||
    !eligible()
  ) {
    return false;
  }
  const { listUnsettledRequesterChildren } =
    await import("../../agents/subagents/registry/subagent-registry.js");
  const children = await listUnsettledRequesterChildren({
    requesterSessionKey: params.sessionKey,
    requesterAgentId: params.base.run.agentId,
  });
  if (children.length > 0 || !eligible()) {
    return false;
  }
  // An owed result (for example an exec completion) wakes its own turn, which continues the Goal.
  const chat = chatRef({
    agentId: params.base.run.agentId,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  if ((await shouldWake(chat)) || !eligible()) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    undefined,
    params.reader,
  );
  if (!eligible() || !entry?.goal) {
    return false;
  }
  const codexPlacement =
    entry.agentHarnessId === "codex"
      ? await resolveCodexGoalPlacement({
          agentId: params.base.run.agentId,
          sessionKey: params.sessionKey,
          sessionId: params.expectedSession.sessionId,
          requiresWorker: Boolean(params.base.run.config?.cloudWorkers?.requiredProfile),
        })
      : undefined;
  if (
    entry.agentHarnessId === "codex" &&
    (!codexPlacement || (codexPlacement === "worker" && !params.base.operatorAuthority))
  ) {
    return false;
  }
  if (!eligible()) {
    return false;
  }
  const continuation: GoalContinuation = {
    ...params.expectedSession,
    goalId: params.initialGoalId ?? entry.goal.id,
    ...(codexPlacement === "worker" ? { workerGoal: true as const } : {}),
    ...(codexPlacement === "local" ? { localCodexGoal: true as const } : {}),
  };
  if (!isGoalContinuationCurrent(continuation, entry)) {
    return false;
  }
  if (native.size) {
    if (params.initialGoalId) {
      deferGoalContinuation(
        native,
        goalReturnParams(params),
        continuation,
        isGoalContinuationOutcome,
      );
    }
    return false;
  }
  const source = params.base.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
    return false;
  }
  // Adversarial completion verification (opt-in; no I/O when the gate is off).
  // A non-passing verdict replaces the nudge with the missing points, and an
  // exhausted budget stops automation with a one-time visible notice.
  const decision = await goalTurnEndDecisionBeforeQueue({
    cfg: params.base.run.config ?? {},
    agentId: params.base.run.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    goal: entry.goal,
    result: params.result,
    executor: { provider: params.base.run.provider, model: params.base.run.model },
    // A continuation keeps its verdict; a user turn invalidates a stored one.
    goalContinuation: params.base.goalContinuation !== undefined,
    signal: params.operation.abortSignal,
  });
  if (!decision.queue) {
    if (decision.notice) {
      // Best-effort: the attention marker is already durable and the goal status
      // surfaces it, so only the first caller reaches here. A delivery failure is
      // recorded rather than swallowed — the stop must stay diagnosable — and it
      // must never turn a stopped loop into a failed turn.
      try {
        await params.onNotice?.(decision.notice);
      } catch (error) {
        goalVerificationLog.warn("goal stopped-loop notice could not be delivered", {
          sessionKey: params.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return false;
  }
  const base = params.base;
  const cancellation = new AbortController();
  const transcript = buildTranscriptFollowupRun(base, {
    prompt:
      "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete.",
    sourceTool: "session_goal_continue",
    expiredSkillAuthoringMessage:
      "Skill authoring requires a fresh user request after the previous turn settled.",
  });
  // A session-event turn (for example a background exec completion) owns an
  // occurrence-scoped signal, settlement hooks, and one-shot source delivery that
  // all end when the event settles. The Goal turn outlives that occurrence, so it
  // keeps only its own cancellation and the session's ordinary routed delivery.
  // It still is not an authenticated channel turn, so the event origin and its
  // explicit delivery suppression stay on the run as data, and inherited owner
  // authority moves to the requester's own live check.
  const sourceEvent = base.run.internalEventExecution;
  const sourceSignal = sourceEvent ? undefined : base.abortSignal;
  let run = transcript.run;
  if (sourceEvent) {
    run = {
      ...transcript.run,
      internalEventExecution: undefined,
      sessionEventOrigin: sourceEvent.deliver === false ? { deliver: false } : {},
    };
    if (transferCommandOwnerAuthorityToSuccessor(run) === "removed") {
      run.senderIsOwner = false;
    }
  }
  const nudge: FollowupRun = {
    ...transcript,
    run,
    ...(sourceEvent ? { queuedFollowupReplyDisposition: undefined } : {}),
    goalContinuation: continuation,
    prompt:
      decision.promptOverride ??
      formatSystemTurnPrompt(
        "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete.",
      ),
    summaryLine: "goal-continuation",
    messageId: ["goal", continuation.sessionId, continuation.goalId, params.sourceRunId].join(":"),
    abortSignal: sourceSignal
      ? AbortSignal.any([sourceSignal, cancellation.signal])
      : cancellation.signal,
    controllerInput: params.controllerInput,
    strandedReplyRetry: undefined,
    stalledTurnRecovery: undefined,
  };
  if (params.controllerInput) {
    bindSessionControllerSource(params.controllerInput, nudge);
  }
  const enqueued = enqueueFollowupRun(
    params.queueKey,
    nudge,
    params.settings,
    "message-id",
    params.runFollowup,
    false,
    { storePath: params.storePath },
  );
  if (enqueued) {
    // Model completion precedes source delivery. A later terminal handling failure
    // invalidates this queued candidate before the existing owner starts its drain.
    runAfterReplyOperationClear(params.operation, () => {
      if (params.operation.result?.kind !== "completed") {
        cancellation.abort();
      }
    });
  }
  return enqueued;
}

/** Child results can carry Goal context. Automatic successors still require eligible placement. */
export function createGoalContinuationReturn(
  params: Omit<GoalContinuationParams, "result" | "sourceRunId"> | undefined,
): <T>(run: () => T) => T {
  if (!params || !hasIndependentGoalSource(params.base)) {
    return (run) => run();
  }
  return createGoalContinuationReturnScope(goalReturnParams(params));
}

function goalReturnParams(
  params: Omit<GoalContinuationParams, "result" | "sourceRunId">,
): Parameters<typeof createGoalContinuationReturnScope>[0] {
  return {
    base: params.base,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    expectedSession: {
      sessionId: params.expectedSession.sessionId,
      lifecycleRevision: params.expectedSession.lifecycleRevision,
    },
    initialGoalId: params.initialGoalId,
    operation: params.operation,
    context: (continuation, entry, existing) =>
      isGoalActive(continuation, entry) ? refreshActiveGoalContext(existing, entry) : undefined,
    async resume({ continuation, base, runId, result, isCurrent }) {
      // The controller sees this pending input before admission reads yield to Stop.
      const input = reserveSessionControllerSource(params.queueKey, {
        policy: params.settings,
        target: captureSessionTarget({
          storeScope: params.storePath,
          sessionKey: params.sessionKey,
          agentId: base.run.agentId,
          incarnation: continuation.sessionId,
        }),
        adapter: {
          scope: params.storePath,
          authority: base.operatorAuthority,
          signal: base.abortSignal,
        },
      });
      let enqueued = false;
      try {
        enqueued = await withSessionControllerSource(input, () =>
          enqueueGoalContinuation({
            ...params,
            base,
            result,
            sourceRunId: runId,
            expectedSession: continuation,
            initialGoalId: continuation.goalId,
            reader: undefined,
            controllerInput: input,
            isCurrent,
          }),
        );
        if (enqueued) {
          scheduleFollowupDrain(params.queueKey, params.runFollowup);
        }
      } finally {
        if (!enqueued) {
          retireSessionControllerInput(input);
        }
      }
    },
  };
}

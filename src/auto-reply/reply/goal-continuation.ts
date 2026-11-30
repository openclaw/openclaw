import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import { accountSessionGoalUsage } from "../../config/sessions/goals-transitions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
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
import { createGoalContinuationReturnScope } from "./goal-continuation-return.js";
import type { GoalContinuation } from "./goal-continuation.types.js";
import { refreshActiveGoalContext } from "./inbound-meta.js";
import { scheduleFollowupDrain } from "./queue/drain.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { isFollowupRunAborted, type FollowupRun, type QueueSettings } from "./queue/types.js";
import { buildTranscriptFollowupRun } from "./transcript-followup-run.js";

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

export function isGoalContinuationCurrent(
  continuation: GoalContinuation,
  entry: SessionEntry | undefined,
): boolean {
  const goal = entry && accountSessionGoalUsage(entry, Date.now());
  return Boolean(
    entry &&
    goal?.id === continuation.goalId &&
    goal.status === "active" &&
    !entry.abortedLastRun &&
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
    (meta.stopReason === "end_turn" || meta.stopReason === "stop") &&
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

/**
 * Only the run that started this Goal, or an earlier continuation of it, passes on who started it,
 * so that person can stop the next turn. Accepted edge: a Goal turn that follows any other turn
 * (another member's message, the starter's own later message, or the first turn after a Gateway
 * restart) has no starter; session members cannot stop it, while an administrator or the session
 * creator still can.
 */
function goalContinuationStarter(base: FollowupRun, goalId: string) {
  const source = base.controllerInput?.sourceAdapter;
  return source?.startsGoal || base.goalContinuation?.goalId === goalId
    ? source?.initiatingPersonalOperator
    : undefined;
}

export async function enqueueGoalContinuation(params: GoalContinuationParams): Promise<boolean> {
  const eligible = () =>
    params.isCurrent?.() !== false &&
    !params.controllerInput?.abortSignal.aborted &&
    !params.operation.abortSignal.aborted &&
    params.operation.result?.kind !== "failed" &&
    params.operation.result?.kind !== "aborted" &&
    !isFollowupRunAborted(params.base) &&
    // A queued reply turn continues the Goal at its own end; post-turn upkeep does not.
    !hasSessionControllerQueuedTurn(
      params.storePath,
      [params.sessionKey, params.expectedSession.sessionId],
      params.base.run.agentId,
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
  const source = params.base.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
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
    summaryLine: "goal-continuation",
    messageId: ["goal", continuation.sessionId, continuation.goalId, params.sourceRunId].join(":"),
    abortSignal: sourceSignal
      ? AbortSignal.any([sourceSignal, cancellation.signal])
      : cancellation.signal,
    controllerInput: params.controllerInput,
    strandedReplyRetry: undefined,
    stalledTurnRecovery: undefined,
  };
  const starter = params.controllerInput
    ? undefined
    : goalContinuationStarter(base, continuation.goalId);
  let reserved: SessionControllerInput | undefined;
  let enqueued = false;
  try {
    if (starter) {
      reserved = reserveSessionControllerSource(params.queueKey, {
        policy: params.settings,
        target: captureSessionTarget({
          storeScope: params.storePath,
          sessionKey: params.sessionKey,
          agentId: base.run.agentId,
          incarnation: continuation.sessionId,
        }),
        adapter: { scope: params.storePath, initiatingPersonalOperator: starter },
      });
      nudge.controllerInput = reserved;
    }
    if (nudge.controllerInput) {
      bindSessionControllerSource(nudge.controllerInput, nudge);
    }
    enqueued = enqueueFollowupRun(
      params.queueKey,
      nudge,
      params.settings,
      "message-id",
      params.runFollowup,
      false,
      { storePath: params.storePath },
    );
  } finally {
    if (reserved && !enqueued) {
      retireSessionControllerInput(reserved);
    }
  }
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

/** The queue owner retains only the return from an admitted built-in chat Goal. */
export function createGoalContinuationReturn(
  params: Omit<GoalContinuationParams, "result" | "sourceRunId"> | undefined,
): <T>(run: () => T) => T {
  if (!params || !hasIndependentGoalSource(params.base)) {
    return (run) => run();
  }
  return createGoalContinuationReturnScope({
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
      isGoalContinuationCurrent(continuation, entry)
        ? refreshActiveGoalContext(existing, entry)
        : undefined,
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
          initiatingPersonalOperator: goalContinuationStarter(base, continuation.goalId),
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
  });
}

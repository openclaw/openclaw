import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import { resolveGoalWaitSettings } from "../../config/sessions/goal-wait-config.js";
import { accountSessionGoalUsage } from "../../config/sessions/goals-transitions.js";
import { clearSessionGoalWait } from "../../config/sessions/goals.js";
import { matchesSessionGeneration } from "../../config/sessions/session-delivery-generation.types.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import type { SessionGoalWait } from "../../config/sessions/types.js";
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
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import {
  createGoalContinuationReturnScope,
  deferGoalContinuation,
  isNativeGoalBarrier,
} from "./goal-continuation-return.js";
import type { GoalContinuation, PlanFollowup } from "./goal-continuation.types.js";
import {
  decideGoalTurnEndContinuation,
  type DecideGoalTurnEndParams,
  type GoalTurnEndDecision,
} from "./goal-verification-coordinator.js";
import {
  buildGoalWaitWakePrompt,
  cancelGoalWaitTimer,
  isGoalWaitPending,
  isWaitBudgetExhausted,
  resolveDueGoalWait,
} from "./goal-wait.js";
import { refreshActiveGoalContext } from "./inbound-meta.js";
import { scheduleFollowupDrain } from "./queue/drain.js";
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

function isGoalContinuationCurrent(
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

/**
 * True when this admitted turn is a genuine later user turn that supersedes a
 * pending wait.
 *
 * Arming the wait is part of the turn that called `goal_wait`: its `setAtMs` is
 * the arming turn's clock, at or after that turn's `enqueuedAt`, so the gate at
 * the end of that very turn must not clear the wait it just armed. A wait is
 * cleared only by a turn admitted afterwards. Internal session-event turns (the
 * wake itself) and automatic goal continuations are never user turns.
 */
export function doesTurnSupersedeGoalWait(base: FollowupRun, wait: SessionGoalWait): boolean {
  if (base.goalContinuation !== undefined) {
    return false;
  }
  if (base.run.internalEventExecution !== undefined || base.run.sessionEventOrigin !== undefined) {
    return false;
  }
  return wait.setAtMs < base.enqueuedAt;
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

/** Queue checks shared by every automatic successor of a completed turn. */
function createSuccessorEligibility(
  params: Omit<GoalContinuationParams, "result">,
  deferNative: (input: SessionControllerInput) => boolean,
): () => boolean {
  return () =>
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
}

/** A child still owes its result, or an owed result wakes its own turn. */
async function hasOwedRequesterWork(
  params: Omit<GoalContinuationParams, "result">,
  eligible: () => boolean,
): Promise<boolean> {
  const { listUnsettledRequesterChildren } =
    await import("../../agents/subagents/registry/subagent-registry.js");
  const children = await listUnsettledRequesterChildren({
    requesterSessionKey: params.sessionKey,
    requesterAgentId: params.base.run.agentId,
  });
  if (children.length > 0 || !eligible()) {
    return true;
  }
  const chat = chatRef({
    agentId: params.base.run.agentId,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  return (await shouldWake(chat)) || !eligible();
}

/** Builds and queues one automatic transcript turn after the completed source turn. */
function enqueueTranscriptSuccessor(
  params: Omit<GoalContinuationParams, "result">,
  successor: Pick<
    FollowupRun,
    "goalContinuation" | "planFollowup" | "summaryLine" | "messageId"
  > & {
    prompt: string;
    sourceTool: string;
    /** Replaces the formatted successor prompt verbatim (goal verification verdicts). */
    promptOverride?: string;
  },
): boolean {
  const source = params.base.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
    return false;
  }
  const base = params.base;
  const cancellation = new AbortController();
  const transcript = buildTranscriptFollowupRun(base, {
    prompt: successor.prompt,
    sourceTool: successor.sourceTool,
    expiredSkillAuthoringMessage:
      "Skill authoring requires a fresh user request after the previous turn settled.",
  });
  // A session-event turn (for example a background exec completion) owns an
  // occurrence-scoped signal, settlement hooks, and one-shot source delivery that
  // all end when the event settles. The successor outlives that occurrence, so it
  // keeps only its own cancellation and the session's ordinary routed delivery.
  // It still is not an authenticated channel turn, so the event origin and its
  // explicit delivery suppression stay on the run as data, and inherited owner
  // authority moves to the requester's own live check.
  const sourceEvent = base.run.internalEventExecution;
  const sourceSignal = sourceEvent ? undefined : base.abortSignal;
  // A plan check follows an answer that was already delivered, so it owes no answer of its own.
  let run: FollowupRun["run"] = successor.planFollowup
    ? { ...transcript.run, terminalReplyExpectation: "optional" }
    : transcript.run;
  if (sourceEvent) {
    run = {
      ...run,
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
    // Exactly one admission marker: the predecessor's own marker must not gate this turn.
    goalContinuation: successor.goalContinuation,
    planFollowup: successor.planFollowup,
    // A verification verdict replaces the whole nudge prompt (fork goal-verification gate).
    ...(successor.promptOverride !== undefined ? { prompt: successor.promptOverride } : {}),
    summaryLine: successor.summaryLine,
    messageId: successor.messageId,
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

async function enqueueGoalContinuation(params: GoalContinuationParams): Promise<boolean> {
  const native = new Set<SessionControllerInput>();
  const deferNative = (input: SessionControllerInput) => {
    if (!isNativeGoalBarrier(input)) {
      return false;
    }
    native.add(input);
    return true;
  };
  const eligible = createSuccessorEligibility(params, deferNative);
  if (
    !hasIndependentGoalSource(params.base) ||
    !isGoalContinuationOutcome(params.result) ||
    (params.base.goalContinuation && !params.result.meta.toolSummary?.calls) ||
    !eligible()
  ) {
    return false;
  }
  // An owed result (for example an exec completion) wakes its own turn, which continues the Goal.
  if (await hasOwedRequesterWork(params, eligible)) {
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
  // Explicit durable wait (opt-in). While the deadline is in the future the gate
  // enqueues nothing for this goal: waiting is a decision, not a stall, so it is
  // never recorded as a failure. When the deadline has passed exactly one wake is
  // enqueued and the wait is cleared in the same write - the conditional clear is
  // what makes a restart or a second pass harmless.
  let goalWaitWake: SessionGoalWait | undefined;
  if (resolveGoalWaitSettings(params.base.run.config ?? {}).enabled && entry.goal.wait) {
    const waitNow = Date.now();
    if (doesTurnSupersedeGoalWait(params.base, entry.goal.wait)) {
      // A genuine later user turn cancels the wait and its armed wake: the person
      // just changed the situation the wait assumed. The turn that armed the wait
      // and the internal wake turn are not that, so they leave it in place.
      await clearSessionGoalWait({
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        goalId: entry.goal.id,
        expectedSetAtMs: entry.goal.wait.setAtMs,
      });
      cancelGoalWaitTimer(params.sessionKey);
      delete entry.goal.wait;
    } else if (isGoalWaitPending(entry.goal, waitNow)) {
      return false;
    }
    const due = resolveDueGoalWait(entry.goal, waitNow);
    if (due) {
      const { cleared } = await clearSessionGoalWait({
        sessionKey: params.sessionKey,
        storePath: params.storePath,
        goalId: entry.goal.id,
        expectedSetAtMs: due.setAtMs,
        expectedUntilMs: due.untilMs,
      });
      if (!cleared) {
        // Another pass already claimed this wait: never wake the same wait twice.
        return false;
      }
      goalWaitWake = due;
    }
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
  if (params.base.queuedFollowupReplyDisposition?.kind === "drop") {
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
  return enqueueTranscriptSuccessor(params, {
    prompt: goalWaitWake
      ? buildGoalWaitWakePrompt({
          goal: entry.goal,
          wait: goalWaitWake,
          budgetExhausted: isWaitBudgetExhausted(entry.goal),
        })
      : "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete. If no work remains or nothing can advance, call update_goal instead of ending the turn without action.",
    sourceTool: goalWaitWake ? "session_goal_wait_wake" : "session_goal_continue",
    goalContinuation: continuation,
    planFollowup: undefined,
    summaryLine: "goal-continuation",
    messageId: ["goal", continuation.sessionId, continuation.goalId, params.sourceRunId].join(":"),
    ...(decision.promptOverride !== undefined ? { promptOverride: decision.promptOverride } : {}),
  });
}

const PLAN_FOLLOWUP_SOURCE_TOOL = "plan_completion_check";

/** The same session lifecycle (an acknowledged compaction successor counts), not stopped. */
function isPlanFollowupCurrent(followup: PlanFollowup, entry: SessionEntry | undefined): boolean {
  return Boolean(
    entry &&
    !entry.abortedLastRun &&
    matchesSessionGeneration({ ...followup, exact: "lifecycle" }, entry),
  );
}

/** Admission check for a queued automatic successor (Goal or plan); other turns pass. */
export function isAutomaticSuccessorCurrent(
  queued: Pick<FollowupRun, "goalContinuation" | "planFollowup">,
  entry: SessionEntry | undefined,
): boolean {
  if (queued.goalContinuation) {
    return isGoalContinuationCurrent(queued.goalContinuation, entry);
  }
  return !queued.planFollowup || isPlanFollowupCurrent(queued.planFollowup, entry);
}

/**
 * The turn's answer is already delivered. When its run left a saved plan unfinished, queue one
 * follow-up turn that checks the remaining steps. The follow-up never queues another.
 */
async function enqueuePlanFollowup(
  params: Omit<GoalContinuationParams, "initialGoalId">,
): Promise<boolean> {
  const eligible = createSuccessorEligibility(params, () => false);
  if (
    !params.result.unfinishedPlanSaved ||
    params.base.planFollowup ||
    params.result.meta.terminalReplyExpectation === "optional" ||
    // An authored NO_REPLY ends the turn deliberately; it is not an answer to check after.
    params.result.meta.terminalReply?.disposition === "silent" ||
    !hasIndependentGoalSource(params.base) ||
    !isGoalContinuationOutcome(params.result) ||
    !eligible() ||
    (await hasOwedRequesterWork(params, eligible))
  ) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    undefined,
    params.reader,
  );
  const followup: PlanFollowup = {
    sessionId: params.expectedSession.sessionId,
    lifecycleRevision: params.expectedSession.lifecycleRevision,
  };
  if (!eligible() || entry?.goal?.status === "active" || !isPlanFollowupCurrent(followup, entry)) {
    return false;
  }
  return enqueueTranscriptSuccessor(params, {
    prompt: `Your previous reply was delivered. The latest plan you saved still has unfinished steps. Check whether those steps remain required and authorized under the latest user instructions. Continue feasible work from the current transcript; do not repeat completed actions, and reconcile uncertain effects before retrying. If work is complete, reconcile the plan. If user input, approval, an external dependency, or an explicit pause prevents further work and your previous reply already said so, or nothing can advance, reply with only ${SILENT_REPLY_TOKEN}. Do not invent completion or new authority.`,
    sourceTool: PLAN_FOLLOWUP_SOURCE_TOOL,
    goalContinuation: undefined,
    planFollowup: followup,
    summaryLine: "plan-followup",
    messageId: ["plan", followup.sessionId, params.sourceRunId].join(":"),
  });
}

/** The next automatic turn after a completed one: the active Goal's continuation, else a plan check. */
export function enqueueTurnSuccessor(
  params: GoalContinuationParams & { goalActive: boolean },
): Promise<boolean> {
  return params.goalActive ? enqueueGoalContinuation(params) : enqueuePlanFollowup(params);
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

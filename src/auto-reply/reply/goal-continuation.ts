import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import {
  accountSessionGoalUsage,
  isSessionGoalBudgetLimited,
} from "../../config/sessions/goals-transitions.js";
import { matchesSessionGeneration } from "../../config/sessions/session-delivery-generation.types.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { registerAgentEventLifecycleRotationHandler } from "../../infra/agent-events.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../../sessions/chat-ref.js";
import {
  GOAL_CONTINUATION_SOURCE_TOOL,
  isProgressCardRefreshInputProvenance,
} from "../../sessions/input-provenance.js";
import { shouldWake } from "../../sessions/owed.js";
import { hasSessionControllerQueuedTurn } from "../../sessions/session-controller.context.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import {
  runAfterReplyOperationClear,
  type ReplyOperation,
} from "../../sessions/session-controller.js";
import { getExistingSessionControllerMailbox } from "../../sessions/session-controller.mailbox.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../sessions/session-controller.target.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { transferCommandOwnerAuthorityToSuccessor } from "../command-owner-authority.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { GoalContinuation, PlanFollowup } from "./goal-continuation.types.js";
import { scheduleFollowupDrain } from "./queue/drain.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import {
  isFollowupRunAborted,
  resolveFollowupAbortSignal,
  type FollowupRun,
  type QueueSettings,
} from "./queue/types.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import { buildTranscriptFollowupRun } from "./transcript-followup-run.js";

type TurnSource = {
  base: FollowupRun;
  expectedSession: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  sessionKey: string;
  storePath: string;
  reader?: SessionEntryCohortReader;
  queueKey: string;
  settings: QueueSettings;
  operation: ReplyOperation;
  runFollowup: (run: FollowupRun) => Promise<void>;
};
type SettledTurnSource = TurnSource & {
  result: EmbeddedAgentRunResult;
  sourceRunId: string;
  admittedGoalId?: string;
};
type SettledCommand = { runId: string; result: EmbeddedAgentRunResult; succeeded: boolean };
type ParkedGoal = {
  turn: TurnSource;
  goalId: string;
  holds: DisposableStack;
  settled: Map<string, SettledCommand>;
};

const { goalStarters, parkedGoals, commandInputs, resultRuns } = resolveGlobalSingleton(
  Symbol.for("openclaw.goalContinuation"),
  () => ({
    goalStarters: new Map<string, AdmittedRunOperatorAuthority>(),
    parkedGoals: new Map<string, ParkedGoal>(),
    commandInputs: new WeakSet<SessionControllerInput>(),
    resultRuns: new Set<string>(),
  }),
);

registerAgentEventLifecycleRotationHandler("goal-continuation", () => {
  for (const parked of parkedGoals.values()) {
    parked.holds.dispose();
  }
  parkedGoals.clear();
  goalStarters.clear();
});

type GoalIdentity = { sessionKey: string; goalId: string };
const goalStarterKey = (goal: GoalIdentity) => JSON.stringify([goal.sessionKey, goal.goalId]);

export function recordGoalStarter(
  goal: GoalIdentity,
  starter: AdmittedRunOperatorAuthority | undefined,
): void {
  if (starter && !goalStarters.has(goalStarterKey(goal))) {
    goalStarters.set(goalStarterKey(goal), starter);
  }
}

export function readGoalStarter(goal: GoalIdentity): AdmittedRunOperatorAuthority | undefined {
  return goalStarters.get(goalStarterKey(goal));
}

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

function isGoalContinuationCurrent(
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

function endedNormally(result: EmbeddedAgentRunResult): boolean {
  const meta = result.meta;
  return (
    !meta.completion?.refusal &&
    !meta.aborted &&
    !meta.error &&
    !meta.timeoutPhase &&
    !result.didSendDeterministicApprovalPrompt &&
    !result.payloads?.some((payload) => payload.isError)
  );
}

function endedWithNothingPending(result: EmbeddedAgentRunResult): boolean {
  const meta = result.meta;
  return (
    (meta.stopReason === "end_turn" ||
      meta.stopReason === "stop" ||
      (meta.stopReason === undefined &&
        meta.completion?.stopReason === "completed" &&
        meta.completion.finishReason === "stop")) &&
    !meta.yielded &&
    !meta.continuationPending &&
    !meta.pendingToolCalls?.length &&
    !hasCompletionMessageSessionSpawn(result.acceptedSessionSpawns)
  );
}

function hasIndependentGoalSource(base: FollowupRun): boolean {
  return (
    !base.run.scheduledAutomation &&
    !base.run.internalEventExecution?.scheduledOrigin &&
    base.operatorAuthority?.originStartGrant !== "operator.cron"
  );
}

function isSourceCurrent(params: TurnSource): boolean {
  return (
    !params.operation.abortSignal.aborted &&
    params.operation.result?.kind !== "failed" &&
    params.operation.result?.kind !== "aborted" &&
    !isFollowupRunAborted(params.base)
  );
}

export function hasQueuedGoalTurn(
  decision: "complete" | "continue",
  storePath: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
): boolean {
  return hasSessionControllerQueuedTurn(
    storePath,
    identities,
    agentId,
    (input) =>
      commandInputs.has(input) ||
      (decision === "complete" && input.resolvingControl === "serialized"),
  );
}

async function hasPendingWork(params: TurnSource): Promise<boolean> {
  const queued = () =>
    hasQueuedGoalTurn(
      "continue",
      params.storePath,
      [params.sessionKey, params.expectedSession.sessionId],
      params.base.run.agentId,
    );
  if (queued()) {
    return true;
  }
  const { listUnsettledRequesterChildren } =
    await import("../../agents/subagents/registry/subagent-registry.js");
  const children = await listUnsettledRequesterChildren({
    requesterSessionKey: params.sessionKey,
    requesterAgentId: params.base.run.agentId,
  });
  if (children.length > 0 || queued()) {
    return true;
  }
  const chat = chatRef({
    agentId: params.base.run.agentId,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  return (await shouldWake(chat)) || queued();
}

function enqueueTranscriptSuccessor(
  params: SettledTurnSource,
  successor: Pick<
    FollowupRun,
    "goalContinuation" | "planFollowup" | "summaryLine" | "messageId"
  > & {
    prompt: string;
    sourceTool: string;
  },
  drain: boolean,
): boolean {
  const base = params.base;
  if (base.queuedFollowupReplyDisposition?.kind === "drop") {
    return false;
  }
  const cancellation = new AbortController();
  const transcript = buildTranscriptFollowupRun(base, {
    prompt: successor.prompt,
    sourceTool: successor.sourceTool,
    expiredSkillAuthoringMessage:
      "Skill authoring requires a fresh user request after the previous turn settled.",
  });
  const sourceEvent = base.run.internalEventExecution;
  const sourceSignal = sourceEvent ? undefined : base.abortSignal;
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
    goalContinuation: successor.goalContinuation,
    planFollowup: successor.planFollowup,
    summaryLine: successor.summaryLine,
    messageId: successor.messageId,
    abortSignal: sourceSignal
      ? AbortSignal.any([sourceSignal, cancellation.signal])
      : cancellation.signal,
    controllerInput: undefined,
    strandedReplyRetry: undefined,
    stalledTurnRecovery: undefined,
  };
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
    if (nudge.goalContinuation && nudge.controllerInput) {
      const change = {
        sessionKey: params.sessionKey,
        agentId: run.agentId,
        reason: "goal",
        scope: "runtime",
      } as const;
      const publish = () => emitSessionLifecycleEvent(change);
      publish();
      void nudge.controllerInput.settlement.promise.then(publish, publish);
    }
    runAfterReplyOperationClear(params.operation, () => {
      if (params.operation.result?.kind !== "completed") {
        cancellation.abort();
      }
    });
    if (drain) {
      scheduleFollowupDrain(params.queueKey, params.runFollowup);
    }
  }
  return enqueued;
}

function parkGoal(params: TurnSource, goalId: string): void {
  const source = params.base.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
    return;
  }
  const holds = new DisposableStack();
  const retainAuthority = params.base.operatorAuthority?.retain;
  if (retainAuthority) {
    holds.defer(retainAuthority());
  }
  const custody = params.base[replyCallbackCustody];
  if (custody) {
    holds.defer(custody.retain());
  }
  const base: FollowupRun = {
    ...params.base,
    goalContinuation: undefined,
    queuedFollowupReplyDisposition:
      source?.kind === "deliver"
        ? { kind: "deliver", deliver: source.deliver.createSourceRetry?.() ?? source.deliver }
        : source,
  };
  dropParkedGoal(params.sessionKey);
  const parked: ParkedGoal = {
    turn: { ...params, base, reader: undefined },
    goalId,
    holds,
    settled: new Map(),
  };
  parkedGoals.set(params.sessionKey, parked);
  const stopped = resolveFollowupAbortSignal(params.base);
  const signal = stopped
    ? AbortSignal.any([stopped, params.operation.abortSignal])
    : params.operation.abortSignal;
  const onStop = () => {
    if (parkedGoals.get(params.sessionKey) === parked) {
      dropParkedGoal(params.sessionKey);
    }
  };
  signal.addEventListener("abort", onStop, { once: true });
  holds.defer(() => signal.removeEventListener("abort", onStop));
}

export function readGoalTurnState(
  params: GoalIdentity & {
    agentId: string;
    storePath: string;
    sessionId: string;
    physicalPaths?: SessionTarget["physicalPaths"];
  },
): "continuing" | "active" | "idle" {
  const { sessionKey, agentId, storePath, sessionId, goalId } = params;
  const mailbox =
    storePath &&
    getExistingSessionControllerMailbox(
      sessionKey,
      captureSessionTarget({
        sessionKey,
        agentId,
        storeScope: storePath,
        incarnation: sessionId,
        physicalPaths: params.physicalPaths,
      }),
    );
  if (mailbox) {
    for (const run of [...mailbox.items, ...mailbox.inFlight]) {
      if (run.goalContinuation?.goalId === goalId && !isFollowupRunAborted(run)) {
        return "continuing";
      }
    }
    if (mailbox.entries.some((input) => input.phase !== "consumed" && !input.retirementRequested)) {
      return "active";
    }
  }
  const parked = parkedGoals.get(sessionKey);
  return parked?.goalId === goalId &&
    (parked.turn.storePath === storePath ||
      params.physicalPaths?.(parked.turn.storePath, agentId).includes(storePath)) &&
    parked.turn.expectedSession.sessionId === sessionId &&
    parked.turn.base.run.agentId === agentId
    ? "active"
    : "idle";
}

export function dropParkedGoal(sessionKey: string): void {
  parkedGoals.get(sessionKey)?.holds.dispose();
  parkedGoals.delete(sessionKey);
}

async function maybeContinueGoal(
  params: SettledTurnSource,
  drain = false,
  parkedGoalId?: string,
): Promise<boolean> {
  const { base, result } = params;
  if (
    !hasIndependentGoalSource(base) ||
    !endedNormally(result) ||
    (base.goalContinuation && !result.meta.toolSummary?.calls) ||
    !isSourceCurrent(params)
  ) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    undefined,
    params.reader,
  );
  const goal = entry?.goal;
  if (!goal || (parkedGoalId && goal.id !== parkedGoalId) || !isSourceCurrent(params)) {
    return false;
  }
  if (!endedWithNothingPending(result) || (await hasPendingWork(params))) {
    if (isSourceCurrent(params)) {
      parkGoal(params, goal.id);
    }
    return false;
  }
  const codexPlacement =
    entry.agentHarnessId === "codex"
      ? await resolveCodexGoalPlacement({
          agentId: base.run.agentId,
          sessionKey: params.sessionKey,
          sessionId: params.expectedSession.sessionId,
          requiresWorker: Boolean(base.run.config?.cloudWorkers?.requiredProfile),
        })
      : undefined;
  if (codexPlacement === "worker" && !base.operatorAuthority) {
    return false;
  }
  const continuation: GoalContinuation = {
    ...params.expectedSession,
    goalId: goal.id,
    ...(codexPlacement === "worker" ? { workerGoal: true as const } : {}),
    ...(codexPlacement === "local" ? { localCodexGoal: true as const } : {}),
  };
  if (!isGoalContinuationCurrent(continuation, entry) || !isSourceCurrent(params)) {
    return false;
  }
  return enqueueTranscriptSuccessor(
    params,
    {
      prompt:
        "Advance the active goal; keep it active until fully achieved. Use the current goal context, and verify the entire objective before marking it complete. If no work remains or nothing can advance, call update_goal instead of ending the turn without action.",
      sourceTool: GOAL_CONTINUATION_SOURCE_TOOL,
      goalContinuation: continuation,
      planFollowup: undefined,
      summaryLine: "goal-continuation",
      messageId: ["goal", continuation.sessionId, goal.id, params.sourceRunId].join(":"),
    },
    drain,
  );
}

export function recordGoalCommandSettlement(
  params: SettledCommand & { sessionKey?: string },
): void {
  const parked = params.sessionKey ? parkedGoals.get(params.sessionKey) : undefined;
  if (!parked || !resultRuns.has(JSON.stringify([params.sessionKey, params.runId]))) {
    return;
  }
  parked.settled.set(params.runId, {
    runId: params.runId,
    result: params.result,
    succeeded: params.succeeded,
  });
}

export async function deliverGoalCommandResult<T>(
  command: { sessionKey: string; runId?: string; input?: SessionControllerInput },
  deliver: () => Promise<T>,
): Promise<T> {
  const run = command.runId && JSON.stringify([command.sessionKey, command.runId]);
  if (run) {
    resultRuns.add(run);
  }
  if (command.input) {
    commandInputs.add(command.input);
  }
  try {
    return await deliver();
  } finally {
    if (run) {
      resultRuns.delete(run);
    }
    if (command.input) {
      commandInputs.delete(command.input);
    }
  }
}

export async function resumeParkedGoal(
  sessionKey: string,
  runIds: string | readonly string[],
): Promise<void> {
  const parked = parkedGoals.get(sessionKey);
  const candidates = new Set(typeof runIds === "string" ? [runIds] : runIds);
  const settled =
    parked && [...parked.settled.values()].findLast((result) => candidates.has(result.runId));
  if (!parked || !settled) {
    return;
  }
  for (const runId of candidates) {
    parked.settled.delete(runId);
  }
  if (!settled.succeeded || !endedNormally(settled.result)) {
    return;
  }
  parkedGoals.delete(sessionKey);
  try {
    await maybeContinueGoal(
      { ...parked.turn, result: settled.result, sourceRunId: settled.runId },
      true,
      parked.goalId,
    );
  } finally {
    parked.holds.dispose();
  }
}

function isPlanFollowupCurrent(followup: PlanFollowup, entry: SessionEntry | undefined): boolean {
  return Boolean(
    entry &&
    !entry.abortedLastRun &&
    matchesSessionGeneration({ ...followup, exact: "lifecycle" }, entry),
  );
}

export function isAutomaticSuccessorCurrent(
  queued: Pick<FollowupRun, "goalContinuation" | "planFollowup">,
  entry: SessionEntry | undefined,
): boolean {
  if (queued.goalContinuation) {
    return isGoalContinuationCurrent(queued.goalContinuation, entry);
  }
  return !queued.planFollowup || isPlanFollowupCurrent(queued.planFollowup, entry);
}

async function enqueuePlanFollowup(params: SettledTurnSource): Promise<boolean> {
  if (
    !params.result.unfinishedPlanSaved ||
    params.base.planFollowup ||
    params.result.meta.terminalReplyExpectation === "optional" ||
    params.result.meta.terminalReply?.disposition === "silent" ||
    !hasIndependentGoalSource(params.base) ||
    !endedNormally(params.result) ||
    !endedWithNothingPending(params.result) ||
    !isSourceCurrent(params) ||
    (await hasPendingWork(params))
  ) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    undefined,
    params.reader,
  );
  const goal = entry?.goal;
  const followup: PlanFollowup = {
    sessionId: params.expectedSession.sessionId,
    lifecycleRevision: params.expectedSession.lifecycleRevision,
  };
  if (
    !isSourceCurrent(params) ||
    goal?.status === "active" ||
    (goal !== undefined && goal.id === params.admittedGoalId && isSessionGoalBudgetLimited(goal)) ||
    !isPlanFollowupCurrent(followup, entry)
  ) {
    return false;
  }
  return enqueueTranscriptSuccessor(
    params,
    {
      prompt: `Your previous reply was delivered. The latest plan you saved still has unfinished steps. Check whether those steps remain required and authorized under the latest user instructions. Continue feasible work from the current transcript; do not repeat completed actions, and reconcile uncertain effects before retrying. If work is complete, reconcile the plan. If user input, approval, an external dependency, or an explicit pause prevents further work and your previous reply already said so, or nothing can advance, reply with only ${SILENT_REPLY_TOKEN}. Do not invent completion or new authority.`,
      sourceTool: "plan_completion_check",
      goalContinuation: undefined,
      planFollowup: followup,
      summaryLine: "plan-followup",
      messageId: ["plan", followup.sessionId, params.sourceRunId].join(":"),
    },
    false,
  );
}

export function enqueueTurnSuccessor(
  params: SettledTurnSource & { goalActive: boolean },
): Promise<boolean> {
  if (isProgressCardRefreshInputProvenance(params.base.run.inputProvenance)) {
    return Promise.resolve(false);
  }
  dropParkedGoal(params.sessionKey);
  return params.goalActive ? maybeContinueGoal(params) : enqueuePlanFollowup(params);
}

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
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { registerAgentEventLifecycleRotationHandler } from "../../infra/agent-events.js";
import { SessionAccessRefusedError } from "../../infra/operator-authority-error.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import {
  GOAL_CONTINUATION_SOURCE_TOOL,
  isProgressCardRefreshInputProvenance,
} from "../../sessions/input-provenance.js";
import { shouldWake } from "../../sessions/owed.js";
import { hasSessionControllerQueuedTurn } from "../../sessions/session-controller.context.js";
import {
  isProgressCardRefreshOnlyClaim,
  isWaitingForegroundDirectTurn,
  type ReplyTakeover,
  type SessionControllerInput,
} from "../../sessions/session-controller.contracts.js";
import {
  runAfterReplyOperationClear,
  type ReplyOperation,
} from "../../sessions/session-controller.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { registerListener } from "../../shared/listeners.js";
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
  physicalStorePath?: string;
  reader?: SessionEntryCohortReader;
  queueKey: string;
  settings: QueueSettings;
  operation: ReplyOperation;
  runFollowup: (run: FollowupRun) => Promise<void>;
};
type GoalTurn = TurnSource & { sourceRunId: string };
type SettledTurnSource = GoalTurn & {
  result: EmbeddedAgentRunResult;
  admittedGoalId?: string;
};
type SettledCommand = { runId: string; result: EmbeddedAgentRunResult; succeeded: boolean };
type GoalCommand = { sessionKey: string; runId?: string; input?: SessionControllerInput };
type ParkedGoal = {
  turn: GoalTurn;
  queuedInputs?: WeakSet<SessionControllerInput>;
  goalId: string;
  holds: DisposableStack;
  drop: () => void;
  onTakeover: (event: ReplyTakeover) => void;
  settled: Map<string, SettledCommand>;
};

const { goalStarters, parkedGoals, commandInputs, resultRuns } = resolveGlobalSingleton(
  Symbol.for("openclaw.goalContinuation"),
  () => ({
    goalStarters: new Map<string, AdmittedRunOperatorAuthority>(),
    parkedGoals: new Map<string, Set<ParkedGoal>>(),
    commandInputs: new WeakSet<SessionControllerInput>(),
    resultRuns: new Map<string, Set<GoalCommand>>(),
  }),
);

registerAgentEventLifecycleRotationHandler("goal-continuation", () => {
  for (const goals of parkedGoals.values()) {
    for (const parked of goals) {
      parked.holds.dispose();
    }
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
  collect?: (input: SessionControllerInput) => void,
): boolean {
  return hasSessionControllerQueuedTurn(
    storePath,
    identities,
    agentId,
    (input) =>
      isWaitingForegroundDirectTurn(input) ||
      commandInputs.has(input) ||
      (decision === "complete" && input.resolvingControl === "serialized"),
    collect,
  );
}

async function hasPendingWork(
  params: TurnSource,
  onQueued?: (input: SessionControllerInput) => void,
): Promise<boolean> {
  const queued = () =>
    hasQueuedGoalTurn(
      "continue",
      params.storePath,
      [params.sessionKey, params.expectedSession.sessionId],
      params.base.run.agentId,
      onQueued,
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
  params: GoalTurn,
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
      sessionEventOrigin: {
        deliver: sourceEvent.deliver,
        toolPolicyCeilingOrigin: sourceEvent.toolPolicyCeilingOrigin,
      },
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
  const goalId = successor.goalContinuation?.goalId;
  const enqueued = enqueueFollowupRun(
    params.queueKey,
    nudge,
    params.settings,
    "message-id",
    params.runFollowup,
    false,
    {
      storePath: params.storePath,
      onGoalDisplaced: goalId
        ? (inputs) => {
            if (isSourceCurrent(params) && !isFollowupRunAborted(nudge)) {
              parkGoal(params, goalId, inputs, nudge);
            }
          }
        : undefined,
    },
  );
  if (enqueued) {
    runAfterReplyOperationClear(params.operation, () => {
      if (params.operation.result?.kind !== "completed") {
        cancellation.abort();
      }
    });
    if (drain) {
      scheduleFollowupDrain(
        params.queueKey,
        params.runFollowup,
        nudge.controllerInput?.mailbox.owner,
      );
    }
  }
  return enqueued;
}

function parkGoal(
  params: GoalTurn,
  goalId: string,
  queuedInputs?: SessionControllerInput[],
  deliverySource = params.base,
): void {
  const source = deliverySource.queuedFollowupReplyDisposition;
  if (source?.kind === "drop") {
    return;
  }
  using holds = new DisposableStack();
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
  dropParkedGoal(params.sessionKey, turnOwner(params));
  const parked: ParkedGoal = {
    turn: { ...params, base, physicalStorePath: physicalStore(params), reader: undefined },
    goalId,
    holds: holds.move(),
    drop: () => dropIfCurrent(parked),
    onTakeover: (direct) => {
      if (direct && "replaced" in direct) {
        if (parked.queuedInputs?.has(direct.replaced)) {
          watchQueuedInputs(parked, [direct.replacement]);
        }
        return;
      }
      if (
        !direct ||
        direct.some(
          (input) =>
            !commandInputs.has(input) &&
            (input.protocolRunId
              ? !hasCommandRun(parked, input.protocolRunId)
              : input.sourceAdapter?.projectSessionActive !== false),
        )
      ) {
        dropIfCurrent(parked);
      }
    },
    settled: new Map(),
  };
  const goals = parkedGoals.get(params.sessionKey) ?? new Set<ParkedGoal>();
  goals.add(parked);
  parkedGoals.set(params.sessionKey, goals);
  watchQueuedInputs(parked, queuedInputs);
  const stopped = resolveFollowupAbortSignal(params.base);
  const signal = stopped
    ? AbortSignal.any([stopped, params.operation.abortSignal])
    : params.operation.abortSignal;
  const onStop = parked.drop;
  signal.addEventListener("abort", onStop, { once: true });
  parked.holds.defer(() => signal.removeEventListener("abort", onStop));
}

type GoalOwner = { agentId?: string; storePath?: string; physicalStorePath?: string };

function physicalStore(turn: TurnSource) {
  return (
    turn.physicalStorePath ??
    turn.reader?.database.path ??
    turn.base.controllerInput?.target?.physicalStorePath
  );
}

function turnOwner(turn: TurnSource): GoalOwner {
  return { agentId: turn.base.run.agentId, storePath: physicalStore(turn) ?? turn.storePath };
}

function matchesOwner({ turn }: ParkedGoal, owner: GoalOwner) {
  if (owner.agentId && owner.agentId !== turn.base.run.agentId) {
    return false;
  }
  if (owner.physicalStorePath && turn.physicalStorePath) {
    return owner.physicalStorePath === turn.physicalStorePath;
  }
  return (
    !owner.storePath ||
    owner.storePath === turn.storePath ||
    owner.storePath === turn.physicalStorePath ||
    owner.physicalStorePath === turn.storePath
  );
}

function commandRunKey(sessionKey: string, runId: string) {
  return JSON.stringify([sessionKey, runId]);
}

function hasCommandRun(parked: ParkedGoal, runId: string, owner?: GoalOwner) {
  const commands = resultRuns.get(commandRunKey(parked.turn.sessionKey, runId));
  if (!commands) {
    return false;
  }
  for (const command of commands) {
    const target = command.input?.target;
    const physical = target?.physicalStorePath;
    if (
      target &&
      !matchesOwner(parked, {
        agentId: target.agentId,
        storePath: target.storeScope,
        physicalStorePath: physical,
      })
    ) {
      continue;
    }
    if (
      !owner ||
      matchesOwner(parked, owner) ||
      (physical &&
        owner.storePath === target.storeScope &&
        matchesOwner(parked, { agentId: owner.agentId, storePath: physical }))
    ) {
      return true;
    }
  }
  return false;
}

function findParkedGoal(
  sessionKey: string,
  accept: (goal: ParkedGoal) => boolean,
): ParkedGoal | undefined {
  const goals = parkedGoals.get(sessionKey);
  if (!goals) {
    return undefined;
  }
  let match: ParkedGoal | undefined;
  for (const goal of goals) {
    if (!accept(goal)) {
      continue;
    }
    if (match) {
      return undefined;
    }
    match = goal;
  }
  return match;
}

function isParked(parked: ParkedGoal) {
  return parkedGoals.get(parked.turn.sessionKey)?.has(parked) === true;
}

function unpark(parked: ParkedGoal) {
  const key = parked.turn.sessionKey;
  const goals = parkedGoals.get(key);
  if (!goals?.delete(parked)) {
    return false;
  }
  if (!goals.size) {
    parkedGoals.delete(key);
  }
  return true;
}

function dropIfCurrent(parked: ParkedGoal): void {
  if (unpark(parked)) {
    parked.holds.dispose();
  }
}

function watchQueuedInputs(parked: ParkedGoal, inputs: SessionControllerInput[] | undefined) {
  if (!inputs?.length || !isParked(parked)) {
    return;
  }
  const { drop } = parked;
  if (!parked.queuedInputs) {
    parked.queuedInputs = new WeakSet();
    void parked.turn.base.controllerInput?.settlement.promise.catch(drop);
  }
  for (const input of inputs) {
    if (parked.queuedInputs.has(input)) {
      continue;
    }
    parked.queuedInputs.add(input);
    const mailbox = input.mailbox;
    const listeners = (mailbox.replyTakeovers ??= new Set());
    if (!listeners.has(parked.onTakeover)) {
      const unsubscribe = registerListener(listeners, parked.onTakeover);
      parked.holds.defer(() => {
        unsubscribe();
        if (!listeners.size && !mailbox.entries.length && !mailbox.claim) {
          mailbox.wake();
        }
      });
    }
    input.claim?.pendingReplyTakeovers?.add(parked.onTakeover);
    if (!input.progressCardRefresh) {
      void input.settlement.promise.catch(drop);
      continue;
    }
    const settled = () => {
      const claim = input.claim;
      if (!claim || !isProgressCardRefreshOnlyClaim(claim)) {
        if (input.custody.failure !== undefined) {
          drop();
        }
        return;
      }
      if (claim.operation?.result?.kind === "aborted") {
        drop();
        return;
      }
      if (claim.inputs.find((source) => parked.queuedInputs?.has(source)) !== input) {
        return;
      }
      void claim.settlement.promise.then(
        () => recheck(),
        (error: unknown) => {
          if (
            claim.failedBeforeExecution &&
            error instanceof AggregateError &&
            error.errors.length > 0 &&
            error.errors.every(
              (failure) =>
                failure instanceof OperatorRefusalError ||
                failure instanceof SessionAccessRefusedError,
            )
          ) {
            recheck();
          } else {
            drop();
          }
        },
      );
      function recheck() {
        const result = claim?.operation?.result;
        if (
          (result?.kind === "completed" ||
            (result?.kind === "failed" && result.code === "run_failed") ||
            claim?.failedBeforeExecution) &&
          !claim?.inputs.some((source) => source.abortSignal.aborted) &&
          isParked(parked)
        ) {
          void runWithGatewayIndependentRootWorkAdmission(
            () => recheckParkedGoal(parked),
            "goal:refresh-settled",
            parked.turn.operation.abortSignal,
          ).catch(drop);
        }
      }
    };
    void input.settlement.promise.then(settled, settled);
  }
}

export function dropParkedGoal(sessionKey: string, owner?: GoalOwner): void {
  findParkedGoal(sessionKey, (goal) => !owner || matchesOwner(goal, owner))?.drop();
}

async function maybeContinueGoal(
  params: SettledTurnSource,
  drain = false,
  parkedGoalId?: string,
): Promise<boolean> {
  const { result, ...turn } = params;
  const { base } = turn;
  if (
    !hasIndependentGoalSource(base) ||
    !endedNormally(result) ||
    (base.goalContinuation && !result.meta.toolSummary?.calls) ||
    !isSourceCurrent(params)
  ) {
    return false;
  }
  return continueGoal(turn, { ready: endedWithNothingPending(result), drain, parkedGoalId });
}

async function continueGoal(
  params: GoalTurn,
  options: { ready: boolean; drain: boolean; parkedGoalId?: string; withdrawal?: ParkedGoal },
): Promise<boolean> {
  const { drain, parkedGoalId, withdrawal } = options;
  const { base } = params;
  const entry = await readSessionEntryReadOnlyInWorker(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    undefined,
    params.reader,
  );
  const goal = entry?.goal;
  if (
    !goal ||
    (parkedGoalId && goal.id !== parkedGoalId) ||
    !isSourceCurrent(params) ||
    (withdrawal &&
      !matchesSessionGeneration({ ...params.expectedSession, exact: "transcript" }, entry))
  ) {
    if (withdrawal) {
      dropIfCurrent(withdrawal);
    }
    return false;
  }
  let queuedInputs: SessionControllerInput[] | undefined;
  const rememberQueue = (input: SessionControllerInput) => {
    if (
      input.progressCardRefresh ||
      isWaitingForegroundDirectTurn(input) ||
      ((!input.claim?.operation || input.claim.pendingReplyTakeovers) &&
        !commandInputs.has(input) &&
        input.taskTurnKind !== "direct")
    ) {
      (queuedInputs ??= []).push(input);
    }
  };
  if (!options.ready || (await hasPendingWork(params, rememberQueue))) {
    if (withdrawal) {
      watchQueuedInputs(withdrawal, queuedInputs);
    } else if (isSourceCurrent(params)) {
      parkGoal(params, goal.id, queuedInputs);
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
  const continuation: GoalContinuation = {
    ...params.expectedSession,
    goalId: goal.id,
    ...(codexPlacement === "worker" ? { workerGoal: true as const } : {}),
    ...(codexPlacement === "local" ? { localCodexGoal: true as const } : {}),
  };
  if (withdrawal && !unpark(withdrawal)) {
    return false;
  }
  using _ = withdrawal?.holds;
  if (
    (codexPlacement === "worker" && !base.operatorAuthority) ||
    !isGoalContinuationCurrent(continuation, entry) ||
    !isSourceCurrent(params)
  ) {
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
  params: SettledCommand & GoalOwner & { sessionKey?: string },
): void {
  const parked = params.sessionKey
    ? findParkedGoal(params.sessionKey, (goal) => hasCommandRun(goal, params.runId, params))
    : undefined;
  if (!parked) {
    return;
  }
  parked.settled.set(params.runId, {
    runId: params.runId,
    result: params.result,
    succeeded: params.succeeded,
  });
}

export async function deliverGoalCommandResult<T>(
  command: GoalCommand,
  deliver: () => Promise<T>,
): Promise<T> {
  const key = command.runId && commandRunKey(command.sessionKey, command.runId);
  if (key) {
    const commands = resultRuns.get(key) ?? new Set<GoalCommand>();
    commands.add(command);
    resultRuns.set(key, commands);
  }
  if (command.input) {
    commandInputs.add(command.input);
  }
  try {
    return await deliver();
  } finally {
    if (key) {
      const commands = resultRuns.get(key);
      if (commands?.delete(command) && !commands.size) {
        resultRuns.delete(key);
      }
    }
    if (command.input) {
      commandInputs.delete(command.input);
    }
  }
}

export async function resumeGoalAfterWithdrawal(
  sessionKey: string,
  input: SessionControllerInput,
): Promise<void> {
  await input.settlement.promise;
  const parked = findParkedGoal(sessionKey, (goal) => goal.queuedInputs?.has(input) === true);
  if (!input.custody.rpcAccepted || !parked) {
    return;
  }
  await recheckParkedGoal(parked);
}

async function recheckParkedGoal(parked: ParkedGoal): Promise<void> {
  const { turn } = parked;
  await turn.base.controllerInput?.settlement.promise;
  if (!isParked(parked)) {
    return;
  }
  if (turn.operation.result?.kind !== "completed" || !isSourceCurrent(turn)) {
    dropIfCurrent(parked);
    return;
  }
  try {
    await continueGoal(turn, {
      ready: true,
      drain: true,
      parkedGoalId: parked.goalId,
      withdrawal: parked,
    });
  } catch (error) {
    dropIfCurrent(parked);
    throw error;
  }
}

export async function resumeParkedGoal(
  sessionKey: string,
  runIds: string | readonly string[],
  owner?: GoalOwner,
): Promise<void> {
  const candidates = new Set(typeof runIds === "string" ? [runIds] : runIds);
  const parked = findParkedGoal(
    sessionKey,
    (goal) =>
      (!owner || matchesOwner(goal, owner)) &&
      [...goal.settled.keys()].some((runId) => candidates.has(runId)),
  );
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
  unpark(parked);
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
  dropParkedGoal(params.sessionKey, turnOwner(params));
  return params.goalActive ? maybeContinueGoal(params) : enqueuePlanFollowup(params);
}

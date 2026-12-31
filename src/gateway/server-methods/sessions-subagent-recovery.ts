import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import { isGatewayProtocolResponseError } from "../../../packages/gateway-client/src/protocol-request.js";
import {
  ErrorCodes,
  SubagentRecoveryParamsSchema,
  type SubagentRecoveryParams,
  type SubagentRecoveryResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import { AGENT_LANE_SUBAGENT } from "../../agents/lanes.js";
import { resolveSubagentChildAuthority } from "../../agents/subagents/registry/subagent-child-owner-match.js";
import { SubagentRegistryWriteError } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "../../agents/subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import {
  isSameSubagentRunOwner,
  isSameSubagentTask,
} from "../../agents/subagents/registry/subagent-run-generation.js";
import {
  claimRecoveryAttempt,
  confirmRecoveryAdmission,
  handBackSubagentCheckpoint,
  checkpointActions,
  currentRecoveryPause,
  isRecoverablePause,
  pendingRecoveryCheck,
  undispatchedFailureState,
  reconcileRecovery,
  readRecoveryCheckpoint,
  recoveryTarget,
} from "../../agents/subagents/registry/subagent-run-recovery-control.js";
import { buildSubagentStandingInstructions } from "../../agents/subagents/spawn/subagent-system-prompt.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { matchesSessionGeneration } from "../../config/sessions/session-delivery-generation.types.js";
import {
  matchesRecoveryExecution,
  selectBySessionId,
} from "../../config/sessions/session-entry-view.js";
import { readUnreadSubagentTask } from "../../config/sessions/session-pending-input-source.js";
import { matchesSessionTranscriptRef } from "../../config/sessions/transcript-store-identity.js";
import {
  GatewayOperatorAccessDeniedError,
  SessionAccessRefusedError,
} from "../../infra/operator-authority-error.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  hasSessionControllerQueuedWork,
  isCompetingSessionControllerWorkActive,
} from "../../sessions/session-controller.context.js";
import { bindInProcessSubagentResume } from "../in-process-subagent-resume.js";
import {
  OperatorRefusalError,
  operatorRefusalText,
  refuseGatewayOperatorAccess,
} from "../operator-refusal.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { runWithOperatorToolGatewayAuthority } from "../operator-tool-gateway-authority.js";
import { dispatchGatewayMethodInProcess } from "../server-plugin-in-process-dispatch.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { withReadySessionRows, type SessionRowReadView } from "../session-row-prepared-read.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import type { MaterializedRow } from "../session-row-projection-record.js";
import { prepareSessionSystemTurnAuthority } from "../session-sharing-authorization-async.js";
import { bindParentSubagentResume, controlsSubagentRun } from "../session-subagent-resume.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "../session-transcript-readers.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import { resolveSessionWorkerPlacementContext } from "../session-worker-placement-context.js";
import { WorkerPlacementInventoryChangedError } from "../worker-environments/placement-inventory-changed-error.js";
import { matchesWorkerPlacementTarget } from "../worker-environments/placement-target.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

class RecoveryTargetChangedError extends Error {}

const inspectOnly: SubagentRecoveryResult = { status: "inspect-only", actions: [] };
const stale: SubagentRecoveryResult = {
  status: "stale",
  actions: [],
  reason: "The task changed. Check the latest progress.",
};

function sessionRefusal(error: unknown) {
  return error instanceof SessionMutationAuthorizationChangedError &&
    error.error.code === ErrorCodes.FORBIDDEN
    ? error
    : undefined;
}

function recoveryRefusal(error: unknown) {
  if (error instanceof RecoveryTargetChangedError) {
    return stale.reason;
  }
  if (error instanceof OperatorRefusalError) {
    return operatorRefusalText(error.refusal, "recover this subagent");
  }
  if (isGatewayProtocolResponseError(error) && error.gatewayCode === ErrorCodes.FORBIDDEN) {
    return error.message;
  }
  return sessionRefusal(error)?.message;
}

async function recover(
  options: GatewayRequestHandlerOptions,
  input: SubagentRecoveryParams,
): Promise<SubagentRecoveryResult> {
  const { context } = options;
  const { key, agentId, parentKey, sessionId, action } = input;
  const refused = action === "inspect" ? inspectOnly : stale;
  const request = readGatewayRequestMutationAuthority(options);
  if (
    parseAgentSessionKey(key)?.agentId !== agentId ||
    isIncognitoSessionKey(key) ||
    isIncognitoSessionKey(parentKey) ||
    key === parentKey ||
    !options.client ||
    options.client.internal?.syntheticClient
  ) {
    return refused;
  }
  const requestedCheck =
    action === "inspect" && input.operation && input.target
      ? { operation: input.operation, target: input.target }
      : undefined;
  const selectRun = () =>
    getLatestLiveSubagentRunByChildSessionKey(
      key,
      requestedCheck
        ? (candidate) => isSameSubagentTask(candidate, requestedCheck.target)
        : undefined,
      agentId,
    );
  const run = selectRun();
  const globalParent =
    parentKey === "global" && context.getRuntimeConfig().session?.scope === "global";
  const parentAgentId = globalParent
    ? run?.requesterAgentId
    : parseAgentSessionKey(parentKey)?.agentId;
  if (
    !run ||
    !parentAgentId ||
    run.requesterSessionKey !== parentKey ||
    run.requesterAgentId !== parentAgentId ||
    run.controllerSessionKey !== parentKey ||
    !run.requesterStorePath ||
    !run.controllerStorePath ||
    !run.completionRequesterSessionId ||
    !run.completionRequesterLifecycleRevision ||
    !run.model
  ) {
    return refused;
  }
  if (globalParent) {
    if (!options.sessionMutationAuthorization) {
      return refused;
    }
    try {
      options.sessionMutationAuthorization.assertTargetCurrent({
        sessionKey: parentKey,
        agentId: parentAgentId,
      });
    } catch (error) {
      if (
        error instanceof SessionMutationAuthorizationChangedError &&
        error.error.code === ErrorCodes.INVALID_REQUEST
      ) {
        return refused;
      }
      throw error;
    }
  }
  const failure = undispatchedFailureState(run);
  const settling = action === "inspect" && failure === "settling";
  const undispatched = failure === "ready" || settling;
  const target = recoveryTarget(run);
  const unresolved = pendingRecoveryCheck(run, input.lastRunId);
  const currentClaim = unresolved?.view === "current" ? unresolved.check : undefined;
  const pending =
    action === "inspect" && !input.operation && !input.target ? unresolved?.check : undefined;
  const eligible =
    run.recovery &&
    (isRecoverablePause(run) || undispatched) &&
    (!input.target || isDeepStrictEqual(input.target, target));
  const checking = requestedCheck ?? (pending && (!eligible || currentClaim) ? pending : undefined);
  if (!target || (!checking && !eligible)) {
    return refused;
  }
  const source = run.requesterOperatorSource;
  if (!source || (source.kind !== "gateway" && source.kind !== "local-owner")) {
    return refused;
  }
  const operator = await prepareGatewayOperatorRunAuthority({
    ...options,
    invocationAuthority: { assertCurrent: request.assertCurrent, signal: options.signal },
  });
  if (!operator) {
    return refused;
  }
  using admissions = new DisposableStack();
  admissions.defer(operator.release);
  if (operator.authority.profileId !== source.snapshot.profileId) {
    return refused;
  }
  const requesterIdentity = {
    sessionId: run.completionRequesterSessionId,
    lifecycleRevision: run.completionRequesterLifecycleRevision,
    exact: "transcript" as const,
  };
  const projection = requireSessionRowProjection(context);
  const queries = [
    { key, agentId },
    { key: parentKey, agentId: parentAgentId },
  ] as const;
  let dispatching: string | undefined;
  type RecoveryRows = { parent: MaterializedRow; child: MaterializedRow };
  const select = (read: SessionRowReadView, previous?: RecoveryRows) => {
    request.assertCurrent();
    operator.authority.signal?.throwIfAborted();
    options.sessionMutationAuthorization?.assertCurrent();
    const child = read.describe(queries[0], previous?.child);
    const parent = read.describe(queries[1], previous?.parent);
    if (
      !child ||
      !parent ||
      child.key !== key ||
      parent.key !== parentKey ||
      parent.storeTarget.storePath !== run.requesterStorePath ||
      parent.storeTarget.storePath !== run.controllerStorePath ||
      !selectBySessionId(child.entry, sessionId) ||
      !matchesSessionGeneration(requesterIdentity, parent.entry) ||
      parent.entry.archivedAt !== undefined ||
      child.entry.archivedAt !== undefined ||
      child.entry.spawnedBy !== parentKey ||
      resolveSubagentChildAuthority(run, child.entry).status !== "verified"
    ) {
      return undefined;
    }
    return { child, parent };
  };
  const matchesTarget = ({ child, parent }: RecoveryRows, previous?: RecoveryRows) => {
    const identities = [key, sessionId];
    if (
      (!dispatching &&
        (hasSessionControllerQueuedWork(child.storeTarget.storePath, identities, agentId) ||
          isCompetingSessionControllerWorkActive(
            child.storeTarget.storePath,
            identities,
            agentId,
          ))) ||
      !matchesRecoveryExecution(
        child.entry,
        run.runId,
        undispatched,
        dispatching,
        input.lastRunId,
      ) ||
      (previous &&
        !dispatching &&
        child.databaseFactsRevision !== previous.child.databaseFactsRevision) ||
      child.preparedAcpMeta ||
      child.entry.pendingShellCalls ||
      child.entry.abortedLastRun ||
      child.entry.pendingWorktree ||
      child.entry.pendingProjectGitUrl ||
      (!undispatched &&
        (child.entry.agentHarnessId !== OPENCLAW_AGENT_RUNTIME_ID ||
          child.entry.modelProvider + "/" + child.entry.model !== run.model)) ||
      (undispatched &&
        child.entry.providerOverride + "/" + child.entry.modelOverride !== run.model) ||
      (previous &&
        (child.storeTarget.storePath !== previous.child.storeTarget.storePath ||
          parent.storeTarget.storePath !== previous.parent.storeTarget.storePath ||
          child.entry.modelOverride !== previous.child.entry.modelOverride ||
          child.entry.providerOverride !== previous.child.entry.providerOverride ||
          child.entry.agentRuntimeOverride !== previous.child.entry.agentRuntimeOverride))
    ) {
      return false;
    }
    return true;
  };
  const rows = await withReadySessionRows(
    projection,
    () => queries,
    (read) => select(read),
  );
  if (!rows) {
    return refused;
  }
  const lookup = requestedCheck ?? pending;
  const receipt =
    lookup && selectRun() === run
      ? reconcileRecovery(run, lookup.target, lookup.operation)
      : undefined;
  if (checking) {
    return receipt ?? { status: "unconfirmed", actions: [] };
  }
  if (run.recovery === "resuming" || run.recovery === "retrying") {
    return currentClaim && action === currentClaim.operation && selectRun() === run
      ? reconcileRecovery(run, currentClaim.target, currentClaim.operation)
      : refused;
  }
  const prepareOffer = async () => {
    if (!run.recovery || !matchesTarget(rows)) {
      return undefined;
    }
    const { child, parent } = rows;
    const placement =
      await resolveSessionWorkerPlacementContext(
        context,
      ).workerSessionPlacementService?.prepareRuntimeRefresh?.(sessionId);
    if (!placement) {
      return undefined;
    }
    admissions.defer(placement.release);
    const owner = placement.placement;
    if (
      placement.move ||
      placement.pendingResult ||
      (owner &&
        (!matchesWorkerPlacementTarget(owner, {
          state: "local",
          generation: 0,
          environmentId: null,
          activeOwnerEpoch: null,
        }) ||
          owner.turnClaim ||
          owner.workspaceResultConflict ||
          !matchesSessionTranscriptRef(owner, key, sessionId) ||
          owner.agentId !== agentId))
    ) {
      return undefined;
    }
    const assertBound = () => {
      const current = select(projection, rows);
      if (!current || !matchesTarget(current, rows)) {
        throw new RecoveryTargetChangedError("The child or parent session changed.");
      }
      try {
        placement.assertCurrent();
      } catch (error) {
        if (error instanceof WorkerPlacementInventoryChangedError) {
          throw new RecoveryTargetChangedError("The helper placement changed.", { cause: error });
        }
        throw error;
      }
    };
    const cfg = context.getRuntimeConfig();
    const model = await resolveGatewaySessionTurnModelRef({
      cfg,
      agentId,
      sessionKey: key,
      entry: child.entry,
    });
    if (
      !model ||
      model.provider + "/" + model.model !== run.model ||
      resolveEffectiveAgentRuntime({
        cfg,
        agentId,
        sessionKey: key,
        sessionEntry: child.entry,
        provider: model.provider,
        modelId: model.model,
      }) !== OPENCLAW_AGENT_RUNTIME_ID
    ) {
      return undefined;
    }
    const scope = { agentId, sessionKey: key, sessionId, storePath: child.storeTarget.storePath };
    const failedTask = undispatched
      ? await readUnreadSubagentTask(scope, run.runId, "failed")
      : undefined;
    if (undispatched && !failedTask) {
      return undefined;
    }
    const checkpoint = undispatched
      ? { acknowledgment: undefined }
      : readRecoveryCheckpoint(
          run,
          await readSessionTranscriptBoundedMessageTailPageAsync(
            scope,
            { offset: 0, maxBytes: 65536, maxMessages: 16 },
            options.signal,
          ),
        );
    if (!checkpoint) {
      return undefined;
    }
    const actions = checkpointActions(run, checkpoint.acknowledgment);
    if ((!settling && !actions.length) || (action !== "inspect" && !actions.includes(action))) {
      return undefined;
    }
    const admit = (row: MaterializedRow) =>
      prepareSessionSystemTurnAuthority({
        context,
        agentId: row.agentId,
        sessionKey: row.key,
        sessionId: row.entry.sessionId,
        storePath: row.storeTarget.storePath,
        operatorSource: source,
        preserveRecordedSource: true,
        assertCurrent: assertBound,
      });
    assertBound();
    const requester = await admit(parent);
    if (!requester) {
      return undefined;
    }
    admissions.defer(() => requester.release());
    const original = await admit(child);
    if (!original) {
      return undefined;
    }
    admissions.defer(() => original.release());
    if (original.authority.profileId !== requester.authority.profileId) {
      return undefined;
    }
    const assertCurrent = () => {
      try {
        assertBound();
        requester.assertCurrent?.();
        requester.authority.signal?.throwIfAborted();
        original.assertCurrent?.();
        original.authority.signal?.throwIfAborted();
      } catch (cause) {
        if (cause instanceof GatewayOperatorAccessDeniedError) {
          throw refuseGatewayOperatorAccess(cause);
        }
        throw cause;
      }
    };
    assertCurrent();
    const caller = {
      agentId: parentAgentId,
      sessionKey: parentKey,
      senderPermissionMode: source.permissionCeiling,
      assertCurrent,
    };
    if (settling) {
      const latest = getLatestLiveSubagentRunByChildSessionKey(key, undefined, agentId);
      if (
        !latest ||
        !isSameSubagentRunOwner(latest, run) ||
        latest.recovery !== "undispatched" ||
        !undispatchedFailureState(latest) ||
        !controlsSubagentRun(cfg, caller, latest)
      ) {
        return undefined;
      }
      return { state: "settling" as const };
    }
    if (!currentRecoveryPause(run, run.recovery)) {
      return undefined;
    }
    const resume = bindParentSubagentResume({
      cfg,
      caller,
      childSessionKey: key,
      childSessionId: sessionId,
      childLifecycleRevision: child.entry.lifecycleRevision,
      undispatched,
      expected: run,
    });
    return {
      state: "available" as const,
      actions,
      original,
      assertCurrent,
      checkpoint,
      resume,
      caller,
      child,
      cfg,
      failedTask,
    };
  };
  let offer: Awaited<ReturnType<typeof prepareOffer>>;
  try {
    const prepared = await prepareOffer();
    if (prepared?.state === "available") {
      prepared.assertCurrent();
    }
    offer = prepared;
  } catch (error) {
    if (
      !receipt ||
      (recoveryRefusal(error) === undefined &&
        !(error instanceof GatewayOperatorAccessDeniedError) &&
        !(error instanceof SessionAccessRefusedError))
    ) {
      throw error;
    }
  }
  if (receipt && (!select(projection, rows) || selectRun() !== run)) {
    return refused;
  }
  if (!offer) {
    return receipt ?? refused;
  }
  if (offer.state === "settling") {
    return (
      receipt ?? {
        status: "unconfirmed",
        actions: [],
        reason: "The helper is still finishing its previous run. Check again for Retry.",
      }
    );
  }
  const { actions, original, assertCurrent, checkpoint, resume, caller, child, cfg, failedTask } =
    offer;
  if (action === "inspect") {
    return { status: "available", actions, target, ...(pending && receipt ? { pending } : {}) };
  }
  if (action === "takeover") {
    if (!checkpoint.acknowledgment) {
      return stale;
    }
    const handedBack = await handBackSubagentCheckpoint(
      run,
      checkpoint.acknowledgment,
      assertCurrent,
    );
    return handedBack ? { status: "accepted", actions: [], target, operation: action } : stale;
  }
  const runId = randomUUID();
  let claim: Awaited<ReturnType<typeof claimRecoveryAttempt>>;
  try {
    claim = await claimRecoveryAttempt(run, action, runId, assertCurrent);
  } catch (error) {
    if (!(error instanceof SubagentRegistryWriteError) || error.outcome !== "not-committed") {
      throw error;
    }
    if (sessionRefusal(error.cause)) {
      throw error.cause;
    }
    return {
      status: "rejected",
      actions: [],
      reason:
        recoveryRefusal(error.cause) ??
        "The recovery did not start. Check the latest task progress.",
    };
  }
  let rejection: "refused" | "preparation-exhausted" | undefined;
  let adopted: SubagentRunRecord | undefined;
  const { authority } = original;
  const recovery = {
    assertCurrent: claim.assertCurrent,
    attempt: claim.attempt,
    onAdmissionRejected: () => {
      rejection ??= "refused";
    },
    onAdopted: (entry: SubagentRunRecord) => {
      adopted = entry;
    },
    failedInput: failedTask?.row,
    onPreparationExhausted: () => {
      rejection = "preparation-exhausted";
    },
    model: run.model,
  };
  try {
    claim.assertCurrent();
    dispatching = runId;
    const admissionReceipt = await runWithOperatorToolGatewayAuthority(
      {
        operatorRunAuthority: authority,
        authenticatedUserProfile: original.authenticatedUserProfile,
        signal: authority.signal ?? AbortSignal.any([]),
        scopes: authority.scopes,
        assertCurrent,
      },
      () =>
        dispatchGatewayMethodInProcess<{ runId: string; taskRunId?: string; status: string }>(
          "agent",
          {
            agentId,
            sessionKey: key,
            expectedExistingSessionId: sessionId,
            idempotencyKey: runId,
            deliver: false,
            disableMessageTool: true,
            lane: AGENT_LANE_SUBAGENT,
            timeout: run.runTimeoutSeconds,
            ...(undispatched
              ? {
                  extraSystemPrompt: buildSubagentStandingInstructions({
                    childDepth: child.entry.spawnDepth,
                    maxSpawnDepth: cfg.agents?.defaults?.subagents?.maxSpawnDepth,
                  }),
                }
              : {}),
            message:
              failedTask?.text ??
              "Continue from your recorded pause. Use completed results already in this conversation; do not repeat finished or uncertain actions. If input or approval is still needed, stop and report what is missing.",
          },
          bindInProcessSubagentResume(
            {
              forceSyntheticClient: true,
              agentToolCaller: caller,
              agentRunTracking: "native_subagent" as const,
              resolveGatewayContext: context.resolveGatewayContext,
              sessionMutationCommitGuard: assertCurrent,
            },
            { ...resume, recovery },
          ),
        ),
    );
    if (adopted && (await confirmRecoveryAdmission(adopted, claim.attempt, admissionReceipt))) {
      return { status: "accepted", actions: [], target, operation: action };
    }
    return { status: "unconfirmed", actions: [], target, operation: action };
  } catch (error) {
    if (adopted) {
      const latest = getLatestLiveSubagentRunByChildSessionKey(key, undefined, agentId);
      if (latest) {
        const result = reconcileRecovery(latest, target, action);
        if (result.status === "rejected") {
          return result;
        }
      }
      return { status: "unconfirmed", actions: [] };
    }
    const refusal = recoveryRefusal(error);
    if (dispatching && !rejection && refusal === undefined) {
      throw error;
    }
    await claim.reject(rejection ?? "refused");
    if (rejection !== "preparation-exhausted") {
      return {
        status: "rejected",
        actions: [],
        target,
        operation: action,
        reason:
          refusal ??
          "The Gateway declined to start this recovery. Check the helper’s model, runtime, and access.",
      };
    }
    return {
      status: "stale",
      actions: [],
      reason:
        "The child could not start with the updated model runtime. Check the available recovery options.",
    };
  }
}

export const subagentRecoveryHandlers: GatewayRequestHandlers = {
  "sessions.subagentRecovery": async (options) => {
    if (!Value.Check(SubagentRecoveryParamsSchema, options.params)) {
      respondError(
        options.respond,
        ErrorCodes.INVALID_REQUEST,
        "Invalid subagent recovery request.",
      );
      return;
    }
    try {
      const result = await recover(options, options.params);
      options.respond(true, result);
    } catch (error) {
      if (sessionRefusal(error)) {
        throw error;
      }
      if (error instanceof OperatorRefusalError) {
        options.respond(true, {
          status: "rejected",
          actions: [],
          reason: operatorRefusalText(error.refusal, "recover this subagent"),
        });
        return;
      }
      respondError(
        options.respond,
        ErrorCodes.UNAVAILABLE,
        "Recovery could not be confirmed. Check the current task before continuing.",
      );
    }
  },
};

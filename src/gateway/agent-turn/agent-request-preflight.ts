import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_CLIENT_MODES } from "../../../packages/gateway-protocol/src/client-info.js";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import { tryResolveLegacyCompatibilityAgentId } from "../../agents/agent-scope.js";
import { parseExecApprovalFollowupApprovalId } from "../../agents/bash-tools.exec-approval-followup-state.js";
import type { BootstrapContextRunKind } from "../../agents/bootstrap-mode.js";
import { normalizeSpawnedRunMetadata } from "../../agents/spawned-context.js";
import { COLLECTOR_CONTINUATION_REFUSAL } from "../../agents/subagents/collector-input-contract.js";
import {
  findAuthorizedSwarmCollectorRequest,
  findSwarmCollectorSession,
} from "../../agents/subagents/registry/subagent-registry-memory.js";
import { visibleParentInputProvenance } from "../../agents/subagents/spawn/subagent-capabilities.js";
import { isSubagentSessionFromEntry } from "../../agents/subagents/spawn/subagent-depth-policy.js";
import { resolveSwarmConfig } from "../../agents/subagents/swarm/swarm-config.js";
import { validateStructuredOutputSchema } from "../../agents/subagents/swarm/swarm-output-schema.js";
import { getSwarmRunExecutionLane } from "../../agents/subagents/swarm/swarm-scheduler.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { CommandLaneConfiguration } from "../../process/lanes.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  isExecCompletionInputProvenance,
  isHostGeneratedInputProvenance,
  isProgressCardRefreshInputProvenance,
  normalizeInputProvenance,
  shouldPreserveUserFacingSessionStateForInputProvenance,
} from "../../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { isContinuationReservedRunId } from "../../shared/continuation-run-key.js";
import {
  createAgentDatabaseAdmissionErrorShape,
  readAgentDatabaseAdmissionRefusal,
} from "../../state/agent-database-admission.js";
import { waitForAgentDatabaseWriteAdmission } from "../../state/agent-database-preparation-context.js";
import { readInProcessSessionRunContinuationChainId } from "../in-process-session-run.js";
import { gatewayInputOriginScopeError } from "../operator-refusal.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { resolveExpectedExistingSessionConstraint } from "../server-methods/agent-expected-session.js";
import type { AgentRunRequest } from "../server-methods/agent-request-types.js";
import {
  resolveRequestedSessionAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
} from "../session-request-agent.js";
import { withGatewaySessionStoreTarget } from "../session-utils-store-lookup.js";
import { readGatewayDedupeEntry, resolveAgentDedupeKeys } from "./agent-dedupe.js";
import type { AgentTurnContext, AgentTurnIo, AgentTurnPrincipal } from "./types.js";

export type AgentRequestPreflight = NonNullable<
  Awaited<ReturnType<typeof prepareAgentRequestPreflight>>
>;

export async function prepareAgentRequestPreflight(params: {
  request: AgentRunRequest;
  context: AgentTurnContext;
  client: AgentTurnPrincipal | null;
  io: AgentTurnIo;
}) {
  const { request } = params;
  const rejectInvalidRequest = (message: string): undefined => {
    params.io.emitAcceptance([false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message)]);
    return undefined;
  };
  const cfg = params.context.getRuntimeConfig();
  // The declared mode is caller-chosen; only in-process or handshake-attested local backends qualify.
  const canUseInternalRuntimeHandoff =
    params.client?.connect?.client?.mode === GATEWAY_CLIENT_MODES.BACKEND &&
    (params.client.internal?.syntheticClient === true ||
      params.client.internal?.localBackendClient === true);
  const requestSessionKey = request.sessionKey?.trim();
  const parsedRequestSessionKey = requestSessionKey
    ? parseAgentSessionKey(requestSessionKey)
    : undefined;
  const preparingAgentId =
    parsedRequestSessionKey?.agentId ??
    normalizeOptionalString(request.agentId) ??
    tryResolveSessionCompatibilityOwnerAgentId(cfg, requestSessionKey);
  if (preparingAgentId) {
    await waitForAgentDatabaseWriteAdmission(preparingAgentId, {
      owner: params.context.resolveGatewayContext?.()?.agentDatabaseStartup,
    });
  }
  const bareSessionAgent =
    requestSessionKey && !parsedRequestSessionKey
      ? resolveRequestedSessionAgentId(cfg, requestSessionKey, request.agentId)
      : undefined;
  if (bareSessionAgent && !bareSessionAgent.ok) {
    params.io.emitAcceptance([false, undefined, bareSessionAgent.error]);
    return undefined;
  }
  const selectedAgentId =
    parsedRequestSessionKey?.agentId ??
    bareSessionAgent?.agentId ??
    normalizeOptionalString(request.agentId) ??
    tryResolveLegacyCompatibilityAgentId(cfg);
  const refusal = selectedAgentId ? readAgentDatabaseAdmissionRefusal(selectedAgentId) : undefined;
  if (refusal) {
    params.io.emitAcceptance([false, undefined, createAgentDatabaseAdmissionErrorShape(refusal)]);
    return undefined;
  }
  const collectorSession = findSwarmCollectorSession(requestSessionKey, selectedAgentId);
  let swarmExecutionLane: CommandLaneConfiguration | undefined;
  // Collector children always use subagent session keys, so ordinary traffic
  // must never pay the persisted-store read. The store fallback only covers a
  // freshly restarted gateway whose in-memory registry has not reloaded yet.
  const persistedCollectorSession =
    !collectorSession && requestSessionKey && isSubagentSessionKey(requestSessionKey)
      ? (
          await readSessionEntryReadOnlyInWorker({
            ...(selectedAgentId ? { agentId: selectedAgentId } : {}),
            storePath: resolveSessionStorePathCore(cfg.session?.store, {
              agentId: selectedAgentId,
            }),
            sessionKey: requestSessionKey,
          })
        )?.swarmCollector === true
      : false;
  if (
    collectorSession ||
    persistedCollectorSession ||
    request.swarmCollector === true ||
    request.swarmOutputSchema !== undefined
  ) {
    const schemaError = request.swarmOutputSchema
      ? validateStructuredOutputSchema(request.swarmOutputSchema)
      : undefined;
    if (request.swarmCollector !== true || schemaError) {
      return rejectInvalidRequest(
        schemaError ??
          (collectorSession || persistedCollectorSession
            ? COLLECTOR_CONTINUATION_REFUSAL
            : "swarm collector output schemas require swarmCollector=true"),
      );
    }
    const registeredCollector = findAuthorizedSwarmCollectorRequest({
      childSessionKey: request.sessionKey,
      childAgentId: selectedAgentId,
      idempotencyKey: request.idempotencyKey,
      outputSchema: request.swarmOutputSchema,
    });
    const collectorDedupe = readGatewayDedupeEntry({
      dedupe: params.context.dedupe,
      keys: resolveAgentDedupeKeys({ idempotencyKey: request.idempotencyKey }),
    });
    const swarmRequesterSessionKey =
      registeredCollector?.swarmRequesterSessionKey ?? registeredCollector?.requesterSessionKey;
    const swarmEnabled = resolveSwarmConfig(
      cfg,
      registeredCollector?.requesterAgentId ??
        (swarmRequesterSessionKey
          ? (parseAgentSessionKey(swarmRequesterSessionKey)?.agentId ?? selectedAgentId)
          : selectedAgentId),
    ).enabled;
    const pendingCollectorLaunch =
      registeredCollector?.swarmLaunchPending === true &&
      !registeredCollector.collectorCompletion &&
      typeof registeredCollector.execution.endedAt !== "number";
    if (
      (!swarmEnabled && !collectorDedupe) ||
      !canUseInternalRuntimeHandoff ||
      request.lane !== "subagent" ||
      !registeredCollector ||
      (!pendingCollectorLaunch && !collectorDedupe)
    ) {
      return rejectInvalidRequest(
        "swarm collector fields require an enabled, host-registered collector run",
      );
    }
    swarmExecutionLane = getSwarmRunExecutionLane(
      registeredCollector.schedulerSlotId ?? registeredCollector.runId,
    );
  }
  if (request.cwd && !path.isAbsolute(request.cwd)) {
    return rejectInvalidRequest("cwd must be absolute");
  }
  if (request.cwd && !normalizeOptionalString(params.client?.internal?.pluginRuntimeOwnerId)) {
    return rejectInvalidRequest("cwd is reserved for plugin-owned subagent runs");
  }
  const allowModelOverride =
    hasGatewayAdminScope(params.client) || params.client?.internal?.allowModelOverride === true;
  const expectedSessionResult = resolveExpectedExistingSessionConstraint({
    canUseInternalRuntimeHandoff,
    expectedExistingSessionId: request.expectedExistingSessionId,
    expectedExistingSessionLifecycleRevision: request.expectedExistingSessionLifecycleRevision,
    expectedExistingSessionContinuationChainId: readInProcessSessionRunContinuationChainId(request),
    internalRuntimeHandoffId: request.internalRuntimeHandoffId,
  });
  if (!expectedSessionResult.ok) {
    return rejectInvalidRequest(expectedSessionResult.error);
  }
  const requestedPromptPersistenceSuppression = request.suppressPromptPersistence === true;
  const requestedInternalSessionEffects = request.sessionEffects === "internal";
  const requestedModelOverride = Boolean(request.provider || request.model);
  const isOneShotModelRun = request.modelRun === true;
  const isRawModelRun = isOneShotModelRun || request.promptMode === "none";
  if (request.promptMode === "none" && !isOneShotModelRun) {
    return rejectInvalidRequest(
      'promptMode="none" requires modelRun=true so the run cannot mutate a durable session.',
    );
  }
  if (requestedModelOverride && !allowModelOverride) {
    return rejectInvalidRequest("provider/model overrides are not authorized for this caller.");
  }
  if (
    (requestedInternalSessionEffects || requestedPromptPersistenceSuppression) &&
    !canUseInternalRuntimeHandoff
  ) {
    return rejectInvalidRequest(
      "internal session-effect controls are reserved for backend callers.",
    );
  }
  const runId = request.idempotencyKey;
  const execApprovalFollowupApprovalId = parseExecApprovalFollowupApprovalId(runId);
  if (execApprovalFollowupApprovalId && !canUseInternalRuntimeHandoff) {
    return rejectInvalidRequest(
      "exec approval followup idempotency keys are reserved for backend callers.",
    );
  }
  // Continuation custody records a child run id before spawning and later matches
  // `subagent_runs.run_id` against it; a client-chosen run in this namespace could squat it.
  if (isContinuationReservedRunId(runId) && !canUseInternalRuntimeHandoff) {
    return rejectInvalidRequest("continuation run ids are reserved for backend callers.");
  }
  const inputProvenance = normalizeInputProvenance(request.inputProvenance);
  if (isProgressCardRefreshInputProvenance(inputProvenance) && !canUseInternalRuntimeHandoff) {
    return rejectInvalidRequest("Progress refresh input is reserved for progressCard.refresh.");
  }
  // Plugin tools read the starting run named on exec completion wakes; only the host stamps it.
  if (isExecCompletionInputProvenance(inputProvenance) && !canUseInternalRuntimeHandoff) {
    return rejectInvalidRequest("Exec completion input is reserved for background exec owners.");
  }
  // Restart input may wait for a surviving turn or a reconnecting node; only recovery stamps it.
  if (
    inputProvenance?.kind === "internal_system" &&
    inputProvenance.sourceTool === "restart" &&
    !canUseInternalRuntimeHandoff
  ) {
    return rejectInvalidRequest("Restart input is reserved for restart recovery.");
  }
  if (request.inputProvenance !== undefined) {
    // Loopback backend callers relay system and inter-session work. Locality alone does not
    // attest direct human input; only an in-process producer or admin can stamp that origin.
    const trustedSystemInput =
      canUseInternalRuntimeHandoff &&
      (params.client?.internal?.syntheticClient === true ||
        isHostGeneratedInputProvenance(inputProvenance));
    const error = gatewayInputOriginScopeError(
      params.client,
      trustedSystemInput,
      "system provenance",
    );
    if (error) {
      return rejectInvalidRequest(error);
    }
  }
  if (
    inputProvenance?.kind === "inter_session" &&
    (inputProvenance.sourceTool === "sessions_send" || inputProvenance.sourceRelation === "parent")
  ) {
    const sourceSessionKey = inputProvenance.sourceSessionKey;
    const sourceAgentId = parseAgentSessionKey(sourceSessionKey)?.agentId;
    const sourceTarget =
      sourceSessionKey && sourceAgentId
        ? await withGatewaySessionStoreTarget(
            { cfg, key: sourceSessionKey, agentId: sourceAgentId, projection: "full" },
            (target) => target,
          )
        : undefined;
    const sourceEntry = sourceTarget ? sourceTarget.store[sourceTarget.canonicalKey] : undefined;
    if (inputProvenance.sourceRelation === "parent") {
      const target =
        canUseInternalRuntimeHandoff && requestSessionKey && selectedAgentId
          ? await withGatewaySessionStoreTarget(
              { cfg, key: requestSessionKey, agentId: selectedAgentId, projection: "full" },
              (value) => value,
            )
          : undefined;
      if (
        !target ||
        !visibleParentInputProvenance(
          sourceTarget?.canonicalKey,
          target.canonicalKey,
          target.store[target.canonicalKey],
        ).sourceRelation
      ) {
        delete inputProvenance.sourceRelation;
      }
    }
    if (inputProvenance.sourceTool === "sessions_send") {
      let sourceIsSubagent = Boolean(
        sourceTarget && isSubagentSessionFromEntry(sourceTarget.canonicalKey, sourceEntry),
      );
      if (
        !sourceIsSubagent &&
        sourceTarget &&
        sourceEntry &&
        (sourceEntry.parentSessionKey || sourceEntry.spawnedBy)
      ) {
        const [sourceAcp] = await readAcpSessionMetaForEntries({
          entries: [
            {
              sessionKey: sourceTarget.canonicalKey,
              agentId: sourceTarget.agentId,
              entry: sourceEntry,
            },
          ],
          cfg,
        });
        sourceIsSubagent = isSubagentSessionFromEntry(
          sourceTarget.canonicalKey,
          sourceEntry,
          sourceAcp,
        );
      }
      if (sourceIsSubagent) {
        inputProvenance.sourceRole = "subagent";
      } else {
        delete inputProvenance.sourceRole;
      }
    }
  }
  const sessionEffects =
    isOneShotModelRun || requestedInternalSessionEffects ? "internal" : request.sessionEffects;
  const agentDedupeKeys = resolveAgentDedupeKeys({
    idempotencyKey: runId,
    execApprovalFollowupApprovalId,
  });
  // The public legacy wire tag retains noninteractive bootstrap behavior.
  const bootstrapContextRunKind: BootstrapContextRunKind | undefined =
    request.bootstrapContextRunKind === "heartbeat" ? "cron" : request.bootstrapContextRunKind;
  return {
    request,
    bootstrapContextRunKind,
    cfg,
    runId,
    allowModelOverride,
    canUseInternalRuntimeHandoff,
    expectedSession: expectedSessionResult.constraint,
    expectedExistingSessionId: expectedSessionResult.constraint?.sessionId,
    providerOverride: allowModelOverride ? request.provider : undefined,
    modelOverride: allowModelOverride ? request.model : undefined,
    execApprovalFollowupApprovalId,
    normalizedSpawned: normalizeSpawnedRunMetadata({
      groupId: request.groupId,
      groupChannel: request.groupChannel,
      groupSpace: request.groupSpace,
    }),
    inputProvenance,
    preserveUserFacingSessionModelState:
      canUseInternalRuntimeHandoff &&
      shouldPreserveUserFacingSessionStateForInputProvenance(inputProvenance),
    sessionEffects,
    suppressVisibleSessionEffects: sessionEffects === "internal",
    requestedPromptPersistenceSuppression,
    isOneShotModelRun,
    isRawModelRun,
    agentDedupeKeys,
    swarmExecutionLane,
  };
}

import crypto from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveCompletionRequesterContinuationChainId } from "../../../auto-reply/continuation/delegate-fold-payment.js";
import { resolveSpawnRecipientAuthorityBinding } from "../../../auto-reply/continuation/recipient-authority-binding.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { deriveGatewayOperatorAuthorityForDelegation } from "../../../gateway/operator-run-invocation.js";
import type { SubagentLifecycleHookRunner } from "../../../plugins/hooks.js";
import { isValidAgentId, normalizeAgentId } from "../../../routing/session-key.js";
import { waitForSessionParticipantRecording } from "../../../sessions/session-participant-recording.js";
import { listAgentIds } from "../../agent-scope-config.js";
import { resolveSessionAgentId } from "../../agent-scope.js";
import { reserveChildAdmissionSlot } from "../../child-admission.js";
import { summarizeSpawnError } from "../../spawn-pipeline.js";
import { createSpawnAdmission, resolveSpawnMode } from "../../spawn-plan.js";
import { validateName } from "../../worktrees/name.js";
import type { ContinuationSpawnParams } from "../announce/subagent-announce.runtime.js";
import { listAncestorSessionKeys } from "../registry/subagent-registry-read.js";
import { prepareSubagentSessionListReadCache } from "../registry/subagent-registry-state.js";
import { listSwarmRunsForGroup } from "../registry/subagent-registry.js";
import { resolveSwarmConfig } from "../swarm/swarm-config.js";
import { validateStructuredOutputSchema } from "../swarm/swarm-output-schema.js";
import { holdQueuedSwarmRun, reserveSwarmRun } from "../swarm/swarm-scheduler.js";
import { getSubagentDepthFromSessionStoreInWorker } from "./subagent-depth.js";
import { createSubagentSessionStore } from "./subagent-session-store.js";
import { resolveSubagentChildPlan } from "./subagent-spawn-child-plan.js";
import { resolveSubagentContextMode } from "./subagent-spawn-context.js";
import { resolveSubagentContinuationLaunchError } from "./subagent-spawn-continuation.js";
import {
  rejectSubagentSpawnRequest,
  type SpawnSubagentContext,
  type SpawnSubagentParams,
} from "./subagent-spawn-contract.js";
import { captureSubagentSpawnGatewayContext } from "./subagent-spawn-gateway.js";
import { resolveSubagentSpawnOwnership } from "./subagent-spawn-ownership.js";
import { resolveParticipationSpawnError } from "./subagent-spawn-participation.js";
import { resolveConfiguredSubagentRunTimeoutSeconds } from "./subagent-spawn-plan.js";
import {
  getGlobalHookRunner,
  getRuntimeConfig,
  hasInProcessGatewayContext,
  resolveGatewaySessionStoreTargetInWorker,
} from "./subagent-spawn.runtime.js";
import { normalizeSubagentTaskName } from "./subagent-task-name.js";

const BLIND_FORK_ERROR =
  'Blind spawns require context="isolated"; a forked transcript carries the requester conversation.';

export async function resolveSubagentSpawnRequest(
  params: SpawnSubagentParams & ContinuationSpawnParams,
  inputContext: SpawnSubagentContext,
) {
  const gateway = captureSubagentSpawnGatewayContext();
  if (gateway.operatorAuthority?.participationCeiling) {
    gateway.operatorAuthority = deriveGatewayOperatorAuthorityForDelegation(
      gateway.operatorAuthority,
      {
        permission: inputContext.sessionPermissionPolicy?.mode,
        execPolicy: inputContext.sessionPermissionPolicy?.execPolicy,
      },
    );
  }
  const ctx = inputContext;
  if (
    gateway.operatorAuthority?.participationCeiling &&
    (!ctx.assertActive || (!gateway.gatewayContextResolver && !hasInProcessGatewayContext()))
  ) {
    return rejectSubagentSpawnRequest(
      "forbidden",
      "Participating helpers require a current Gateway-local spawn invocation.",
    );
  }
  ctx.assertActive?.();
  // Continuation: refuse invalid or already-registered delegate launch ids after the Gateway
  // binding above is captured, before any spawn preparation or admission.
  const continuationLaunchError = await resolveSubagentContinuationLaunchError(params);
  if (continuationLaunchError) {
    return { ok: false as const, result: continuationLaunchError };
  }
  if (params.worktreeName !== undefined) {
    try {
      validateName(params.worktreeName);
    } catch (error) {
      return rejectSubagentSpawnRequest("error", summarizeSpawnError(error));
    }
  }
  const requestedAgentId = params.agentId?.trim();
  const taskNameResult = normalizeSubagentTaskName(params.taskName);
  if (taskNameResult.error) {
    return rejectSubagentSpawnRequest("error", taskNameResult.error);
  }
  const taskName = taskNameResult.taskName;

  // Reject malformed agentId before normalizeAgentId can mangle it.
  // Without this gate, error-message strings like "Agent not found: xyz" pass
  // through normalizeAgentId and become "agent-not-found--xyz", which later
  // creates ghost workspace directories and triggers cascading cron loops.
  if (requestedAgentId && !isValidAgentId(requestedAgentId)) {
    return rejectSubagentSpawnRequest(
      "error",
      `Invalid agentId "${requestedAgentId}". Agent IDs must match [a-z0-9][a-z0-9_-]{0,63}.`,
    );
  }
  const requestThreadBinding = params.thread === true;
  const spawnMode = resolveSpawnMode({
    requestedMode: params.mode,
    threadRequested: requestThreadBinding,
  });
  if (
    params.completionTarget === "parent" &&
    (params.collect ||
      requestThreadBinding ||
      spawnMode !== "run" ||
      params.expectsCompletionMessage === false)
  ) {
    return rejectSubagentSpawnRequest(
      "error",
      'sessions_spawn completionTarget="parent" requires mode="run", thread=false, collect=false, and completion notifications enabled.',
    );
  }
  if (params.collect && (requestThreadBinding || spawnMode === "session")) {
    return rejectSubagentSpawnRequest(
      "error",
      "sessions_spawn collect=true requires mode=run and thread=false.",
    );
  }
  if (spawnMode === "session" && !requestThreadBinding) {
    return rejectSubagentSpawnRequest(
      "error",
      'sessions_spawn(mode="session") requires thread=true so the subagent can stay bound to a channel thread. ' +
        'Retry with { mode: "session", thread: true } on a channel that supports threads, or use mode="run" for one-shot work.',
    );
  }
  const cleanup: "delete" | "keep" =
    spawnMode !== "session" && params.cleanup === "delete" ? "delete" : "keep";
  const expectsCompletionMessage = !params.collect && params.expectsCompletionMessage !== false;
  const hookRunner: SubagentLifecycleHookRunner | null = getGlobalHookRunner();
  const cfg = getRuntimeConfig();

  const runTimeoutSeconds = resolveConfiguredSubagentRunTimeoutSeconds({
    cfg,
    runTimeoutSeconds: params.runTimeoutSeconds,
  });
  const contextMode = resolveSubagentContextMode({
    requestedContext: params.context,
    threadRequested: requestThreadBinding,
    cfg,
    requester: {
      channel: ctx.agentChannel,
      accountId: ctx.agentAccountId,
    },
  });
  if (params.blind === true && contextMode === "fork") {
    return rejectSubagentSpawnRequest("error", BLIND_FORK_ERROR);
  }
  const ownership = resolveSubagentSpawnOwnership({
    cfg,
    agentSessionKey: ctx.agentSessionKey,
    completionOwnerKey: ctx.completionOwnerKey,
  });
  const requesterInternalKey = ownership.controllerSessionKey;

  // Capture the requester window before launch; a reset must not move child
  // progress receipts or private results to a replacement session at the same key.
  const captureRequester = async () => {
    try {
      const requesterAgentId = resolveSessionAgentId({
        config: cfg,
        sessionKey: requesterInternalKey,
        agentId: ctx.requesterAgentIdOverride,
      });
      await waitForSessionParticipantRecording({
        agentId: requesterAgentId,
        sessionKey: requesterInternalKey,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: requesterAgentId }),
      });
      const target = await resolveGatewaySessionStoreTargetInWorker({
        cfg,
        key: ownership.completionRequesterSessionKey,
        agentId: ctx.requesterAgentIdOverride,
        assertActive: ctx.assertActive,
        projection:
          requesterInternalKey === ownership.completionRequesterSessionKey ? "full" : "list",
      });
      const completionEntry = target.store[target.canonicalKey];
      // Proxied completion never supplies the controller's isolation or preferences.
      const requesterTarget =
        requesterInternalKey === ownership.completionRequesterSessionKey
          ? target
          : await resolveGatewaySessionStoreTargetInWorker({
              cfg,
              key: requesterInternalKey,
              agentId: ctx.requesterAgentIdOverride,
              assertActive: ctx.assertActive,
              projection: "full",
            });
      ctx.assertActive?.();
      if (params.completionTarget === "parent" && !completionEntry?.sessionId) {
        return rejectSubagentSpawnRequest(
          "error",
          "Private completion requires an existing requester session. Retry from an active session.",
        );
      }
      const requesterEntry = requesterTarget.store[requesterTarget.canonicalKey];
      // Children of a blind requester stay blind, so they cannot fork its transcript either.
      if (contextMode === "fork" && requesterEntry?.blindPrompt) {
        return rejectSubagentSpawnRequest("error", BLIND_FORK_ERROR);
      }
      return {
        ok: true as const,
        requesterTarget,
        requesterEntry,
        completionRequesterSessionId: completionEntry?.sessionId,
        completionRequesterLifecycleRevision: completionEntry?.lifecycleRevision,
        completionRequesterContinuationChainId: resolveCompletionRequesterContinuationChainId(
          completionEntry,
          ownership.completionRequesterSessionKey === requesterInternalKey
            ? ctx.plannedRequesterChainId
            : undefined,
        ),
      };
    } catch (error) {
      return rejectSubagentSpawnRequest(
        "error",
        `sessions_spawn could not read the requester session: ${summarizeSpawnError(error)}`,
      );
    }
  };
  const earlyRequester =
    !params.collect || gateway.operatorAuthority?.participationCeiling
      ? await captureRequester()
      : undefined;
  if (earlyRequester && !earlyRequester.ok) {
    return earlyRequester;
  }

  const requesterAgentId = resolveSessionAgentId({
    config: cfg,
    sessionKey: requesterInternalKey,
    agentId: ctx.requesterAgentIdOverride,
  });
  const swarmConfig = resolveSwarmConfig(cfg, requesterAgentId);
  const hasSwarmParams =
    params.collect !== undefined ||
    params.outputSchema !== undefined ||
    params.fastMode !== undefined ||
    params.groupId !== undefined;
  if (hasSwarmParams && !swarmConfig.enabled) {
    return rejectSubagentSpawnRequest(
      "forbidden",
      "sessions_spawn swarm parameters require tools.swarm.enabled=true.",
    );
  }
  if (params.outputSchema && !params.collect) {
    return rejectSubagentSpawnRequest(
      "error",
      "sessions_spawn outputSchema requires collect=true.",
    );
  }
  if (params.groupId !== undefined && !params.collect) {
    return rejectSubagentSpawnRequest("error", "sessions_spawn groupId requires collect=true.");
  }
  if (params.outputSchema) {
    const schemaError = validateStructuredOutputSchema(params.outputSchema);
    if (schemaError) {
      return rejectSubagentSpawnRequest("error", schemaError);
    }
  }

  const usingDefaultAgentId =
    params.collect === true && !requestedAgentId && Boolean(swarmConfig.defaultAgentId);
  const effectiveRequestedAgentId = usingDefaultAgentId
    ? swarmConfig.defaultAgentId
    : requestedAgentId;
  if (usingDefaultAgentId && !isValidAgentId(effectiveRequestedAgentId)) {
    return rejectSubagentSpawnRequest(
      "error",
      `tools.swarm.defaultAgentId contains invalid agentId "${effectiveRequestedAgentId}".`,
    );
  }
  const targetAgentId = effectiveRequestedAgentId
    ? normalizeAgentId(effectiveRequestedAgentId)
    : requesterAgentId;
  const participationError = resolveParticipationSpawnError(
    { ...params, agentId: targetAgentId },
    ctx,
    requesterAgentId,
  );
  if (participationError) {
    return rejectSubagentSpawnRequest("forbidden", participationError);
  }
  // Participant runtime selection must finish before either admission owner reserves work.
  const participationChildPlan =
    gateway.operatorAuthority?.participationCeiling && earlyRequester
      ? await resolveSubagentChildPlan({
          request: { ...params, context: contextMode },
          ctx,
          operatorAuthority: gateway.operatorAuthority,
          cfg,
          requesterInternalKey,
          requesterAgentId,
          targetAgentId,
          requesterEntry: earlyRequester.requesterEntry,
          sandboxMode: params.sandbox === "require" ? "require" : "inherit",
          swarmEnabled: swarmConfig.enabled,
          requesterSandboxed: ctx.sandboxed,
          spawnedBy: {
            profileId: gateway.creatorProfileId,
            operatorAuthority: gateway.operatorAuthority,
          },
        })
      : undefined;
  if (participationChildPlan && !participationChildPlan.ok) {
    return participationChildPlan;
  }
  const configuredAgentIds = listAgentIds(cfg);
  const explicitSwarmGroupId = normalizeOptionalString(params.groupId);
  const requesterRunId = normalizeOptionalString(ctx.requesterRunId);
  const swarmGroupId = params.collect
    ? (explicitSwarmGroupId ??
      (requesterRunId ? `swarm:${requesterInternalKey}:${requesterRunId}` : undefined))
    : undefined;
  const swarmSchedulerGroupKey = swarmGroupId
    ? JSON.stringify([requesterAgentId, requesterInternalKey, swarmGroupId])
    : undefined;
  try {
    ctx.assertActive?.();
    await prepareSubagentSessionListReadCache();
    ctx.assertActive?.();
  } catch (error) {
    return rejectSubagentSpawnRequest(
      "error",
      `sessions_spawn could not read the requester session: ${summarizeSpawnError(error)}`,
    );
  }
  if (params.collect && !swarmGroupId) {
    return rejectSubagentSpawnRequest(
      "error",
      "sessions_spawn collect=true requires a requesting run id when groupId is omitted.",
    );
  }
  const swarmLaunchReplayKey = normalizeOptionalString(params.swarmLaunchReplayKey);
  // Registry and Gateway identities are global, while host replay keys are requester-scoped.
  const childIdem = swarmLaunchReplayKey
    ? `swarm_${crypto
        .createHash("sha256")
        .update(JSON.stringify([requesterInternalKey, swarmLaunchReplayKey]))
        .digest("hex")
        .slice(0, 32)}`
    : crypto.randomUUID();
  let reservationPending = false;
  let soleImplicitMember = false;
  if (params.collect && swarmGroupId && swarmSchedulerGroupKey) {
    const groupRuns = listSwarmRunsForGroup(swarmGroupId, requesterInternalKey, requesterAgentId);
    soleImplicitMember = !explicitSwarmGroupId && !swarmLaunchReplayKey && groupRuns.length === 0;
    try {
      if (
        !reserveSwarmRun({
          groupId: swarmSchedulerGroupKey,
          runId: childIdem,
          maxConcurrent: swarmConfig.maxConcurrent,
          activeRunIds: groupRuns
            .filter(
              (entry) =>
                entry.execution.status === "running" || entry.execution.status === "interrupted",
            )
            .map((entry) => entry.schedulerSlotId ?? entry.runId),
        })
      ) {
        return rejectSubagentSpawnRequest(
          "error",
          "sessions_spawn could not reserve swarm FIFO order.",
        );
      }
      reservationPending = true;
    } finally {
      if (!reservationPending) {
        // Rejected reservations can still reconcile existing lane state.
        ctx.onSpawnEffectsStart?.();
      }
    }
  }
  // Reserve before independent depth and requester reads can finish out of order.
  // Hand this exact hold to the spawn owner; failed reads must unblock the lane.
  const reservation = reservationPending ? holdQueuedSwarmRun(childIdem) : undefined;
  let prepared = false;
  try {
    const result = await (async () => {
      const callerDepth = await getSubagentDepthFromSessionStoreInWorker(requesterInternalKey, {
        cfg,
        agentId: requesterAgentId,
        store: earlyRequester?.requesterEntry
          ? createSubagentSessionStore(
              earlyRequester.requesterTarget.readSource?.path ??
                earlyRequester.requesterTarget.storePath,
              requesterAgentId,
              { sessionKey: requesterInternalKey, entry: earlyRequester.requesterEntry },
            )
          : undefined,
      });
      const resolveAdmission = createSpawnAdmission({
        cfg,
        callerDepth,
        inheritedToolPolicySource: ctx.inheritedToolPolicySource,
        requesterSessionKey: requesterInternalKey,
        requesterAgentId,
        targetAgentId,
        requestedAgentId: effectiveRequestedAgentId,
        configuredAgentIds,
        readCollector: params.collect
          ? () => {
              const runs = swarmGroupId
                ? listSwarmRunsForGroup(swarmGroupId, requesterInternalKey, requesterAgentId)
                : [];
              return {
                liveChildren: runs.filter((entry) => !entry.collectorCompletion).length,
                totalChildren: runs.length,
                maxChildrenPerGroup: swarmConfig.maxChildrenPerGroup,
                maxTotalPerGroup: swarmConfig.maxTotalPerGroup,
              };
            }
          : undefined,
      });
      const admissionReservation = params.collect
        ? undefined
        : reserveChildAdmissionSlot({
            controllerSessionKey: ownership.controllerSessionKey,
            resolveAdmission,
          });
      const admission = admissionReservation ?? resolveAdmission();
      if (admissionReservation?.ok) {
        ctx.onSpawnEffectsStart?.();
      }
      if (!admission.ok) {
        return rejectSubagentSpawnRequest(
          "forbidden",
          usingDefaultAgentId && !admission.governingCap?.startsWith("tools.swarm.")
            ? `tools.swarm.defaultAgentId is unavailable: ${admission.error}`
            : admission.error,
        );
      }
      // Tree membership is an admission fact. Freeze it before async spawn work can
      // retire registry ancestry and strand a completed grandchild.
      const continuationTargetSessionKeys =
        params.continuationFanoutMode === "tree"
          ? listAncestorSessionKeys(ownership.completionRequesterSessionKey)
          : params.continuationTargetSessionKeys;
      const continuationRecipientAuthorityBinding = await resolveSpawnRecipientAuthorityBinding({
        binding: params.continuationRecipientAuthorityBinding,
        requesterSessionKey: ownership.completionRequesterSessionKey,
        targetSessionKey: params.continuationTargetSessionKey,
        targetSessionKeys: params.continuationTargetSessionKeys,
        fanoutMode: params.continuationFanoutMode,
        treeSessionKeys: continuationTargetSessionKeys,
      });
      const childDepth = admission.childSessionPatch?.spawnDepth ?? 1;
      const maxSpawnDepth = admission.maxSpawnDepth ?? childDepth;
      const requester = earlyRequester ?? (await captureRequester());
      if (!requester.ok) {
        return requester;
      }
      return {
        ok: true as const,
        resolved: {
          gateway,
          taskName,
          spawnMode,
          cleanup,
          expectsCompletionMessage,
          completionRequesterSessionId: requester.completionRequesterSessionId,
          completionRequesterLifecycleRevision: requester.completionRequesterLifecycleRevision,
          completionRequesterContinuationChainId: requester.completionRequesterContinuationChainId,
          hookRunner,
          cfg,
          runTimeoutSeconds,
          contextMode,
          requesterInternalKey,
          ownership,
          requesterEntry: requester.requesterEntry,
          requesterTarget: requester.requesterTarget,
          participationChildPlan,
          // Descendants of a blind requester stay blind; their prompts would otherwise name the route.
          blind: params.blind === true || requester.requesterEntry?.blindPrompt === true,
          requesterAgentId,
          targetAgentId,
          swarmConfig,
          swarmGroupId,
          swarmSchedulerGroupKey,
          swarmLaunchReplayKey,
          soleImplicitMember,
          reservationPending,
          swarmReservation: reservation,
          resolveAdmission,
          admission,
          admissionReservation: admissionReservation?.ok ? admissionReservation : undefined,
          childDepth,
          maxSpawnDepth,
          continuationTargetSessionKeys,
          continuationRecipientAuthorityBinding,
          childIdem,
        },
      };
    })().finally(() => {
      // Preparation may reject after reserving. Report those effects, but successful
      // requester capture must precede callbacks that can rotate its incarnation.
      if (reservationPending) {
        ctx.onSpawnEffectsStart?.();
      }
    });
    prepared = result.ok;
    return result;
  } finally {
    if (!prepared) {
      reservation?.withdraw();
      await reservation?.release();
    }
  }
}

import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { normalizeSubagentRunState } from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_ERROR } from "./subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function createFailedQueuedRun(
  current: SubagentRunRecord,
  error: string,
  endedAt?: number,
  ownedSession = true,
): SubagentRunRecord {
  const finishedAt = endedAt ?? Date.now();
  return {
    ...current,
    endedReason: SUBAGENT_ENDED_REASON_ERROR,
    execution: {
      ...current.execution,
      status: "terminal",
      endedAt: finishedAt,
      outcome: { status: "error", error, endedAt: finishedAt },
      ...(!ownedSession ? { suppressSessionEffects: true } : {}),
    },
    collectorLaunchCleanupPending: true,
    completion: { required: false, resultText: error, capturedAt: finishedAt },
  };
}

export type RegisterSubagentRunParams = {
  runId: string;
  startedByPluginId?: string;
  requesterTurnRunId?: string;
  launchOrigin?: SubagentRunRecord["launchOrigin"];
  restrictedLaunchOrigin?: SubagentRunRecord["restrictedLaunchOrigin"];
  nativePluginOwner?: SubagentRunRecord["nativePluginOwner"];
  requiresCompletionAuthority?: SubagentRunRecord["requiresCompletionAuthority"];
  subagentProfile?: SubagentRunRecord["subagentProfile"];
  childSessionKey: string;
  childAgentId: string;
  sessionEntry?: SubagentRunRecord["childSessionIdentity"];
  controllerSessionKey?: string;
  requesterSessionKey: string;
  requesterOrigin?: SubagentRunRecord["requesterOrigin"];
  progressOrigin?: SubagentRunRecord["progressOrigin"];
  requesterDisplayKey: string;
  task: string;
  taskName?: string;
  requesterAgentId?: string;
  cleanup: "delete" | "keep";
  label?: string;
  model?: string;
  agentDir?: string;
  workspaceDir?: string;
  runTimeoutSeconds?: number;
  expectsCompletionMessage?: boolean;
  completionTarget?: "parent";
  completionRequesterSessionId?: string;
  completionRequesterLifecycleRevision?: string;
  spawnMode?: "run" | "session";
  attachmentId?: string;
  retainAttachmentsOnKeep?: boolean;
  collect?: boolean;
  swarmRequesterSessionKey?: string;
  swarmLaunchIdempotencyKey?: string;
  swarmLaunchReplayKey?: string;
  swarmLaunchRequestFingerprint?: string;
  groupId?: string;
  outputSchema?: Record<string, unknown>;
  queued?: boolean;
  gatewayContextResolver?: GatewayContextResolver;
};

export function createSubagentRegistrationRecord(
  registerParams: RegisterSubagentRunParams,
  prepared: {
    now: number;
    generation: number;
    lifecycleGeneration: string;
    childAgentId: string;
    requesterAgentId?: string;
    requesterOrigin?: SubagentRunRecord["requesterOrigin"];
    swarmWaitOwnerSessionKeys?: string[];
  },
): SubagentRunRecord {
  const { now, generation, requesterOrigin } = prepared;
  const { startedByPluginId } = registerParams;
  const runId = registerParams.runId.trim();
  const requesterSessionKey = registerParams.requesterSessionKey.trim();
  const requesterTurnRunId = registerParams.requesterTurnRunId?.trim();
  const controllerSessionKey = registerParams.controllerSessionKey?.trim() || requesterSessionKey;
  const queued = registerParams.queued === true;
  return normalizeSubagentRunState({
    runId,
    taskRunId: runId,
    requiresCompletionAuthority: registerParams.requiresCompletionAuthority,
    ...(requesterTurnRunId ? { requesterTurnRunId } : {}),
    ...(registerParams.launchOrigin ? { launchOrigin: registerParams.launchOrigin } : {}),
    ...(registerParams.restrictedLaunchOrigin !== undefined
      ? { restrictedLaunchOrigin: registerParams.restrictedLaunchOrigin }
      : {}),
    ...(registerParams.nativePluginOwner
      ? { nativePluginOwner: { ...registerParams.nativePluginOwner } }
      : {}),
    ...(registerParams.subagentProfile
      ? { subagentProfile: { ...registerParams.subagentProfile } }
      : {}),
    childSessionKey: registerParams.childSessionKey.trim(),
    childAgentId: prepared.childAgentId,
    childSessionIdentity: registerParams.sessionEntry
      ? {
          sessionId: registerParams.sessionEntry.sessionId,
          lifecycleRevision: registerParams.sessionEntry.lifecycleRevision,
        }
      : undefined,
    controllerSessionKey,
    requesterSessionKey,
    requesterOrigin,
    progressOrigin: registerParams.progressOrigin,
    requesterDisplayKey: registerParams.requesterDisplayKey,
    requesterAgentId: prepared.requesterAgentId,
    task: registerParams.task,
    taskName: registerParams.taskName,
    cleanup: registerParams.cleanup,
    expectsCompletionMessage: registerParams.expectsCompletionMessage,
    completionTarget: registerParams.completionTarget,
    completionRequesterSessionId: registerParams.completionRequesterSessionId,
    completionRequesterLifecycleRevision: registerParams.completionRequesterLifecycleRevision,
    spawnMode: registerParams.spawnMode === "session" ? "session" : "run",
    label: registerParams.label,
    model: registerParams.model,
    agentDir: registerParams.agentDir,
    workspaceDir: registerParams.workspaceDir,
    runTimeoutSeconds: registerParams.runTimeoutSeconds ?? 0,
    collect: registerParams.collect,
    swarmRequesterSessionKey: registerParams.swarmRequesterSessionKey,
    swarmWaitOwnerSessionKeys: prepared.swarmWaitOwnerSessionKeys,
    swarmRunId: registerParams.collect ? runId : undefined,
    schedulerSlotId: registerParams.collect ? runId : undefined,
    swarmLaunchIdempotencyKey: registerParams.swarmLaunchIdempotencyKey,
    swarmLaunchReplayKey: registerParams.swarmLaunchReplayKey,
    swarmLaunchRequestFingerprint: registerParams.swarmLaunchRequestFingerprint,
    swarmLaunchPending: registerParams.collect === true,
    groupId: registerParams.groupId,
    outputSchema: registerParams.outputSchema,
    generation,
    createdAt: now,
    execution: {
      status: queued ? "queued" : "running",
      ...(startedByPluginId ? { startedByPluginId } : {}),
      startedAt: queued ? undefined : now,
      lifecycleGeneration: prepared.lifecycleGeneration,
    },
    completion: {
      required: registerParams.expectsCompletionMessage === true,
    },
    delivery: {
      status: registerParams.expectsCompletionMessage === false ? "not_required" : "pending",
    },
    sessionStartedAt: queued ? undefined : now,
    accumulatedRuntimeMs: 0,
    cleanupHandled: false,
    attachmentId: registerParams.attachmentId,
    retainAttachmentsOnKeep: registerParams.retainAttachmentsOnKeep,
  });
}

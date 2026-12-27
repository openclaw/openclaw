import { clearNoticeRefusal } from "./notice-refusal.js";
import type { CronJob, CronStoredJob } from "./types.js";

export function toPublicCronJob(job: CronStoredJob): CronJob {
  const {
    openClawIdSuspension: _openClawIdSuspension,
    requiresOperatorSource,
    pluginCommand: _pluginCommand,
    operatorSource,
    inferenceBinding: _inferenceBinding,
    systemEventAccount: _systemEventAccount,
    ownerTransferPending: _ownerTransferPending,
    useTransferredOwnerAccount: _useTransferredOwnerAccount,
    sourceConversation: _sourceConversation,
    streamSandbox: _streamSandbox,
    streamOperatorSource: _streamOperatorSource,
    skillLibrarySelections: _skillLibrarySelections,
    skillReferenceSemantics: _skillReferenceSemantics,
    createdActor: _createdActor,
    toolsAllowProvenance: _toolsAllowProvenance,
    toolsAllowExecTarget: _toolsAllowExecTarget,
    toolsAllowExecTargetRequirement: _toolsAllowExecTargetRequirement,
    runtimeAuthority: _runtimeAuthority,
    runtimeAuthorityRecoveryRequired: _runtimeAuthorityRecoveryRequired,
    ...publicJob
  } = job;
  const state = { ...job.state };
  if (state.admissionDeferred?.attempts === 0) {
    delete state.admissionDeferred;
  } else if (state.admissionDeferred) {
    state.admissionDeferred = { ...state.admissionDeferred };
    delete state.admissionDeferred.activeHoursEligibleAtMs;
  }
  delete state.pluginCommandRuns;
  delete state.pluginCommandBinding;
  delete state.queuedAtMs;
  delete state.runningReceiptId;
  delete state.conditionCheckReceiptId;
  delete state.runSlotWaitReceiptId;
  delete state.runSlotWaitProvider;
  delete state.extraRunSlotReceiptId;
  delete state.startupCatchupAtMs;
  delete state.restartRetryConsumed;
  delete state.restartResume;
  clearNoticeRefusal(state);
  delete state.pacedNextRunAtMs;
  delete state.forcePreservedNextRunAtMs;
  delete state.unreadNoticeThroughMs;
  delete state.exposedNoticeThroughMs;
  delete state.runningScheduleChangeId;
  delete state.failureAlertIncident;
  delete state.checkFailures;
  delete state.lastFailureNotificationId;
  return {
    ...publicJob,
    state,
    ...(job.schedule.kind === "stream"
      ? { streamExecutionHost: job.streamSandbox ? ("sandbox" as const) : ("gateway" as const) }
      : {}),
    ...(job.pluginCommand
      ? {
          payloadSource: {
            kind: "pluginCommand" as const,
            pluginId: job.pluginCommand.pluginId,
            command: job.pluginCommand.command,
          },
        }
      : requiresOperatorSource
        ? {
            payloadSource: {
              kind: "scriptCopy" as const,
              runAsProfileId: operatorSource?.source.snapshot.profileId,
            },
          }
        : {}),
  };
}

export function stripSkillReferenceSemantics<T>(result: T): T {
  if (!result || typeof result !== "object") {
    return result;
  }
  const projected = { ...(result as Record<string, unknown>) };
  delete projected.skillReferenceSemantics;
  const nested = projected.job;
  if (nested && typeof nested === "object") {
    projected.job = stripSkillReferenceSemantics(nested);
  }
  return projected as T;
}

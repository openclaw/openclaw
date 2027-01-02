import { resolveCronJobConfigRevision } from "./config-revision.js";
import { toPublicCronJob } from "./public-job.js";
import { type CronCreatorChannelCheck, cronJobNeedsCreatorReauthorization } from "./tools-allow.js";
import type { CronDeliveryPreview, CronJob, CronToolsAllowProvenance } from "./types.js";

export function cronScratchReadView(
  scratch: { content: string; revision: number; updatedAtMs: number } | undefined,
) {
  if (!scratch) {
    return null;
  }
  return {
    content: scratch.content,
    revision: scratch.revision,
    updatedAtMs: scratch.updatedAtMs,
  };
}

export function cronAddResultReadView(params: {
  result: CronJob | { created: boolean; updated?: boolean; job: CronJob };
  deliveryPreview: CronDeliveryPreview;
  confirmedChannels?: CronCreatorChannelCheck;
}) {
  const job = "job" in params.result ? params.result.job : params.result;
  if ("job" in params.result) {
    return {
      created: params.result.created,
      ...(params.result.updated === undefined ? {} : { updated: params.result.updated }),
      job: cronJobReadView(job, params.confirmedChannels),
      deliveryPreview: params.deliveryPreview,
    };
  }
  return {
    ...cronJobReadView(job, params.confirmedChannels),
    deliveryPreview: params.deliveryPreview,
  };
}

export function cronJobReadView(
  job: CronJob & { toolsAllowProvenance?: CronToolsAllowProvenance },
  confirmedChannels?: CronCreatorChannelCheck,
) {
  const publicJob = toPublicCronJob(job);
  return {
    ...publicJob,
    configRevision: resolveCronJobConfigRevision(job),
    reauthorizationRequired: cronJobNeedsCreatorReauthorization({ job, confirmedChannels }),
    nextRunAtMs: job.state.nextRunAtMs,
    lastRunAtMs: job.state.lastRunAtMs,
    lastRunStatus: job.state.lastRunStatus ?? job.state.lastStatus,
    lastRunError: job.state.lastError,
    lastDelivered: job.state.lastDelivered,
    lastDeliveryStatus: job.state.lastDeliveryStatus,
    lastDeliveryError: job.state.lastDeliveryError,
    deliverySuppressionReason: job.state.deliverySuppressionReason,
    lastFailureNotificationDelivered: job.state.lastFailureNotificationDelivered,
    lastFailureNotificationDeliveryStatus: job.state.lastFailureNotificationDeliveryStatus,
    lastFailureNotificationDeliveryError: job.state.lastFailureNotificationDeliveryError,
  };
}

export function cronJobDefinitionFromReadView(
  view: Partial<ReturnType<typeof cronJobReadView>> & {
    effectiveAgentId?: string | null;
    canManage?: boolean;
    canMakeStandalone?: true;
    canAcceptTransfer?: boolean;
    transferBlockedBySuspension?: true;
  },
) {
  const {
    effectiveAgentId: _effectiveAgentId,
    canManage: _canManage,
    canMakeStandalone: _canMakeStandalone,
    canAcceptTransfer: _canAcceptTransfer,
    transferBlockedBySuspension: _transferBlockedBySuspension,
    configRevision: _configRevision,
    reauthorizationRequired: _reauthorizationRequired,
    streamExecutionHost: _streamExecutionHost,
    payloadSource: _payloadSource,
    nextRunAtMs: _nextRunAtMs,
    lastRunAtMs: _lastRunAtMs,
    lastRunStatus: _lastRunStatus,
    lastRunError: _lastRunError,
    lastDelivered: _lastDelivered,
    lastDeliveryStatus: _lastDeliveryStatus,
    lastDeliveryError: _lastDeliveryError,
    deliverySuppressionReason: _deliverySuppressionReason,
    lastFailureNotificationDelivered: _lastFailureNotificationDelivered,
    lastFailureNotificationDeliveryStatus: _lastFailureNotificationDeliveryStatus,
    lastFailureNotificationDeliveryError: _lastFailureNotificationDeliveryError,
    ...definition
  } = view;
  return definition;
}

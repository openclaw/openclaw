import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import type { CronCompactJob } from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import { cronJobReadView } from "../../cron/job-read-view.js";
import { toPublicCronJob } from "../../cron/public-job.js";
import type { CronServiceContract } from "../../cron/service-contract.js";
import type { CronListPageResult } from "../../cron/service/list-page-types.js";
import {
  type CronCreatorChannelCheck,
  cronJobNeedsCreatorReauthorization,
} from "../../cron/tools-allow.js";
import type { CronJob } from "../../cron/types.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import { registerSerializedJsonArray } from "../serialized-json.js";

type Page = { key: string; jobs: ReturnType<typeof prepareJobs> };
type Projections = {
  defaultAgentId: string | undefined;
  rows: WeakMap<
    CronJob,
    {
      confirmed: boolean;
      compact?: ReturnType<typeof prepareJob>;
      full?: ReturnType<typeof prepareJob>;
    }
  >;
  compact?: Page;
  full?: Page;
};
const projections = new WeakMap<CronServiceContract, Projections>();

export function projectCronListPage(
  owner: CronServiceContract,
  { confirmedChannels, selectedJobIds: _selectedJobIds, ...page }: CronListPageResult,
  compact: boolean,
) {
  const defaultAgentId = owner.getDefaultAgentId();
  const key = JSON.stringify([page.snapshotRevision, page.offset, page.limit]);
  const mode = compact ? "compact" : "full";
  let cached = projections.get(owner);
  if (!cached || cached.defaultAgentId !== defaultAgentId) {
    cached = { defaultAgentId, rows: new WeakMap() };
    projections.set(owner, cached);
  }
  if (cached[mode]?.key !== key) {
    cached[mode] = { key, jobs: prepareJobs(page.jobs, cached, compact, confirmedChannels) };
  }
  return { ...page, jobs: cached[mode].jobs };
}

function prepareJobs(
  jobs: CronJob[],
  cached: Projections,
  compact: boolean,
  confirmedChannels?: ReadonlyMap<string, CronCreatorChannelCheck>,
) {
  const mode = compact ? "compact" : "full";
  const rows = jobs.map((job) => {
    const check = confirmedChannels?.get(job.id);
    const confirmed = check !== undefined;
    let prepared = cached.rows.get(job);
    if (prepared?.confirmed !== confirmed) {
      prepared = { confirmed };
      cached.rows.set(job, prepared);
    }
    return (prepared[mode] ??= prepareJob(job, cached.defaultAgentId, compact, check));
  });
  return registerSerializedJsonArray(
    Object.freeze(rows.map(({ row }) => row)),
    rows.map(({ json }) => json),
  );
}

function prepareJob(
  job: CronJob,
  defaultAgentId: string | undefined,
  compact: boolean,
  confirmedChannels?: CronCreatorChannelCheck,
) {
  const row = freezeTrustedJsonSnapshot({
    ...(compact
      ? compactCronListJob(toPublicCronJob(job))
      : cronJobReadView(job, confirmedChannels)),
    effectiveAgentId: tryResolveCronJobEffectiveAgentId(job, defaultAgentId) ?? null,
    ...(compact && cronJobNeedsCreatorReauthorization({ job, confirmedChannels })
      ? { reauthorizationRequired: true }
      : {}),
  });
  return { row, json: JSON.stringify(row) };
}

function compactCronListJob(job: CronJob): CronCompactJob {
  const compact: CronCompactJob = {
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    updatedAtMs: job.updatedAtMs,
    declarationKey: job.declarationKey || undefined,
    displayName: job.displayName || undefined,
    ...(job.cyberAccessProgram !== undefined ? { cyberAccessProgram: job.cyberAccessProgram } : {}),
    owner: job.owner,
    enabled: job.enabled,
    nextRunAt: timestampMsToIsoString(job.state.nextRunAtMs) ?? null,
    nextRunAtMs: job.state.nextRunAtMs ?? null,
    scheduleKind: job.schedule.kind,
    ...(job.streamExecutionHost ? { streamExecutionHost: job.streamExecutionHost } : {}),
    ...(job.schedule.kind === "at" || job.schedule.kind === "every" || job.schedule.kind === "cron"
      ? { schedule: job.schedule }
      : {}),
    trigger: job.trigger ? true : undefined,
    lastRunAt: timestampMsToIsoString(job.state.lastRunAtMs) ?? null,
    lastRunAtMs: job.state.lastRunAtMs ?? null,
    lastDurationMs: job.state.lastDurationMs,
    lastTriggerEvalAtMs: job.state.lastTriggerEvalAtMs,
    lastMeaningfulResult: job.state.lastMeaningfulResult,
    review: job.state.review,
    lastRunStatus: job.state.lastRunStatus ?? job.state.lastStatus ?? null,
    lastRunError: job.state.lastError ?? null,
    lifetime: job.lifetime,
    ...(job.outliveConversation ? { outliveConversation: true } : {}),
    retiredAtMs: job.state.retiredAtMs,
    oneShotEnded: job.state.oneShotEnded,
    runningAtMs: job.state.runningAtMs,
    autoDisabled: job.state.autoDisabled,
    admissionDeferred: job.state.admissionDeferred,
    lastDelivered: job.state.lastDelivered,
    lastDeliveryStatus: job.state.lastDeliveryStatus,
    lastDeliveryError: job.state.lastDeliveryError,
    deliverySuppressionReason: job.state.deliverySuppressionReason,
    lastFailureNotificationDelivered: job.state.lastFailureNotificationDelivered,
    lastFailureNotificationDeliveryStatus: job.state.lastFailureNotificationDeliveryStatus,
    lastFailureNotificationDeliveryError: job.state.lastFailureNotificationDeliveryError,
  };
  for (const [key, value] of Object.entries(compact)) {
    if (value === undefined) {
      Reflect.deleteProperty(compact, key);
    }
  }
  return compact;
}

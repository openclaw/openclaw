import { scheduledRuntimeWait } from "../../agents/prepared-model-runtime.scheduled.js";
import { readProcessMemory } from "../../infra/host-memory.js";
import { isSessionRunActiveForKey } from "../../sessions/session-controller.queries.js";
import { listAgentDatabaseAdmissionRefusals } from "../../state/agent-database-admission.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { currentPluginCommandHostProcessId } from "../plugin-command-schedule.js";
import { resolveCronContinuationSessionKey } from "../session-target.js";
import type { CronSchedulerSnapshot } from "../store/scheduler-actor.types.js";
import { captureCronProviderBackoff } from "./provider-backoff.js";
import type { CronServiceState } from "./state.js";

export function preparingCronAgentIds(env: NodeJS.ProcessEnv): string[] {
  return listAgentDatabaseAdmissionRefusals({ env })
    .filter((refusal) => refusal.code === "agent-database-inspection-pending")
    .map((refusal) => refusal.agentId);
}

const CRON_EXTRA_RUN_FREE_MEMORY_BYTES = 1024 ** 3;

export function cronMemoryAllowsExtraRun(state: CronServiceState): boolean {
  const read = state.readAvailableMemoryBytes ?? (() => readProcessMemory().availableBytes);
  return (read() ?? 0) >= CRON_EXTRA_RUN_FREE_MEMORY_BYTES;
}

export function busyCronConversation(
  job: Parameters<typeof resolveCronContinuationSessionKey>[0],
): string | undefined {
  try {
    const conversation = resolveCronContinuationSessionKey(job);
    return conversation && isSessionRunActiveForKey(conversation) ? conversation : undefined;
  } catch {
    return undefined;
  }
}

export function deferredCronJobIds(state: CronServiceState): string[] {
  return (state.store?.jobs ?? [])
    .filter(
      (job) =>
        busyCronConversation(job) !== undefined ||
        (job.payload.kind === "agentTurn" &&
          scheduledRuntimeWait(
            tryResolveCronJobEffectiveAgentId(job) ?? state.deps.resolveDefaultAgentId?.() ?? "",
          ) !== undefined),
    )
    .map((job) => job.id);
}

export async function captureCronSchedulerSnapshot(
  state: CronServiceState,
  configuredChannels?: readonly string[],
  preparedOwner?: { defaultAgentId: string | undefined },
): Promise<CronSchedulerSnapshot> {
  const channels = configuredChannels ?? (await state.deps.listConfiguredChannels?.());
  const needsDefault =
    !state.store || state.store.jobs.some((job) => !tryResolveCronJobEffectiveAgentId(job));
  return {
    config: {
      cronEnabled: state.deps.cronEnabled,
      preparingAgentIds: preparingCronAgentIds(state.deps.env),
      deferredJobIds: deferredCronJobIds(state),
      memoryAllowsExtraRun: cronMemoryAllowsExtraRun(state),
      providerBackoff: captureCronProviderBackoff(),
      cronConfig: state.deps.cronConfig,
      userTimezone: state.deps.resolveUserTimezone?.(),
      defaultAgentId: preparedOwner
        ? preparedOwner.defaultAgentId
        : needsDefault && state.deps.resolveDefaultAgentId
          ? state.deps.resolveDefaultAgentId()
          : state.deps.defaultAgentId,
      configuredChannels: channels ? [...channels] : undefined,
      maxMissedJobsPerRestart: state.deps.maxMissedJobsPerRestart,
      missedJobStaggerMs: state.deps.missedJobStaggerMs,
      startupDeferredMissedAgentJobDelayMs: state.deps.startupDeferredMissedAgentJobDelayMs,
      hostProcessId: currentPluginCommandHostProcessId(),
      pluginCommandHosts: state.deps.resolvePluginCommandScheduleHosts?.(),
    },
  };
}

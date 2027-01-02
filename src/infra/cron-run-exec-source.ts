import type { CronStandingGrantAuthority } from "../cron/standing-grant-authority.types.js";

export type CronRunExecSource = {
  agentId: string;
  jobId: string;
  jobConfigRevision: string;
  jobName: string;
  standingGrantAuthority?: CronStandingGrantAuthority;
  pendingLoginApprovals?: Map<string, { operationBinding: string; legacyScratchEnvHash: string }>;
};

const MAX_TRACKED_CRON_RUN_SOURCES = 512;
const activeCronRunExecSources = new Map<string, CronRunExecSource>();

export function registerCronRunExecSource(runId: string, source: CronRunExecSource): () => void {
  const key = runId.trim();
  if (!key) {
    return () => {};
  }
  if (
    activeCronRunExecSources.size >= MAX_TRACKED_CRON_RUN_SOURCES &&
    !activeCronRunExecSources.has(key)
  ) {
    const oldest = activeCronRunExecSources.keys().next().value;
    if (oldest !== undefined) {
      activeCronRunExecSources.delete(oldest);
    }
  }
  activeCronRunExecSources.set(key, source);
  return () => {
    if (activeCronRunExecSources.get(key) === source) {
      activeCronRunExecSources.delete(key);
    }
  };
}

export function lookupCronRunExecSource(runId: string | undefined): CronRunExecSource | undefined {
  if (!runId) {
    return undefined;
  }
  return activeCronRunExecSources.get(runId.trim());
}

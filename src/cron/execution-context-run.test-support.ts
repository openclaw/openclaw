import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { admitScheduledOccurrence } from "./execution-context-admission.js";
import { prepareCronRunAdmission } from "./run-admission.js";
import type { ScheduledOccurrence } from "./scheduled-occurrence.js";
import type { CronStoredJob } from "./types.js";

export const PARENT_KEY = "agent:main:dashboard:parent";
export const RUN_KEY = "agent:main:cron:job-1:run:s1";

export function scheduledTestJob(overrides: Partial<CronStoredJob>): CronStoredJob {
  return {
    ...makeCronJob({
      agentId: "main",
      createdAtMs: 0,
      updatedAtMs: 0,
      wakeMode: "now",
      delivery: { mode: "none" },
    }),
    ...overrides,
  };
}

export function seedScheduledSessions() {
  replaceSessionEntrySync(
    { sessionKey: PARENT_KEY },
    { sessionId: "parent-session", lifecycleRevision: "rev-1", updatedAt: Date.now() },
  );
  replaceSessionEntrySync(
    { sessionKey: RUN_KEY },
    { sessionId: "run-session", updatedAt: Date.now() },
  );
}

export async function prepareScheduledTestRun(params: {
  cfg: OpenClawConfig;
  job: CronStoredJob;
  sessionKey: string;
  toolsAllow: string[];
  operatorAuthority?: AdmittedRunOperatorAuthority;
  resolveGatewayContext?: GatewayContextResolver;
  occurrence?: ScheduledOccurrence;
}) {
  const { cfg, job, sessionKey, toolsAllow, operatorAuthority, resolveGatewayContext } = params;
  const owner = { cfg, agentId: "main" };
  const occurrence =
    params.occurrence ?? (await admitScheduledOccurrence({ ...owner, job, trigger: "cron" }));
  const run = { ...owner, runId: "run-1" };
  const scheduledExecution = await occurrence.mint({
    ...run,
    runSessionKey: sessionKey,
    toolsAllow,
    operatorAuthority,
  });
  const admission = prepareCronRunAdmission({
    ...run,
    sessionKey,
    jobId: job.id,
    deliveryAttemptFence: null,
    operatorAuthority,
    resolveGatewayContext,
    scheduledExecution,
  });
  return { occurrence, scheduledExecution, admission };
}

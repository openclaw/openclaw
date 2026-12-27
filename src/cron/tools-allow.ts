import { resolveEmbeddedAttemptToolConstructionPlan } from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { resolveScheduledToolCallerContext } from "../agents/scheduled-tool-policy.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { resolveSessionKeyConversationScope } from "../sessions/session-conversation-scope.js";
import { shouldResolveCronChatTarget } from "./delivery-target-validation.js";
import {
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
} from "./scheduled-tool-policy.js";
import type { CronJob, CronStoredJob } from "./types.js";

type CronToolRuntimeSpec = Pick<CronJob, "payload" | "trigger">;

type CronToolJob = {
  payload?: { kind?: unknown };
  trigger?: { script?: unknown };
};

function hasCronScript(job: CronToolJob): boolean {
  return (
    job.payload?.kind === "script" ||
    (typeof job.trigger?.script === "string" && job.trigger.script.trim().length > 0)
  );
}

export function cronJobUsesToolRuntime(job: CronToolJob): boolean {
  return job.payload?.kind === "agentTurn" || hasCronScript(job);
}

export function applyDefaultCronToolsAllow(job: CronToolRuntimeSpec): void {
  if (cronJobUsesToolRuntime(job) && job.payload.toolsAllow === undefined) {
    job.payload.toolsAllow = ["*"];
  }
}

export function resolveCronRunToolsAllow(
  job: Pick<
    CronStoredJob,
    | "payload"
    | "trigger"
    | "owner"
    | "scheduledToolPolicy"
    | "runtimeAuthority"
    | "runtimeAuthorityRecoveryRequired"
  >,
): string[] | undefined {
  return job.payload.kind === "agentTurn" &&
    job.payload.toolsAllowIsDefault === true &&
    !job.trigger?.script.trim() &&
    !job.runtimeAuthority &&
    !job.runtimeAuthorityRecoveryRequired &&
    resolveCronScheduledToolPolicy({
      toolsAllow: job.payload.toolsAllow,
      scheduledToolPolicy: job.scheduledToolPolicy,
      owner: job.owner,
    })
    ? ["*"]
    : job.payload.toolsAllow;
}

export function cronScriptReferencesMcp(script: string): boolean {
  return /\bMCP\b/.test(script);
}

type CronCreatorReauthorizationJob = {
  openClawIdSuspension?: CronStoredJob["openClawIdSuspension"];
  delivery?: CronJob["delivery"];
  payload?: { kind?: unknown; toolsAllow?: string[] | undefined; script?: unknown };
  trigger?: { script?: unknown };
  scheduledToolPolicy?: unknown;
  owner?: { sessionKey?: string; accountId?: string };
  toolsAllowProvenance?: { callerOrigin?: unknown };
};

function cronScriptUsesAccount(job: CronCreatorReauthorizationJob): boolean {
  if (!hasCronScript(job)) {
    return false;
  }
  const { constructTools } = resolveEmbeddedAttemptToolConstructionPlan({
    toolsEnabled: true,
    toolsAllow: job.payload?.toolsAllow,
  });
  return (
    constructTools ||
    [job.trigger?.script, job.payload?.kind === "script" ? job.payload.script : undefined].some(
      (script) => typeof script === "string" && cronScriptReferencesMcp(script),
    )
  );
}

export function resolveCronCreatorReauthorization(
  job: CronCreatorReauthorizationJob,
): boolean | { scriptRoomSessionKey: string } {
  if (job.openClawIdSuspension) {
    return true;
  }
  if (job.payload?.toolsAllow === undefined) {
    return false;
  }
  const policy = resolveCronScheduledToolPolicy({
    toolsAllow: job.payload.toolsAllow,
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  if (policy?.mode !== "account" || policy.ownerAccountId === DEFAULT_ACCOUNT_ID) {
    return false;
  }
  const ownerOrigin = normalizeCronScheduledToolCallerOrigin(
    job.toolsAllowProvenance?.callerOrigin,
  );
  const caller = resolveScheduledToolCallerContext({
    scheduledToolPolicy: { ...policy, ownerOrigin },
  });
  if (caller.channel || resolveSessionKeyConversationScope(policy.ownerSessionKey)) {
    return false;
  }
  // Only a local agent turn can borrow the delivery channel. Scripts run
  // before that route is resolved, but can inherit a fork's recorded room.
  if (
    job.payload.kind === "agentTurn" &&
    (!caller.local || (job.delivery && !shouldResolveCronChatTarget(job.delivery)))
  ) {
    return true;
  }
  return cronScriptUsesAccount(job) ? { scriptRoomSessionKey: policy.ownerSessionKey } : false;
}

export function cronJobNeedsCreatorReauthorization(params: {
  job: CronCreatorReauthorizationJob;
  scriptRoomSessionKey?: string;
}): boolean {
  const required = resolveCronCreatorReauthorization(params.job);
  return typeof required === "boolean"
    ? required
    : required.scriptRoomSessionKey !== params.scriptRoomSessionKey;
}

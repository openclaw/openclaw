import { resolveEmbeddedAttemptToolConstructionPlan } from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/account-id.js";
import { parseRawSessionConversationRef } from "../sessions/session-key-utils.js";
import { exactToolGrant, type ToolGrant } from "../shared/tool-grant.js";
import {
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
} from "./scheduled-tool-policy.js";
import type { CronJob, CronStoredJob } from "./types.js";

type CronToolRuntimeSpec = Pick<CronJob, "payload" | "trigger">;

export function cronJobUsesToolRuntime(job: {
  payload?: { kind?: unknown };
  trigger?: { script?: unknown };
}): boolean {
  return (
    job.payload?.kind === "agentTurn" ||
    job.payload?.kind === "script" ||
    (typeof job.trigger?.script === "string" && job.trigger.script.trim().length > 0)
  );
}

export function applyDefaultCronToolsAllow(job: CronToolRuntimeSpec): void {
  if (cronJobUsesToolRuntime(job) && job.payload.toolsAllow === undefined) {
    if (job.payload.kind === "agentTurn" && job.payload.toolsAllowExact === true) {
      throw new TypeError("An exact tool grant requires toolsAllow. Use [] to allow no tools.");
    }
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
): ToolGrant | undefined {
  if (job.payload.kind === "agentTurn" && job.payload.toolsAllowExact === true) {
    return exactToolGrant(
      (job.payload.toolsAllow ?? [])
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name && !name.includes("*") && !name.startsWith("group:")),
    );
  }
  if (
    job.payload.kind === "agentTurn" &&
    job.payload.toolsAllowIsDefault === true &&
    !job.trigger?.script.trim() &&
    !job.runtimeAuthority &&
    !job.runtimeAuthorityRecoveryRequired &&
    resolveCronScheduledToolPolicy({
      toolsAllow: job.payload.toolsAllow,
      scheduledToolPolicy: job.scheduledToolPolicy,
      owner: job.owner,
    })
  ) {
    return ["*"];
  }
  return job.payload.toolsAllow;
}

export function cronScriptReferencesMcp(script: string): boolean {
  return /\bMCP\b/.test(script);
}

type CronCreatorReauthorizationJob = {
  payload?: { kind?: unknown; toolsAllow?: string[] | undefined; script?: unknown };
  trigger?: { script?: unknown };
  scheduledToolPolicy?: unknown;
  owner?: { sessionKey?: string; accountId?: string };
  toolsAllowProvenance?: { callerOrigin?: unknown };
};

function cronJobRunAdmitsScheduledAccount(job: CronCreatorReauthorizationJob): boolean {
  if (!cronJobUsesToolRuntime(job)) {
    return false;
  }
  if (job.payload?.kind === "agentTurn") {
    return true;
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

export function cronJobNeedsCreatorReauthorization(params: {
  job: CronCreatorReauthorizationJob;
}): boolean {
  const { job } = params;
  if (job.payload?.toolsAllow === undefined || !cronJobRunAdmitsScheduledAccount(job)) {
    return false;
  }
  const policy = resolveCronScheduledToolPolicy({
    toolsAllow: job.payload.toolsAllow,
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  if (policy?.mode !== "account") {
    return false;
  }
  if (normalizeAccountId(job.owner?.accountId) === DEFAULT_ACCOUNT_ID) {
    return false;
  }
  const origin = normalizeCronScheduledToolCallerOrigin(job.toolsAllowProvenance?.callerOrigin);
  if (origin.kind !== "unknown") {
    return false;
  }
  return parseRawSessionConversationRef(job.owner?.sessionKey)?.channel === undefined;
}

import { isDeepStrictEqual } from "node:util";
import { resolveEmbeddedAttemptToolConstructionPlan } from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { resolveScheduledToolCallerContext } from "../agents/scheduled-tool-policy.js";
import {
  DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
  expandShippedCoreToolPolicyNames,
  normalizeToolPolicyName,
} from "../agents/tool-policy.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { resolveSessionKeyConversationScope } from "../sessions/session-conversation-scope.js";
import {
  shouldResolveCronChatTarget,
  type CronDeliveryChannelRead,
} from "./delivery-target-validation.js";
import {
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
} from "./scheduled-tool-policy.js";
import {
  isDetachedCronSessionTarget,
  resolveCronContinuationSessionKey,
} from "./session-target.js";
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

export function isFiniteCronToolSelection(
  selection: unknown,
  pluginGroupIds?: ReadonlySet<string>,
): selection is readonly string[] {
  return (
    Array.isArray(selection) &&
    selection.length > 0 &&
    selection.every((entry): entry is string => {
      if (typeof entry !== "string") {
        return false;
      }
      const trimmed = entry.trim();
      if (!trimmed || trimmed.includes("*")) {
        return false;
      }
      const normalized = normalizeToolPolicyName(trimmed);
      if (
        normalized === "*" ||
        normalized === "bundle-mcp" ||
        normalized === DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY ||
        normalized.startsWith("group:") ||
        pluginGroupIds?.has(normalized)
      ) {
        return false;
      }
      const shippedExpanded = expandShippedCoreToolPolicyNames([normalized]);
      return (shippedExpanded?.length ?? 1) === 1;
    })
  );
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

export type CronCreatorChannelCheck = {
  scriptOwnerKey?: string;
  turnAccountId?: string;
  turnTarget?: { agentId?: string; sessionKey?: string };
  deliveryTarget?: CronDeliveryChannelRead["target"];
};

type CronCreatorReauthorizationJob = {
  agentId?: string;
  sessionTarget?: CronJob["sessionTarget"];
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
  deliveryTarget?: () => CronCreatorChannelCheck["deliveryTarget"],
): boolean | CronCreatorChannelCheck {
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
  // Scripts need their own room before the turn starts. A local turn can
  // inherit the destination conversation even with announcements off.
  const check: CronCreatorChannelCheck = {};
  if (job.payload.kind === "agentTurn") {
    if (!caller.local) {
      return true;
    }
    const chatRoute = job.delivery
      ? shouldResolveCronChatTarget(job.delivery)
      : job.sessionTarget !== "main";
    // Only writes validate routing. Account availability is independent
    // of whether an existing job needs a new creator grant.
    if (deliveryTarget) {
      check.turnAccountId = policy.ownerAccountId;
      if (chatRoute) {
        const target = deliveryTarget();
        if (!target) {
          return true;
        }
        check.deliveryTarget = target;
      }
    }
    if (!chatRoute || (check.deliveryTarget && !isDetachedCronSessionTarget(job.sessionTarget))) {
      const sessionKey = resolveCronContinuationSessionKey(job);
      if (!sessionKey && job.sessionTarget !== "main") {
        return true;
      }
      check.turnTarget = { agentId: job.agentId, sessionKey };
    }
  }
  if (cronScriptUsesAccount(job)) {
    check.scriptOwnerKey = policy.ownerSessionKey;
  }
  return check.scriptOwnerKey || check.turnTarget || check.deliveryTarget ? check : false;
}

export function cronJobNeedsCreatorReauthorization(params: {
  job: CronCreatorReauthorizationJob;
  confirmedChannels?: CronCreatorChannelCheck;
}): boolean {
  const required = resolveCronCreatorReauthorization(params.job);
  return typeof required === "boolean"
    ? required
    : !isDeepStrictEqual(required, params.confirmedChannels);
}

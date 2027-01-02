import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import type { ToolGrant } from "../shared/tool-grant.js";
import { snapshotOwnCronRecord } from "./own-record.js";

export const CRON_CREATOR_CHANNEL_RECOVERY = `In the creator's conversation, ask the agent to save the same tool list from the original account. Set toolsAllowMode to "exact" to exclude default tools.`;

export class MissingCronCreatorChannelError extends Error {
  constructor(accountId: string) {
    super(
      `Scheduled account "${accountId}" is unavailable: the job has no recorded creator channel. ${CRON_CREATOR_CHANNEL_RECOVERY}`,
    );
  }
}

export function cronCreatorChannelRefusal(error: unknown) {
  return error instanceof MissingCronCreatorChannelError
    ? {
        error: error.message,
        errorClassification: { kind: "missing-creator-channel" } as const,
      }
    : undefined;
}

export type CronScheduledToolCallerOrigin =
  | { kind: "external"; channel: string }
  | { kind: "local" }
  | { kind: "control-ui" }
  | { kind: "unknown" };

export function normalizeCronScheduledToolCallerOrigin(
  value: unknown,
): CronScheduledToolCallerOrigin {
  const input = isRecord(value) ? snapshotOwnCronRecord(value) : undefined;
  if (!input || typeof input.kind !== "string") {
    return { kind: "unknown" };
  }
  const keys = Object.keys(input);
  if (input.kind === "local" && keys.every((key) => key === "kind")) {
    return { kind: "local" };
  }
  if (input.kind === "control-ui" && keys.length === 1) {
    return { kind: "control-ui" };
  }
  if (input.kind === "unknown" && keys.every((key) => key === "kind")) {
    return { kind: "unknown" };
  }
  const channel = normalizeOptionalString(
    input.kind === "external" && typeof input.channel === "string" ? input.channel : undefined,
  )?.toLowerCase();
  return channel && keys.every((key) => key === "kind" || key === "channel")
    ? { kind: "external", channel }
    : { kind: "unknown" };
}

export type CronToolsAllowExecTarget = {
  version: 1;
  host: "gateway";
  ask?: "always";
};

export type CronToolsAllowExecTargetRequirement =
  | {
      version: 1;
      target: CronToolsAllowExecTarget;
      grantIndex: number;
      recoveryRequired?: never;
    }
  | {
      version: 1;
      target?: never;
      recoveryRequired: true;
    };

export function normalizeCronToolsAllowExecTarget(
  value: unknown,
): CronToolsAllowExecTarget | undefined {
  const input = isRecord(value) ? snapshotOwnCronRecord(value) : undefined;
  return input?.version === 1 && input.host === "gateway"
    ? {
        version: 1,
        host: "gateway",
        ...(input.ask === "always" ? { ask: "always" } : {}),
      }
    : undefined;
}

export function normalizeCronToolsAllowExecTargetRequirement(
  value: unknown,
): CronToolsAllowExecTargetRequirement | undefined {
  if (value === undefined) {
    return undefined;
  }
  const input = isRecord(value) ? snapshotOwnCronRecord(value) : undefined;
  if (!input || input.version !== 1 || input.recoveryRequired === true) {
    return { version: 1, recoveryRequired: true };
  }
  const rawTarget = isRecord(input.target) ? snapshotOwnCronRecord(input.target) : undefined;
  const target =
    rawTarget &&
    rawTarget.version === 1 &&
    rawTarget.host === "gateway" &&
    (rawTarget.ask === undefined || rawTarget.ask === "always")
      ? {
          version: 1 as const,
          host: "gateway" as const,
          ...(rawTarget.ask === "always" ? { ask: "always" as const } : {}),
        }
      : undefined;
  const grantIndex = input.grantIndex;
  return target && typeof grantIndex === "number" && Number.isInteger(grantIndex) && grantIndex >= 0
    ? { version: 1, target, grantIndex }
    : { version: 1, recoveryRequired: true };
}

function resolveMatchingCronExecTarget(params: {
  requirement?: unknown;
  execTarget?: unknown;
}): Extract<CronToolsAllowExecTargetRequirement, { target: CronToolsAllowExecTarget }> | undefined {
  const requirement = normalizeCronToolsAllowExecTargetRequirement(params.requirement);
  const execTarget = normalizeCronToolsAllowExecTarget(params.execTarget);
  return requirement &&
    "target" in requirement &&
    requirement.target !== undefined &&
    execTarget?.host === requirement.target.host &&
    execTarget.ask === requirement.target.ask
    ? requirement
    : undefined;
}

export function stripCronPinnedExecGrant(params: {
  toolsAllow?: readonly string[];
  requirement?: unknown;
}): string[] | undefined {
  if (!params.toolsAllow) {
    return undefined;
  }
  return normalizeCronToolsAllowExecTargetRequirement(params.requirement)
    ? params.toolsAllow.filter((tool) => tool !== "exec")
    : [...params.toolsAllow];
}

export function restoreCronPinnedExecGrant(params: {
  toolsAllow?: readonly string[];
  requirement?: unknown;
  execTarget?: unknown;
}): string[] | undefined {
  if (!params.toolsAllow) {
    return undefined;
  }
  const requirement = resolveMatchingCronExecTarget(params);
  if (!requirement || params.toolsAllow.includes("exec") || params.toolsAllow.includes("*")) {
    return [...params.toolsAllow];
  }
  const restored = [...params.toolsAllow];
  restored.splice(Math.min(requirement.grantIndex, restored.length), 0, "exec");
  return restored;
}

export function resolveCronToolsAllowExecTargetRecoveryError(params: {
  jobId?: string;
  requirement?: unknown;
  execTarget?: unknown;
}): string | undefined {
  const requirement = normalizeCronToolsAllowExecTargetRequirement(params.requirement);
  if (!requirement) {
    return undefined;
  }
  if (resolveMatchingCronExecTarget(params)) {
    return undefined;
  }
  const subject = params.jobId ? `Automation ${params.jobId}` : "This automation";
  const recoveryCommand = params.jobId
    ? `openclaw automations edit ${params.jobId} --tools <tool,...>`
    : "openclaw automations list --all";
  return (
    `${subject} cannot run because its captured exec restriction is missing or invalid. ` +
    "No trigger, script, or agent action was executed. Recreate it from a fresh authenticated creator turn, " +
    `or explicitly reauthorize its complete tool cap from a trusted operator shell with ` +
    `\`${recoveryCommand}\`.`
  );
}

export type CronScheduledToolPolicy =
  | {
      version: 1;
      mode: "trusted";
      ownerSessionKey?: never;
      ownerAccountId?: never;
    }
  | {
      version: 1;
      mode: "account";
      ownerSessionKey: string;
      ownerAccountId: string;
    };

export function createTrustedCronScheduledToolPolicy(): CronScheduledToolPolicy {
  return { version: 1, mode: "trusted" };
}

export function createAccountCronScheduledToolPolicy(params: {
  ownerSessionKey: string;
  ownerAccountId: string;
}): CronScheduledToolPolicy | undefined {
  const ownerSessionKey = normalizeOptionalString(params.ownerSessionKey);
  const ownerAccountId = normalizeOptionalAccountId(params.ownerAccountId);
  if (!ownerSessionKey || !ownerAccountId) {
    return undefined;
  }
  return { version: 1, mode: "account", ownerSessionKey, ownerAccountId };
}

export function normalizeCronScheduledToolPolicy(
  value: unknown,
): CronScheduledToolPolicy | undefined {
  const input = isRecord(value) ? snapshotOwnCronRecord(value) : undefined;
  if (!input || input.version !== 1) {
    return undefined;
  }
  if (input.mode === "trusted") {
    return Object.keys(input).every((key) => key === "version" || key === "mode")
      ? createTrustedCronScheduledToolPolicy()
      : undefined;
  }
  if (input.mode !== "account") {
    return undefined;
  }
  const policy = createAccountCronScheduledToolPolicy({
    ownerSessionKey: typeof input.ownerSessionKey === "string" ? input.ownerSessionKey : "",
    ownerAccountId: typeof input.ownerAccountId === "string" ? input.ownerAccountId : "",
  });
  if (!policy) {
    return undefined;
  }
  return Object.keys(input).every(
    (key) =>
      key === "version" || key === "mode" || key === "ownerSessionKey" || key === "ownerAccountId",
  )
    ? policy
    : undefined;
}

export function resolveCronScheduledToolPolicy(params: {
  toolsAllow?: ToolGrant<readonly string[]>;
  scheduledToolPolicy?: unknown;
  owner?: { sessionKey?: string; accountId?: string };
}): CronScheduledToolPolicy | undefined {
  if (params.toolsAllow === undefined) {
    return undefined;
  }
  const policy = normalizeCronScheduledToolPolicy(params.scheduledToolPolicy);
  if (!policy || policy.mode === "trusted") {
    return policy;
  }
  const ownerSessionKey = normalizeOptionalString(params.owner?.sessionKey);
  const ownerAccountId = normalizeOptionalAccountId(params.owner?.accountId);
  return ownerSessionKey === policy.ownerSessionKey && ownerAccountId === policy.ownerAccountId
    ? policy
    : undefined;
}

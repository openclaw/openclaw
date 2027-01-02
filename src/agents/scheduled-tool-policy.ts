import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronMessageEditTarget } from "../cron/message-edit-targets.js";
import {
  normalizeCronScheduledToolCallerOrigin,
  normalizeCronScheduledToolPolicy,
  type CronScheduledToolCallerOrigin,
  type CronScheduledToolPolicy,
} from "../cron/scheduled-tool-policy.js";
import type { ToolGrant } from "../shared/tool-grant.js";

export type ScheduledOwnerSender = Readonly<{
  messageProvider: string;
  senderId: string;
  senderAliases?: readonly string[];
}>;

export type ScheduledToolPolicyContext = (
  | Extract<CronScheduledToolPolicy, { mode: "trusted" }>
  | (Extract<CronScheduledToolPolicy, { mode: "account" }> & {
      ownerOrigin?: CronScheduledToolCallerOrigin;
    })
) & {
  execTarget?: { host: "gateway"; ask?: "always" };
  ownerSender?: ScheduledOwnerSender;
  messageEditTargets?: readonly CronMessageEditTarget[];
};

export function resolveScheduledToolCallerContext(params: {
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  accountId?: string;
  channel?: string;
}): { accountId?: string; channel?: string | null; local?: true; scheduled?: true } {
  const policy = params.scheduledToolPolicy;
  const origin = policy?.mode === "account" ? policy.ownerOrigin : undefined;
  return {
    accountId: policy?.ownerAccountId ?? params.accountId,
    ...(policy ? { scheduled: true as const } : {}),
    ...(origin?.kind === "local" ? { local: true as const } : {}),
    channel:
      origin?.kind === "external"
        ? origin.channel
        : origin?.kind === "local"
          ? undefined
          : policy?.mode === "account"
            ? null
            : params.channel,
  };
}

export function resolveScheduledToolPolicyContext(params: {
  toolsAllow?: ToolGrant<readonly string[]>;
  scheduledToolPolicy?: unknown;
  callerOrigin?: unknown;
  execTarget?: unknown;
  ownerSender?: ScheduledOwnerSender;
  messageEditTargets?: readonly CronMessageEditTarget[];
}): ScheduledToolPolicyContext | undefined {
  if (params.toolsAllow === undefined) {
    return undefined;
  }
  const rawPolicy = params.scheduledToolPolicy;
  const policyRecord = isRecord(rawPolicy) ? rawPolicy : undefined;
  const policy = normalizeCronScheduledToolPolicy(
    policyRecord?.mode === "account"
      ? {
          version: policyRecord.version,
          mode: policyRecord.mode,
          ownerSessionKey: policyRecord.ownerSessionKey,
          ownerAccountId: policyRecord.ownerAccountId,
        }
      : policyRecord?.mode === "trusted"
        ? { version: policyRecord.version, mode: policyRecord.mode }
        : rawPolicy,
  );
  if (!policy) {
    return undefined;
  }
  const rawExecTarget = params.execTarget ?? policyRecord?.execTarget;
  const pinned =
    isRecord(rawExecTarget) &&
    rawExecTarget.host === "gateway" &&
    (rawExecTarget.version === undefined || rawExecTarget.version === 1)
      ? {
          execTarget: {
            host: "gateway" as const,
            ...(rawExecTarget.ask === "always" ? { ask: "always" as const } : {}),
          },
        }
      : {};
  const owner = {
    ...(params.ownerSender ? { ownerSender: params.ownerSender } : {}),
    ...(params.messageEditTargets ? { messageEditTargets: params.messageEditTargets } : {}),
  };
  if (policy.mode === "trusted") {
    return { ...policy, ...pinned, ...owner };
  }
  return {
    ...policy,
    ownerOrigin: normalizeCronScheduledToolCallerOrigin(
      params.callerOrigin ?? policyRecord?.ownerOrigin,
    ),
    ...pinned,
    ...owner,
  };
}

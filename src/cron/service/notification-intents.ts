import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { normalizeOptionalAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { hasExplicitCronDeliveryTarget } from "../delivery-target-validation.js";
import { resolveCronDeliverySessionKey } from "../session-target.js";
import type { CronDelivery, CronJob, CronMessageChannel, CronStoredJob } from "../types.js";

export type CronNotificationRouting = { defaultAgentId?: string };

export function captureCronNotificationRouting(
  rawDefaultAgentId: string | undefined,
  configuredDefaultAgentId: string | undefined,
): CronNotificationRouting {
  const defaultAgentId =
    normalizeOptionalAgentId(rawDefaultAgentId) ??
    normalizeOptionalAgentId(configuredDefaultAgentId);
  return defaultAgentId === undefined ? {} : { defaultAgentId };
}

export type CronNotificationJob = Pick<
  CronStoredJob,
  | "id"
  | "name"
  | "agentId"
  | "sessionTarget"
  | "sessionKey"
  | "sourceConversation"
  | "wakeMode"
  | "owner"
> & {
  noticeSessionKey?: string;
  noticeRetry?: { destinationHash?: string };
  state: Pick<
    CronJob["state"],
    "lastRunAtMs" | "lastFailureAlertAtMs" | "lastFailureNotificationId"
  >;
};

export function cronNotificationJob(job: CronStoredJob): CronNotificationJob {
  return {
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
    ...(job.sourceConversation && { sourceConversation: { ...job.sourceConversation } }),
    owner: job.owner ? { ...job.owner } : undefined,
    wakeMode: job.wakeMode,
    state: {
      lastRunAtMs: job.state.lastRunAtMs,
      lastFailureAlertAtMs: job.state.lastFailureAlertAtMs,
      lastFailureNotificationId: job.state.lastFailureNotificationId,
    },
  };
}

export function resolveCronNotificationQueueOwner(
  job: CronNotificationJob,
  kind: CronNotificationIntent["kind"],
) {
  const owner = kind === "auto-disabled" ? job.owner : undefined;
  const ownerSessionKey = owner?.sessionKey?.trim() || undefined;
  const sessionKey =
    kind === "failure-alert"
      ? resolveCronDeliverySessionKey({
          sessionTarget: job.sessionTarget,
          sessionKey: job.sessionKey,
        })
      : (ownerSessionKey ?? job.sessionKey);
  const agentId =
    normalizeOptionalAgentId(owner?.agentId) ??
    normalizeOptionalAgentId(parseAgentSessionKey(ownerSessionKey)?.agentId) ??
    normalizeOptionalAgentId(job.agentId) ??
    normalizeOptionalAgentId(parseAgentSessionKey(sessionKey)?.agentId);
  return { agentId, sessionKey };
}

export function resolveCronOwnerNoticeTarget(
  job: CronNotificationJob,
  defaultAgentId: string | undefined,
  resolveTarget?: (owner: { agentId?: string; sessionKey?: string }) => {
    agentId?: string;
    sessionKey?: string;
  },
) {
  const owner = resolveCronNotificationQueueOwner(job, "auto-disabled");
  owner.agentId ??= defaultAgentId;
  const { agentId, sessionKey } = resolveTarget?.(owner) ?? owner;
  if (
    !agentId ||
    !sessionKey ||
    (owner.agentId && agentId !== owner.agentId) ||
    (owner.sessionKey && sessionKey !== owner.sessionKey)
  ) {
    throw new Error("Automation notice destination is unavailable.");
  }
  return { agentId, sessionKey };
}

export type CronFailureAlertRoute = {
  target?: CronDelivery["target"];
  directPolicy?: CronDelivery["directPolicy"];
  channel: CronMessageChannel;
  to?: string;
  mode?: "announce" | "webhook";
  accountId?: string;
  threadId?: string | number;
  alternateRoute: boolean;
};

export function resolveCronFailureAlertSessionRoute(
  job: CronNotificationJob,
  agentId: string,
  route: Pick<
    CronFailureAlertRoute,
    "mode" | "target" | "channel" | "to" | "accountId" | "threadId"
  >,
) {
  const sessionKey = resolveCronDeliverySessionKey({
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
  });
  if (route.mode === "webhook" || hasExplicitCronDeliveryTarget(route)) {
    return { sessionKey };
  }
  if (job.noticeSessionKey) {
    const key = job.noticeSessionKey;
    return {
      sessionKey: key,
      conversationKey: key,
      sourceConversation:
        job.sourceConversation?.sessionKey === key ? job.sourceConversation : undefined,
    };
  }
  const source = job.sourceConversation;
  const sourceKey = source?.sessionKey.trim();
  const sourceAgent = parseAgentSessionKey(sourceKey)?.agentId;
  const owner = job.owner;
  const ownerKey = owner?.sessionKey?.trim();
  const sameAgentOwner =
    ownerKey &&
    (!owner?.agentId || owner.agentId === agentId) &&
    parseAgentSessionKey(ownerKey)?.agentId === agentId;
  if (sourceKey && sourceAgent !== agentId) {
    return { sessionKey };
  }
  if (sourceKey) {
    return {
      sessionKey: sourceKey,
      conversationKey: sourceKey,
      sourceConversation: source,
    };
  }
  if (
    job.sessionTarget === "isolated" &&
    sameAgentOwner &&
    (!sessionKey || sessionKey === ownerKey)
  ) {
    return { sessionKey: ownerKey, conversationKey: ownerKey };
  }
  return { sessionKey };
}

export type ResolvedFailureAlert = CronFailureAlertRoute & {
  after: number;
  cooldownMs: number;
  includeSkipped: boolean;
};

type CronFailureAlertNotification = {
  kind: "failure-alert";
  plainOnly?: true | "owner";
  job: CronNotificationJob;
  payload: ReplyPayload;
  runAtMs?: number;
  route: CronFailureAlertRoute;
};

export type CronNotificationIntent = { routing?: CronNotificationRouting } & (
  | { kind: "auto-disabled"; job: CronNotificationJob; text: string; skipRepairAfterPost?: true }
  | {
      kind: "failure-repair";
      job: CronNotificationJob;
      text: string;
      fallback: CronFailureAlertNotification;
    }
  | CronFailureAlertNotification
);

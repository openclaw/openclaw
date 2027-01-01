import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { CronFailureOccurrence } from "../../infra/diagnostic-trace-propagation.js";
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
  payloadKind?: CronJob["payload"]["kind"];
  failureOccurrence?: CronFailureOccurrence;
  state: Pick<
    CronJob["state"],
    "lastRunAtMs" | "lastFailureAlertAtMs" | "lastFailureNotificationId"
  >;
};

export function cronNotificationJob(
  job: CronStoredJob,
  failure?: Pick<CronFailureOccurrence, "startedAt" | "endedAt">,
  kind: CronFailureOccurrence["kind"] = "run",
): CronNotificationJob {
  return {
    id: job.id,
    ...(failure
      ? { failureOccurrence: { startedAt: failure.startedAt, endedAt: failure.endedAt, kind } }
      : {}),
    name: job.name,
    agentId: job.agentId,
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
    ...(job.sourceConversation && { sourceConversation: { ...job.sourceConversation } }),
    owner: job.owner ? { ...job.owner } : undefined,
    wakeMode: job.wakeMode,
    payloadKind: job.payload.kind,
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
  bindOwnerConversation = false,
) {
  const ownerSessionKey =
    kind === "auto-disabled" || bindOwnerConversation
      ? job.owner?.sessionKey?.trim() || undefined
      : undefined;
  const owner = kind === "auto-disabled" || ownerSessionKey ? job.owner : undefined;
  const sessionKey =
    kind === "failure-alert" && !ownerSessionKey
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
  return {
    agentId,
    sessionKey,
    conversationKey: bindOwnerConversation ? ownerSessionKey : undefined,
  };
}

export type CronFailureAlertRoute = {
  target?: CronDelivery["target"];
  listedOwnerOnly?: true | "if-configured";
  directPolicy?: CronDelivery["directPolicy"];
  channel: CronMessageChannel;
  to?: string;
  mode?: "announce" | "webhook";
  accountId?: string;
  threadId?: string | number;
  alternateRoute: boolean;
};

export function resolveCronFailureAlertSessionRoute(
  job: Pick<CronNotificationJob, "sessionTarget" | "sessionKey" | "sourceConversation" | "owner">,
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

export type FailureAlertTargetMatches = Record<string, "conversation" | "recipient" | null>;

export type ResolvedFailureAlert = CronFailureAlertRoute & {
  after: number;
  cooldownMs: number;
  includeSkipped: boolean;
};

export type CronSessionNotice = {
  skipRepairAfterPost?: true;
  noticeMode?: "owner-post" | "post-or-queue";
};

type CronFailureAlertNotification = CronSessionNotice & {
  kind: "failure-alert";
  skipSessionFallback?: true;
  ownerFallbackText?: string;
  job: CronNotificationJob;
  payload: ReplyPayload;
  runAtMs?: number;
  route: CronFailureAlertRoute;
};

export type CronNotificationIntent = { routing?: CronNotificationRouting } & (
  | (CronSessionNotice & { kind: "auto-disabled"; job: CronNotificationJob; text: string })
  | {
      kind: "failure-repair";
      job: CronNotificationJob;
      text: string;
      fallback?: CronFailureAlertNotification;
      repairId?: string;
    }
  | CronFailureAlertNotification
);

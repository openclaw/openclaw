/** Cloneable facts needed to deliver one committed cron notification. */
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { normalizeOptionalAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { hasExplicitCronDeliveryTarget } from "../delivery-target-validation.js";
import {
  resolveCronDeliverySessionKey,
  resolveCronSessionTargetSessionKey,
} from "../session-target.js";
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

/** Select the same destination for the transport and its paired failure notice. */
export function resolveCronFailureAlertSessionRoute(
  job: CronNotificationJob,
  agentId: string,
  route: Pick<
    CronFailureAlertRoute,
    "mode" | "target" | "channel" | "to" | "accountId" | "threadId"
  >,
) {
  if (route.mode === "webhook" || hasExplicitCronDeliveryTarget(route)) {
    // Explicit alerts inherit any missing recipient/account from the job's selected session.
    return {
      sessionKey: resolveCronDeliverySessionKey({
        sessionTarget: job.sessionTarget,
        sessionKey: job.sessionKey,
      }),
    };
  }
  const sessionKey = resolveCronDeliverySessionKey(job);
  if (sessionKey && (job.sourceConversation || job.sessionTarget === "current")) {
    const storedConversation = Boolean(
      job.sourceConversation ||
      parseAgentSessionKey(sessionKey) ||
      sessionKey === "global" ||
      sessionKey === "unknown",
    );
    return {
      sessionKey,
      conversationKey: sessionKey,
      storedConversation,
      sourceConversation: job.sourceConversation,
    };
  }
  if (resolveCronSessionTargetSessionKey(job.sessionTarget)) {
    return { sessionKey, conversationKey: sessionKey };
  }
  const owner = job.owner;
  const ownerKey = owner?.sessionKey?.trim();
  if (
    ownerKey &&
    (!sessionKey || ownerKey === sessionKey) &&
    (!owner?.agentId || owner.agentId === agentId) &&
    parseAgentSessionKey(ownerKey)?.agentId === agentId
  ) {
    return { sessionKey: ownerKey, conversationKey: ownerKey, storedConversation: true };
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
  plainOnly?: true;
  job: CronNotificationJob;
  payload: ReplyPayload;
  runAtMs?: number;
  route: CronFailureAlertRoute;
};

export type CronNotificationIntent = { routing?: CronNotificationRouting } & (
  | { kind: "auto-disabled"; job: CronNotificationJob; text: string }
  | {
      kind: "failure-repair";
      job: CronNotificationJob;
      text: string;
      fallback: CronFailureAlertNotification;
    }
  | CronFailureAlertNotification
);

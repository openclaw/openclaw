/** Cloneable facts needed to deliver one committed cron notification. */
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { normalizeOptionalAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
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
  CronJob,
  "id" | "name" | "agentId" | "sessionTarget" | "sessionKey" | "wakeMode" | "owner"
> &
  Pick<CronStoredJob, "sourceConversation"> & {
    state: Pick<
      CronJob["state"],
      "lastRunAtMs" | "lastFailureAlertAtMs" | "lastFailureNotificationId"
    >;
  };

export function cronNotificationJob(
  job: CronJob & Pick<CronStoredJob, "sourceConversation">,
): CronNotificationJob {
  return {
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    sessionTarget: job.sessionTarget,
    sessionKey: job.sessionKey,
    ...(job.sourceConversation ? { sourceConversation: { ...job.sourceConversation } } : {}),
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
      ? resolveCronDeliverySessionKey(job)
      : (ownerSessionKey ?? job.sessionKey);
  const agentId =
    normalizeOptionalAgentId(owner?.agentId) ??
    normalizeOptionalAgentId(parseAgentSessionKey(ownerSessionKey)?.agentId) ??
    normalizeOptionalAgentId(job.agentId) ??
    normalizeOptionalAgentId(parseAgentSessionKey(sessionKey)?.agentId);
  return { agentId, sessionKey };
}

type CronFailureAlertRoute = {
  target?: CronDelivery["target"];
  directPolicy?: CronDelivery["directPolicy"];
  channel: CronMessageChannel;
  to?: string;
  mode?: "announce" | "webhook";
  accountId?: string;
  threadId?: string | number;
  alternateRoute: boolean;
};

export type ResolvedFailureAlert = CronFailureAlertRoute & {
  after: number;
  cooldownMs: number;
  includeSkipped: boolean;
};

type CronFailureAlertNotification = {
  kind: "failure-alert";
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

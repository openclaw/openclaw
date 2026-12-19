import {
  normalizeOptionalString,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import {
  sessionCreatorProfileId,
  type SessionCreatedActor,
} from "../config/sessions/session-entry-provenance.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import type { CronDeliveryDefaultsScope } from "./delivery-config-defaults.js";
import { hasExplicitCronDeliveryTarget } from "./delivery-target-validation.js";
import { isTemporaryWatch } from "./source-schedule.js";
import { assertCanonicalCronDeliveryMode } from "./store/delivery-codec.js";
import type { CronAgentScope } from "./types-shared.js";
import type { CronDelivery, CronJob, CronStoredJob } from "./types.js";

export {
  resolveCronDefaultDeliveryDestination,
  resolveCronFailureAlertDefaults,
  type CronDeliveryDefaultsScope,
} from "./delivery-config-defaults.js";

export function resolveCronDeliveryDefaultsScope(
  cronConfig: CronDeliveryDefaultsScope["cronConfig"],
  job: CronAgentScope & { createdActor?: SessionCreatedActor },
  defaultAgentId: string | undefined,
): CronDeliveryDefaultsScope {
  return {
    cronConfig,
    agentId: tryResolveCronJobEffectiveAgentId(job, defaultAgentId),
    creatorProfileId: sessionCreatorProfileId(job.createdActor),
  };
}

type CronDeliveryRouteFields = Partial<
  Record<"target" | "channel" | "to" | "threadId" | "accountId", unknown>
>;

export function cronDeliveryUsesDefaultDestination(
  job: { delivery?: CronDeliveryRouteFields } & Partial<
    Pick<
      CronStoredJob,
      "schedule" | "trigger" | "deleteAfterRun" | "sourceConversation" | "createdAtMs"
    >
  >,
  mode: CronDelivery["mode"],
): boolean {
  const temporary =
    job.createdAtMs === undefined
      ? isTemporaryWatch(job)
      : job.sourceConversation?.watchSchedulerId !== undefined;
  if (mode !== "announce" || temporary) {
    return false;
  }
  const delivery = job.delivery;
  return (
    !delivery ||
    !hasExplicitCronDeliveryTarget({
      target: delivery.target === "owner" ? "owner" : undefined,
      channel: normalizeMessageChannel(normalizeOptionalString(delivery.channel)),
      to: normalizeOptionalString(delivery.to),
      threadId: normalizeOptionalThreadValue(delivery.threadId),
      accountId: normalizeOptionalString(delivery.accountId),
    })
  );
}

export function shouldDefaultCronDeliveryToAnnounce(params: {
  payloadKind: unknown;
  sessionTarget: unknown;
}): boolean {
  if (
    params.payloadKind !== "agentTurn" &&
    params.payloadKind !== "command" &&
    params.payloadKind !== "script"
  ) {
    return false;
  }
  return (
    params.sessionTarget === "isolated" ||
    params.sessionTarget === "current" ||
    (typeof params.sessionTarget === "string" && params.sessionTarget.startsWith("session:"))
  );
}

export function resolveCronDeliveryMode(
  job: Pick<CronJob, "delivery"> & Partial<Pick<CronJob, "payload" | "sessionTarget">>,
): CronDelivery["mode"] {
  assertCanonicalCronDeliveryMode(job.delivery);
  if (job.delivery) {
    return job.delivery.mode;
  }
  return job.payload &&
    job.sessionTarget &&
    shouldDefaultCronDeliveryToAnnounce({
      payloadKind: job.payload.kind,
      sessionTarget: job.sessionTarget,
    })
    ? "announce"
    : "none";
}

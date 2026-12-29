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
import {
  resolveCronDefaultDeliveryDestination,
  type CronDeliveryDefaultsScope,
} from "./delivery-config-defaults.js";
import { hasExplicitCronDeliveryTarget } from "./delivery-target-validation.js";
import { assertCanonicalCronDeliveryMode } from "./store/delivery-codec.js";
import type { CronAgentScope } from "./types-shared.js";
import type { CronDelivery, CronDeliveryPlan, CronJob } from "./types.js";

export { resolveCronDefaultDeliveryDestination };
export {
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
  job: { delivery?: CronDeliveryRouteFields },
  mode: CronDelivery["mode"],
): boolean {
  if (mode !== "announce") {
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

export function resolveCronDeliveryFields(
  job: Pick<CronJob, "delivery"> & Partial<Pick<CronJob, "payload" | "sessionTarget">>,
  defaults?: CronDeliveryDefaultsScope,
): CronDeliveryPlan {
  const mode = resolveCronDeliveryMode(job);
  const fallback = cronDeliveryUsesDefaultDestination(job, mode)
    ? resolveCronDefaultDeliveryDestination(defaults)
    : undefined;
  const route = fallback ?? job.delivery;
  return {
    mode,
    target: fallback ? undefined : job.delivery?.target,
    directPolicy: job.delivery?.directPolicy,
    channel: mode === "webhook" ? undefined : normalizeMessageChannel(route?.channel),
    to: normalizeOptionalString(route?.to),
    threadId: mode === "webhook" ? undefined : normalizeOptionalThreadValue(route?.threadId),
    accountId: normalizeOptionalString(route?.accountId),
    source: "delivery",
    requested: mode === "announce",
  };
}

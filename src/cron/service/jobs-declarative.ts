import { omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { hashCronJobDefinition } from "../definition-hash.js";
import { deliveryToJson } from "../store/delivery-codec.js";
import type { CronDelivery, CronStoredJob } from "../types.js";

const CRON_DECLARATIVE_LABEL_MAX_LENGTH = 200;

export function normalizeDeclarativeLabel(
  value: unknown,
  field: "declarationKey" | "displayName",
  nullable = false,
): string | undefined {
  const normalized = normalizeOptionalString(value);
  if (!(nullable && value == null) && value !== undefined && !normalized) {
    throw new Error(`cron ${field} must not be blank`);
  }
  if (normalized && normalized.length > CRON_DECLARATIVE_LABEL_MAX_LENGTH) {
    throw new Error(
      `cron ${field} must be at most ${CRON_DECLARATIVE_LABEL_MAX_LENGTH} characters`,
    );
  }
  return normalized;
}

export function declaredDeliveryFields(delivery: CronDelivery | undefined) {
  return delivery && deliveryToJson(omitUndefinedFields({ ...delivery }));
}

export function failureDeliveryIntent(job: CronStoredJob, declared: CronDelivery) {
  return hashCronJobDefinition({
    declarationKey: job.declarationKey,
    declared: declaredDeliveryFields(declared),
    selected: declaredDeliveryFields(job.delivery),
  });
}

export function replaysFailureDelivery(job: CronStoredJob, declared: CronDelivery | undefined) {
  return Boolean(
    job.failureDeliveryIntent &&
    job.declarationKey &&
    declared &&
    job.failureDeliveryIntent === failureDeliveryIntent(job, declared),
  );
}

export function declarativeFields(job: CronStoredJob, includeEnabled: boolean) {
  return {
    pluginCommand: job.pluginCommand,
    lifetime: job.lifetime,
    schedule: job.schedule,
    streamSandbox: job.streamSandbox,
    pacing: job.pacing,
    activeHours: job.activeHours,
    idleOnly: job.idleOnly,
    cyberAccessProgram: job.cyberAccessProgram,
    trigger: job.trigger,
    payload: job.payload,
    scheduledToolPolicy: job.scheduledToolPolicy,
    toolsAllowProvenance: job.toolsAllowProvenance,
    toolsAllowExecTarget: job.toolsAllowExecTarget,
    runtimeAuthority: job.runtimeAuthority,
    runtimeAuthorityRecoveryRequired: job.runtimeAuthorityRecoveryRequired,
    delivery: job.delivery,
    failureDeliveryIntent: job.failureDeliveryIntent,
    displayName: job.displayName,
    ...(includeEnabled
      ? {
          enabled: job.enabled,
          autoDisabled: job.state.autoDisabled,
          streamRestartExhausted: job.state.streamRestartExhausted,
        }
      : {}),
  };
}

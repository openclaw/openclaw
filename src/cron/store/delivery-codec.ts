import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronDelivery } from "../types.js";

const FAILURE_DESTINATION_FIELDS = ["channel", "to", "threadId", "accountId", "mode"] as const;

export const CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE =
  'cron delivery requires an explicit mode: "none", "announce", or "webhook"; run openclaw doctor --fix for legacy settings or explicitly edit delivery.mode';

export function hasCanonicalCronDeliveryMode(delivery: unknown): boolean {
  return (
    delivery === undefined ||
    (isRecord(delivery) &&
      (delivery.mode === "none" || delivery.mode === "announce" || delivery.mode === "webhook"))
  );
}

export function assertCanonicalCronDeliveryMode(delivery: unknown): void {
  if (!hasCanonicalCronDeliveryMode(delivery)) {
    throw new Error(CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE);
  }
}

export function deliveryToJson(
  delivery: CronDelivery,
  failureDeliveryIntent?: string,
): Record<string, unknown> {
  const failureDestination = delivery.failureDestination;
  if (!failureDestination) {
    return { ...delivery };
  }
  return {
    ...delivery,
    failureDestination: {
      ...Object.fromEntries(
        FAILURE_DESTINATION_FIELDS.filter((field) => Object.hasOwn(failureDestination, field)).map(
          (field) => [field, failureDestination[field] ?? null],
        ),
      ),
      ...(failureDeliveryIntent ? { failureDeliveryIntent } : {}),
    },
  };
}

function deliveryFromJson(value: unknown): CronDelivery | undefined {
  if (!isRecord(value) || !hasCanonicalCronDeliveryMode(value)) {
    return undefined;
  }
  const failureDestination = value.failureDestination;
  if (!isRecord(failureDestination)) {
    return value as CronDelivery;
  }
  return {
    ...value,
    failureDestination: Object.fromEntries(
      FAILURE_DESTINATION_FIELDS.filter((field) => Object.hasOwn(failureDestination, field)).map(
        (field) => [field, failureDestination[field] ?? undefined],
      ),
    ),
  } as CronDelivery;
}

export function decodeCronJobConfig(jobJson: Record<string, unknown>): Record<string, unknown> {
  const { failureDeliveryIntent: _untrusted, ...job } = jobJson;
  const delivery = deliveryFromJson(job.delivery);
  const destination = isRecord(job.delivery) ? job.delivery.failureDestination : undefined;
  const intent = isRecord(destination) ? destination.failureDeliveryIntent : undefined;
  return {
    ...job,
    ...(delivery ? { delivery } : {}),
    ...(typeof intent === "string" &&
    /^sha256:[\w-]{43}$/.test(intent) &&
    job.declarationKey &&
    delivery?.failureDestination?.mode === "announce"
      ? { failureDeliveryIntent: intent }
      : {}),
  };
}

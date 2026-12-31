import type { CronJob } from "../types.js";

const SAME_FAILURE_REMINDER_MS = 24 * 60 * 60_000;

export const OWNER_TOLD_SIGNATURE = "owner-told";

export type FailureAlertIncident = NonNullable<CronJob["state"]["failureAlertIncident"]>;
type RenewalAlert = NonNullable<FailureAlertIncident["renewalAlert"]>;

export function inFailureAlertCooldown(
  now: number,
  lastAlert: number | undefined,
  sameFailure: boolean,
  cooldownMs: number,
) {
  const quietMs = sameFailure ? Math.max(SAME_FAILURE_REMINDER_MS, cooldownMs) : cooldownMs;
  return lastAlert !== undefined && lastAlert <= now && now - lastAlert < quietMs;
}

export function renewalInCooldown(
  incident: FailureAlertIncident | undefined,
  notice: RenewalAlert,
  now: number,
) {
  // Different failures share the configured interval. A matching scope and
  // signature have a longer window. Terminal notices have no cooldown.
  const { cooldownMs } = notice;
  return (
    cooldownMs !== undefined &&
    Object.values(incident?.renewalOutcomes ?? {}).some((prior) =>
      inFailureAlertCooldown(now, prior.atMs, prior.signature === notice.signature, cooldownMs),
    )
  );
}

export function reserveRenewalNotice(
  incident: FailureAlertIncident,
  notice: RenewalAlert,
  id: string,
  now: number,
): boolean {
  const prior = incident.renewalOutcomes?.[notice.scope];
  // A refused inline write can still reach its owner through the same alert's fallback.
  if (prior?.id === id) {
    return true;
  }
  if (renewalInCooldown(incident, notice, now)) {
    return false;
  }
  const outcomes = (incident.renewalOutcomes ??= {});
  outcomes[notice.scope] = { id, atMs: now, signature: notice.signature };
  return true;
}

export const resolvedFailure = {
  consecutiveErrors: 0,
  failureAlertIncident: undefined,
  lastError: undefined,
  lastFailureAlertAtMs: undefined,
  lastRunStatus: undefined,
  lastStatus: undefined,
};

export function resetFailureNotificationDelivery(job: CronJob): void {
  job.state.lastFailureNotificationDelivered = undefined;
  job.state.lastFailureNotificationDeliveryStatus = "not-requested";
  job.state.lastFailureNotificationDeliveryError = undefined;
}

export function retireRenewalAlert(job: CronJob): void {
  delete job.state.failureAlertIncident?.renewalAlert;
  job.state.lastFailureAlertAtMs = undefined;
  resetFailureNotificationDelivery(job);
}

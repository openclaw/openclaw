import { hasUpdateGatewayStopIntent } from "./update-run-gateway-stop.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import { upsertStep } from "./update-run-step-upsert.js";

export function isUpdateRunVerificationConfirmed(
  verification: UpdateRunRecord["verification"],
): boolean {
  return (
    verification.serviceRunning === true &&
    verification.versionMatch === true &&
    verification.settled === true &&
    (verification.coreReady ??
      (verification.readyz === true && verification.channelsReady === true)) &&
    verification.pluginErrors?.length === 0
  );
}

export function recordUpdateRunVerificationRecord(
  record: UpdateRunRecord,
  verification: UpdateRunRecord["verification"],
  options: { onlyIfRunning?: true } = {},
): void {
  if (options.onlyIfRunning && record.status !== "running") {
    return;
  }
  if (verification.serviceRunning === true && hasUpdateGatewayStopIntent(record)) {
    upsertStep(record, {
      step: "service-running",
      status: "completed",
      endedAtMs: Date.now(),
    });
  }
  let observedVerification = verification;
  if (record.verification.noticeDelivered === true && verification.noticeDelivered === false) {
    observedVerification = { ...verification };
    delete observedVerification.noticeDelivered;
  }
  record.verification = {
    ...record.verification,
    ...(verification.readyz !== undefined && verification.coreReady === undefined
      ? { coreReady: undefined }
      : {}),
    ...observedVerification,
    ...(verification.pluginErrors ? { pluginErrors: verification.pluginErrors.slice(-32) } : {}),
  };
  if (record.status === "running" && verification.serviceRunning === false) {
    record.confirmedAtMs = null;
  }
  if (isUpdateRunVerificationConfirmed(record.verification) && record.confirmedAtMs === null) {
    record.confirmedAtMs = Date.now();
  }
}

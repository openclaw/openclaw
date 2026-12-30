import { isInternalDiagnosticEventMetadata } from "openclaw/plugin-sdk/diagnostic-runtime";
import { asNonNegativeFiniteNumber as numericValue } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawPluginServiceContext } from "openclaw/plugin-sdk/plugin-entry";
import type { DiagnosticsMetrics } from "./service-metrics.js";

type SubscriptionOptions = NonNullable<
  Parameters<NonNullable<OpenClawPluginServiceContext["internalDiagnostics"]>["onEvent"]>[2]
>;

export function createAuditHealthRecorder(
  runtime: DiagnosticsMetrics,
): NonNullable<SubscriptionOptions["onAuditHealth"]> {
  return (event, metadata) => {
    if (!isInternalDiagnosticEventMetadata(metadata)) {
      return;
    }
    for (const outcome of [
      "accepted",
      "rejected_full",
      "rejected_stopped",
      "rejected_invalid",
      "acknowledged",
      "failed",
      "unconfirmed",
      "shutdown",
    ] as const) {
      const value = numericValue(event.rows[outcome]);
      const key = `rows:${outcome}`;
      const previous = runtime.auditHealthBaseline.get(key) ?? 0;
      if (value !== undefined && value >= previous) {
        runtime.auditWriterRowsCounter.add(value - previous, { outcome });
        runtime.auditHealthBaseline.set(key, value);
      }
    }
    for (const [field, counter] of [
      ["retrySchedules", runtime.auditWriterRetriesCounter],
      ["unknownOutcomes", runtime.auditWriterUnknownOutcomesCounter],
      ["maintenanceErrors", runtime.auditWriterMaintenanceErrorsCounter],
    ] as const) {
      const value = numericValue(event[field]);
      const previous = runtime.auditHealthBaseline.get(field) ?? 0;
      if (value !== undefined && value >= previous) {
        counter.add(value - previous);
        runtime.auditHealthBaseline.set(field, value);
      }
    }
    for (const [field, gauge] of [
      ["writers", runtime.auditWritersGauge],
      ["pendingRequests", runtime.auditWriterPendingRequestsGauge],
      ["pendingRows", runtime.auditWriterPendingRowsGauge],
      ["inFlightRows", runtime.auditWriterInFlightRowsGauge],
      ["retryingWriters", runtime.auditWriterRetryingGauge],
      ["bufferedRunStarts", runtime.auditBufferedRunStartsGauge],
      ["pendingRunTerminals", runtime.auditPendingRunTerminalsGauge],
      ["oldestPendingMs", runtime.auditWriterOldestPendingGauge],
      ["oldestBufferedStartMs", runtime.auditOldestBufferedStartGauge],
    ] as const) {
      const value = numericValue(event[field]);
      if (value !== undefined) {
        gauge.record(value);
      }
    }
  };
}

import { asNonNegativeFiniteNumber as numericValue } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawPluginServiceContext } from "../api.js";
import { seconds } from "./prometheus-format.js";
import type { PrometheusMetricStore } from "./prometheus-metric-store.js";

type SubscriptionOptions = NonNullable<
  Parameters<NonNullable<OpenClawPluginServiceContext["internalDiagnostics"]>["onEvent"]>[2]
>;
export type AuditHealthListener = NonNullable<SubscriptionOptions["onAuditHealth"]>;

export function recordAuditHealth(
  store: PrometheusMetricStore,
  event: Parameters<AuditHealthListener>[0],
): void {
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
    if (value !== undefined) {
      store.counterValue(
        "openclaw_audit_writer_rows_total",
        "Process audit writer row units by queue disposition; not persisted or lost database rows.",
        { outcome },
        value,
      );
    }
  }
  for (const [field, name, help] of [
    [
      "retrySchedules",
      "openclaw_audit_writer_retries_total",
      "Audit writer backoff schedules, including maintenance.",
    ],
    [
      "unknownOutcomes",
      "openclaw_audit_writer_unknown_outcomes_total",
      "Audit worker attempts with an unknown outcome; not lost records.",
    ],
    [
      "maintenanceErrors",
      "openclaw_audit_writer_maintenance_errors_total",
      "Reported audit maintenance errors.",
    ],
  ] as const) {
    const value = numericValue(event[field]);
    if (value !== undefined) {
      store.counterValue(name, help, {}, value);
    }
  }
  for (const [field, name, help] of [
    ["writers", "openclaw_audit_writers", "Current audit writers in this process."],
    [
      "pendingRequests",
      "openclaw_audit_writer_pending_requests",
      "Audit writer requests awaiting a terminal disposition, including in-flight work.",
    ],
    [
      "pendingRows",
      "openclaw_audit_writer_pending_rows",
      "Audit writer row units awaiting a terminal disposition, including in-flight work.",
    ],
    [
      "inFlightRows",
      "openclaw_audit_writer_in_flight_rows",
      "Audit row units in a worker operation awaiting its result.",
    ],
    [
      "retryingWriters",
      "openclaw_audit_writer_retrying",
      "Audit writers waiting for retry backoff.",
    ],
    [
      "bufferedRunStarts",
      "openclaw_audit_buffered_run_starts",
      "Buffered run starts not yet accepted by the audit writer.",
    ],
    [
      "pendingRunTerminals",
      "openclaw_audit_pending_run_terminals",
      "Run terminals awaiting audit outcome settlement.",
    ],
  ] as const) {
    store.gauge(name, help, {}, numericValue(event[field]));
  }
  store.gauge(
    "openclaw_audit_writer_oldest_pending_seconds",
    "Oldest unresolved audit queue admission age; not database persistence latency.",
    {},
    seconds(event.oldestPendingMs),
  );
  store.gauge(
    "openclaw_audit_oldest_buffered_start_seconds",
    "Oldest buffered run start age; a long-running run is not necessarily an audit failure.",
    {},
    seconds(event.oldestBufferedStartMs),
  );
}

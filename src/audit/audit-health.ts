import type {
  AuditHealthGauges,
  AuditHealthRowOutcome,
  DiagnosticAuditHealthFields,
} from "../infra/diagnostic-audit-types.js";
import { hasInternalDiagnosticEventInterest } from "../infra/diagnostic-event-listener-presence.js";
import {
  areDiagnosticsEnabledForProcess,
  emitInternalDiagnosticEvent,
} from "../infra/diagnostic-events.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type AuditHealthSource = (now: number) => Partial<AuditHealthGauges>;
type AuditHealthState = {
  sources: Set<AuditHealthSource>;
  rows: DiagnosticAuditHealthFields["rows"];
  retrySchedules: number;
  unknownOutcomes: number;
  maintenanceErrors: number;
  observed: boolean;
  scheduled?: boolean;
};

const state = resolveGlobalSingleton<AuditHealthState>(
  Symbol.for("openclaw.auditHealth.v1"),
  () => ({
    sources: new Set(),
    rows: {
      accepted: 0,
      rejected_full: 0,
      rejected_stopped: 0,
      rejected_invalid: 0,
      acknowledged: 0,
      failed: 0,
      unconfirmed: 0,
      shutdown: 0,
    },
    retrySchedules: 0,
    unknownOutcomes: 0,
    maintenanceErrors: 0,
    observed: false,
  }),
);

export function emitAuditHealthSample(): void {
  if (
    !state.observed ||
    !areDiagnosticsEnabledForProcess() ||
    !hasInternalDiagnosticEventInterest("audit.health", false)
  ) {
    return;
  }
  const gauges: AuditHealthGauges = {
    writers: 0,
    pendingRequests: 0,
    pendingRows: 0,
    inFlightRows: 0,
    retryingWriters: 0,
    oldestPendingMs: 0,
    bufferedRunStarts: 0,
    pendingRunTerminals: 0,
    oldestBufferedStartMs: 0,
  };
  const now = performance.now();
  for (const source of state.sources) {
    const sample = source(now);
    for (const key of [
      "writers",
      "pendingRequests",
      "pendingRows",
      "inFlightRows",
      "retryingWriters",
      "bufferedRunStarts",
      "pendingRunTerminals",
    ] as const) {
      gauges[key] += sample[key] ?? 0;
    }
    gauges.oldestPendingMs = Math.max(gauges.oldestPendingMs, sample.oldestPendingMs ?? 0);
    gauges.oldestBufferedStartMs = Math.max(
      gauges.oldestBufferedStartMs,
      sample.oldestBufferedStartMs ?? 0,
    );
  }
  runWithDiagnosticTraceContext(undefined, () =>
    emitInternalDiagnosticEvent({
      type: "audit.health",
      ...gauges,
      rows: { ...state.rows },
      retrySchedules: state.retrySchedules,
      unknownOutcomes: state.unknownOutcomes,
      maintenanceErrors: state.maintenanceErrors,
    }),
  );
}

export function requestAuditHealthSample(): void {
  if (
    state.scheduled ||
    !areDiagnosticsEnabledForProcess() ||
    !hasInternalDiagnosticEventInterest("audit.health", false)
  ) {
    return;
  }
  state.scheduled = true;
  queueMicrotask(() => {
    state.scheduled = false;
    emitAuditHealthSample();
  });
}

export function registerAuditHealthSource(source: AuditHealthSource): () => void {
  state.observed = true;
  state.sources.add(source);
  requestAuditHealthSample();
  return () => {
    state.sources.delete(source);
    requestAuditHealthSample();
  };
}

export function recordAuditHealthRows(outcome: AuditHealthRowOutcome, rows: number): void {
  state.rows[outcome] += rows;
  requestAuditHealthSample();
}

export function recordAuditHealthAttempt(
  field: "retrySchedules" | "unknownOutcomes" | "maintenanceErrors",
): void {
  state[field] += 1;
  requestAuditHealthSample();
}

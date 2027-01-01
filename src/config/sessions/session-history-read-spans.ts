import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import {
  createQueuedDiagnosticPhaseEmitter,
  type DiagnosticExporterPrivateData,
} from "../../infra/diagnostic-events.js";
import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { capturePostgresTrace } from "../../infra/diagnostic-trace-propagation.js";
import { readProcessClockNs } from "../../infra/process-clock.js";
import type { SessionHistoryWorkerRequest } from "./session-history-types.js";
import type {
  SessionHistoryReadTiming,
  SessionHistoryWorkerRequestOptions,
} from "./session-transcript-worker.types.js";

/** Milliseconds on the process clock. performance.now() starts at a different zero in each thread. */
export function readSharedClockMs(): number {
  return Number(readProcessClockNs()) / 1_000_000;
}

/** Observes one history read for the active request trace; undefined when nothing traces it. */
export function observeSessionHistoryRead(
  read:
    | SessionHistoryWorkerRequest["kind"]
    | NonNullable<SessionHistoryWorkerRequestOptions["diagnosticOperation"]>,
) {
  const trace = getActiveDiagnosticTraceContext();
  if (!trace) {
    return undefined;
  }
  const emitPhase = createQueuedDiagnosticPhaseEmitter();
  if (!emitPhase) {
    return undefined;
  }
  const postgresTrace = capturePostgresTrace(trace);
  if (
    read !== "rpc" &&
    read !== "delta" &&
    read !== "transcript-binding" &&
    !(postgresTrace && getDatabaseEngineInput("agent"))
  ) {
    return undefined;
  }
  const label =
    read === "session-pending-input-history"
      ? "pending-input"
      : read === "session-pending-input-receipts"
        ? "pending-input-receipts"
        : read;
  const queuedAt = readSharedClockMs();
  let epochOffset = 0;
  const emit = (
    phase: "wait_before" | "read" | "wait_after",
    startedAt: number,
    endedAt: number,
    outcome: "ok" | "error" | "unanswered",
    postgres?: DiagnosticExporterPrivateData["postgres"],
  ) => {
    emitPhase(
      {
        name: `session.history.${phase}`,
        startedAt: epochOffset + startedAt,
        endedAt: epochOffset + endedAt,
        durationMs: endedAt - startedAt,
        details: { read: label, outcome, interval: true },
      },
      postgres,
    );
  };
  return {
    postgresTrace,
    finish(
      outcome: "ok" | "error",
      timing: SessionHistoryReadTiming | undefined,
      ownsRead: boolean,
    ) {
      const receivedAt = readSharedClockMs();
      // One offset for the whole read, so that each span starts where the previous one ends.
      epochOffset = Date.now() - receivedAt;
      if (!timing) {
        // Refused, cancelled or timed out: no worker clock says where the time went.
        emit("wait_before", queuedAt, receivedAt, "unanswered");
        return;
      }
      emit("wait_before", queuedAt, timing.startedAt, outcome);
      emit(
        "read",
        timing.startedAt,
        timing.endedAt,
        outcome,
        ownsRead && postgresTrace && timing.postgres
          ? {
              ...timing.postgres,
              traceparent: postgresTrace.traceparent,
              ...(outcome === "error" && { failed: true as const }),
            }
          : undefined,
      );
      emit("wait_after", timing.endedAt, receivedAt, outcome);
    },
  };
}

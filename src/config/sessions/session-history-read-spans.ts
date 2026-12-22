import { createQueuedDiagnosticPhaseEmitter } from "../../infra/diagnostic-events.js";
import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import type { SessionHistoryReadTiming } from "./session-transcript-worker.types.js";

/** Milliseconds on the process clock. performance.now() starts at a different zero in each thread. */
export function readSharedClockMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

/** Observes one history read for the active request trace; undefined when nothing traces it. */
export function observeSessionHistoryRead() {
  if (!getActiveDiagnosticTraceContext()) {
    return undefined;
  }
  const emitPhase = createQueuedDiagnosticPhaseEmitter();
  if (!emitPhase) {
    return undefined;
  }
  const queuedAt = readSharedClockMs();
  const emit = (
    phase: "wait_before" | "read" | "wait_after",
    startedAt: number,
    endedAt: number,
    outcome: "ok" | "error" | "unanswered",
  ) => {
    const epochOffset = Date.now() - readSharedClockMs();
    emitPhase({
      name: `session.history.${phase}`,
      startedAt: epochOffset + startedAt,
      endedAt: epochOffset + endedAt,
      durationMs: endedAt - startedAt,
      details: { outcome, interval: true },
    });
  };
  return {
    finish(outcome: "ok" | "error", timing: SessionHistoryReadTiming | undefined) {
      const receivedAt = readSharedClockMs();
      if (!timing) {
        // Refused, cancelled or timed out: no worker clock says where the time went.
        emit("wait_before", queuedAt, receivedAt, "unanswered");
        return;
      }
      emit("wait_before", queuedAt, timing.startedAt, outcome);
      emit("read", timing.startedAt, timing.endedAt, outcome);
      emit("wait_after", timing.endedAt, receivedAt, outcome);
    },
  };
}

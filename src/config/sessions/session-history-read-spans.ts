import { createQueuedDiagnosticPhaseEmitter } from "../../infra/diagnostic-events.js";
import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { readProcessClockNs } from "../../infra/process-clock.js";
import type { SessionHistoryWorkerRequest } from "./session-history-types.js";
import type { SessionHistoryReadTiming } from "./session-transcript-worker.types.js";

/** Milliseconds on the process clock. performance.now() starts at a different zero in each thread. */
export function readSharedClockMs(): number {
  return Number(readProcessClockNs()) / 1_000_000;
}

/** Observes one history read for the active request trace; undefined when nothing traces it. */
export function observeSessionHistoryRead(read: SessionHistoryWorkerRequest["kind"]) {
  if (!getActiveDiagnosticTraceContext()) {
    return undefined;
  }
  const emitPhase = createQueuedDiagnosticPhaseEmitter();
  if (!emitPhase) {
    return undefined;
  }
  const queuedAt = readSharedClockMs();
  let epochOffset = 0;
  const emit = (
    phase: "wait_before" | "read" | "wait_after",
    startedAt: number,
    endedAt: number,
    outcome: "ok" | "error" | "unanswered",
  ) => {
    emitPhase({
      name: `session.history.${phase}`,
      startedAt: epochOffset + startedAt,
      endedAt: epochOffset + endedAt,
      durationMs: endedAt - startedAt,
      details: { read, outcome, interval: true },
    });
  };
  return {
    finish(outcome: "ok" | "error", timing: SessionHistoryReadTiming | undefined) {
      const receivedAt = readSharedClockMs();
      // One offset for the whole read, so that each span starts where the previous one ends.
      epochOffset = Date.now() - receivedAt;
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

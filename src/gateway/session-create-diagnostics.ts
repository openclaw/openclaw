import { performance } from "node:perf_hooks";
import type { SessionEntryCreationPhase } from "../config/sessions/session-accessor.types.js";
import {
  areDiagnosticsEnabledForProcess,
  createQueuedDiagnosticPhaseEmitter,
} from "../infra/diagnostic-events.js";
import { createStageTimingTracker } from "../shared/stage-timing.js";
import { createPhaseTimings, emitRecordedPhaseTimings } from "./server-methods/phase-timings.js";
import { sessionLog } from "./server-methods/sessions-shared.js";

export type SessionCreatePhase =
  | SessionEntryCreationPhase
  | "preflight"
  | "skillLibrary"
  | "modelAccountAccess"
  | "recordingInspection"
  | "mentions"
  | "deviceFolder"
  | "projectResolve"
  | "filesystemRoot"
  | "admission"
  | "lifecycleAdmission"
  | "targetPreparation"
  | "worktree"
  | "effects"
  | "initialTurn"
  | "response"
  | "handlerExit";

export function startSessionCreateDiagnostics() {
  const emit = createQueuedDiagnosticPhaseEmitter();
  const logEnabled = areDiagnosticsEnabledForProcess() && sessionLog.isEnabled("warn");
  if (!logEnabled && !emit) {
    return undefined;
  }
  let checkpoint = performance.now();
  const startedAt = checkpoint;
  const timing = createStageTimingTracker(() => checkpoint);
  const phaseTimings = emit ? createPhaseTimings<SessionCreatePhase>(true) : undefined;
  let phase: SessionCreatePhase = "preflight";
  const mark = (next: SessionCreatePhase) => {
    const previous = checkpoint;
    checkpoint = performance.now();
    if (phaseTimings && checkpoint > previous) {
      phaseTimings.add(phase, previous, checkpoint);
    }
    timing.mark(phase);
    phase = next;
  };
  return {
    mark,
    [Symbol.dispose]() {
      mark("handlerExit");
      if (emit && phaseTimings) {
        emitRecordedPhaseTimings(emit, "sessions.create", phaseTimings, startedAt, checkpoint);
      }
      const snapshot = timing.snapshot();
      if (
        snapshot.totalMs < 1_000 ||
        !areDiagnosticsEnabledForProcess() ||
        !sessionLog.isEnabled("warn")
      ) {
        return;
      }
      const phaseDurationsMs: Record<string, number> = {};
      for (const stage of snapshot.stages) {
        phaseDurationsMs[stage.name] = (phaseDurationsMs[stage.name] ?? 0) + stage.durationMs;
      }
      const fields = { elapsedMs: snapshot.totalMs, phaseDurationsMs };
      try {
        sessionLog.warn("slow session create", fields);
      } catch {}
    },
  };
}

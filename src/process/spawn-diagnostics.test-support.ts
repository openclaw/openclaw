import { vi } from "vitest";
import {
  onDiagnosticEvent,
  resetDiagnosticEventsForTest,
  setDiagnosticsEnabledForProcess,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { emitChildProcessSpawnSample } from "./spawn-diagnostics.js";

export function captureChildProcessSpawnDiagnostics() {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  resetDiagnosticEventsForTest();
  setDiagnosticsEnabledForProcess(false);
  emitChildProcessSpawnSample();
  setDiagnosticsEnabledForProcess(true);
  const events: Extract<DiagnosticEventPayload, { type: "diagnostic.child_process.spawn" }>[] = [];
  const unsubscribe = onDiagnosticEvent((event) => {
    if (event.type === "diagnostic.child_process.spawn") {
      events.push(event);
    }
  });

  return {
    events,
    sampleAt(time: number) {
      now = time;
      emitChildProcessSpawnSample();
    },
    stop() {
      unsubscribe();
      setDiagnosticsEnabledForProcess(false);
      emitChildProcessSpawnSample();
      resetDiagnosticEventsForTest();
    },
  };
}

import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { sessionLog } from "./server-methods/sessions-shared.js";
import { startSessionCreateDiagnostics } from "./session-create-diagnostics.js";

let previousDiagnostics: boolean;
beforeEach(() => {
  previousDiagnostics = areDiagnosticsEnabledForProcess();
});
afterEach(() => {
  setDiagnosticsEnabledForProcess(previousDiagnostics);
  vi.restoreAllMocks();
});

test("disabled creation diagnostics return no collector", () => {
  setDiagnosticsEnabledForProcess(false);
  expect(startSessionCreateDiagnostics()).toBeUndefined();
});

test("creation failures retain phase totals without letting logging replace the error", () => {
  setDiagnosticsEnabledForProcess(true);
  vi.spyOn(sessionLog, "isEnabled").mockReturnValue(true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(sessionLog, "warn").mockImplementation(() => {
    throw new Error("sink unavailable");
  });
  const failure = new Error("creation failed");
  expect(() => {
    using diagnostics = startSessionCreateDiagnostics();
    now = 20;
    diagnostics?.mark("admission");
    now = 1_120;
    diagnostics?.mark("entry");
    now = 1_140;
    diagnostics?.mark("admission");
    now = 1_240;
    throw failure;
  }).toThrow(failure);
  expect(log).toHaveBeenCalledExactlyOnceWith("slow session create", {
    elapsedMs: 1_240,
    phaseDurationsMs: { preflight: 20, admission: 1_200, entry: 20 },
  });
});

test("emits diagnostic phase spans for session create phases even when warn logging is off", async () => {
  setDiagnosticsEnabledForProcess(true);
  vi.spyOn(sessionLog, "isEnabled").mockReturnValue(false);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const phases: Array<{ name: string; durationMs: number | undefined }> = [];
  const unsubscribe = onTrustedInternalDiagnosticEvent(
    (event: DiagnosticEventPayload) => {
      if (event.type === "diagnostic.phase.completed") {
        phases.push({ name: event.name, durationMs: event.durationMs });
      }
    },
    { include: ["diagnostic.phase.completed"] },
  );
  try {
    using diagnostics = startSessionCreateDiagnostics();
    expect(diagnostics).toBeDefined();
    now = 15;
    diagnostics?.mark("projectResolve");
    now = 95;
    diagnostics?.mark("admission");
    now = 140;
  } finally {
    await waitForDiagnosticEventsDrained();
    unsubscribe();
  }
  expect(phases).toEqual([
    { name: "sessions.create.preflight", durationMs: 15 },
    { name: "sessions.create.projectResolve", durationMs: 80 },
    { name: "sessions.create.admission", durationMs: 45 },
  ]);
});

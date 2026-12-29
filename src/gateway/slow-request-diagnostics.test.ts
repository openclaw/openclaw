import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vitest";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { startSlowRequestDiagnostics } from "./slow-request-diagnostics.js";

let previousDiagnostics: boolean;
let clock = 0;
let now: MockInstance<() => number>;
const log = { isEnabled: vi.fn(() => true), warn: vi.fn() };
const start = (phase = "setup", details?: () => Record<string, unknown>, operation = "test") =>
  startSlowRequestDiagnostics(log, "slow request", operation, phase, details);
beforeEach(() => {
  previousDiagnostics = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  clock = 0;
  log.isEnabled.mockReset().mockReturnValue(true);
  log.warn.mockReset();
  now = vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
  setDiagnosticsEnabledForProcess(previousDiagnostics);
  vi.restoreAllMocks();
});

test.each(["disabled", "muted", "fast", "slow"])("slow request diagnostics: %s", (mode) => {
  setDiagnosticsEnabledForProcess(mode !== "disabled");
  log.isEnabled.mockReturnValue(mode !== "muted");
  {
    using diagnostics = start();
    expect(Boolean(diagnostics)).toBe(mode !== "disabled" && mode !== "muted");
    clock = mode === "slow" ? 1_000 : 999.9;
  }
  expect(log.warn).toHaveBeenCalledTimes(mode === "slow" ? 1 : 0);
  if (mode === "disabled" || mode === "muted") {
    expect(now).not.toHaveBeenCalled();
  }
});

test("failed requests sum bounded nested waits and keep their trace when the sink throws", () => {
  const trace = createDiagnosticTraceContext();
  log.warn.mockImplementation(() => {
    expect(getActiveDiagnosticTraceContext()).toBe(trace);
    throw new Error("sink failed");
  });
  const failure = new Error("request failed");
  expect(() => {
    using diagnostics = runWithDiagnosticTraceContext(trace, () =>
      startSlowRequestDiagnostics<"accessFacts" | "projectionReadiness">(
        log,
        "slow request",
        "test",
        "accessFacts",
        undefined,
        ["rows"],
      ),
    );
    expect(diagnostics?.observeSpan("private-session-key")).toBeUndefined();
    const rows = diagnostics?.observeSpan("rows");
    clock = 600;
    rows?.();
    diagnostics?.mark("projectionReadiness");
    clock = 800;
    diagnostics?.mark("accessFacts");
    clock = 1_200;
    throw failure;
  }).toThrow(failure);
  expect(log.warn).toHaveBeenCalledExactlyOnceWith("slow request", {
    operation: "test",
    elapsedMs: 1_200,
    phaseDurationsMs: { accessFacts: 1_000, projectionReadiness: 200, "detail.rows": 600 },
  });
});

test("subscribers can measure fast stages without enabling logs or exposing request details", () => {
  setDiagnosticsEnabledForProcess(false);
  const events: unknown[] = [];
  const listener = (event: unknown) => events.push(event);
  const stages = channel("openclaw.gateway.request.stages");
  const details = vi.fn(() => ({ sessionKey: "private" }));
  log.isEnabled.mockReturnValue(false);
  stages.subscribe(listener);
  try {
    using timing = start("resolve", details, "sessions.diff");
    clock = 2;
    timing?.mark("git");
    clock = 7;
  } finally {
    stages.unsubscribe(listener);
  }
  expect(events).toEqual([
    { operation: "sessions.diff", elapsedMs: 7, phaseDurationsMs: { resolve: 2, git: 5 } },
  ]);
  expect(details).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

test("emits diagnostic phase spans for stages and observed spans when a phase listener is subscribed", async () => {
  setDiagnosticsEnabledForProcess(true);
  log.isEnabled.mockReturnValue(false);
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
    using timing = startSlowRequestDiagnostics<"load" | "read">(
      log,
      "slow request",
      "sessions.files.list",
      "load",
      undefined,
      ["touchedFiles"],
    );
    expect(timing).toBeDefined();
    const endTouched = timing?.observeSpan("touchedFiles");
    clock = 40;
    endTouched?.();
    clock = 50;
    timing?.mark("read");
    clock = 120;
  } finally {
    await waitForDiagnosticEventsDrained();
    unsubscribe();
  }
  expect(phases).toEqual([
    { name: "sessions.files.list.detail.touchedFiles", durationMs: 40 },
    { name: "sessions.files.list.load", durationMs: 50 },
    { name: "sessions.files.list.read", durationMs: 70 },
  ]);
});

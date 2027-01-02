import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { createAgentTurnTimingTracker } from "./agent-runner-turn-timing.js";
import { createReplyHotPathTimingTracker } from "./dispatch-from-config.timing.js";
import { createReplyTimingTracker, isReplyProfilerEnabled } from "./reply-timing-tracker.js";

const subsystemWarn = vi.hoisted(() => vi.fn());
const subsystemInfo = vi.hoisted(() => vi.fn());
const identity = { runId: "run-1", sessionId: "session-1", sessionKey: "agent:main" };
const warn = vi.fn();
let nowMs: number;
const advance = (ms: number) => {
  nowMs += ms;
};
const span = (name: string, ms: number) => ({ name, durationMs: ms, elapsedMs: ms });
const executionSpan = (name: string, ms: number) => ({ ...span(name, ms), kind: "execution" });
const summary = (details: object, totalMs = 1_500) => ({ ...details, totalMs, spans: [] });
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: subsystemWarn, info: subsystemInfo }),
}));

beforeEach(() => {
  nowMs = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  [subsystemWarn, subsystemInfo, warn].forEach((mock) => mock.mockReset());
});
afterEach(restoreMocksAndEnvs);

it.each([
  [false, 5_000],
  [true, 500],
] as const)("logs once at the profiling=%s threshold", (enabled, duration) => {
  vi.stubEnv("OPENCLAW_DIAGNOSTICS", enabled ? "reply.profiler" : "");
  const tracker = createReplyTimingTracker({ log: { warn }, enabled: isReplyProfilerEnabled() });
  const log = () =>
    tracker.logIfSlow({ message: "reply timings", outcome: "completed", details: identity });
  log();
  expect(warn).not.toHaveBeenCalled();
  tracker.measureSync("prepare", () => advance(duration));
  log();
  log();
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("stages=prepare:"),
    expect.objectContaining({
      ...identity,
      outcome: "completed",
      spans: [span("prepare", duration)],
    }),
  );
});

it.each([
  {
    label: "completed",
    outcome: "completed" as const,
    error: undefined,
    stageMs: undefined,
    level: "info" as const,
  },
  {
    label: "completed with error",
    outcome: "completed" as const,
    error: "degraded",
    stageMs: undefined,
    level: "warn" as const,
  },
  {
    label: "completed with slow stage",
    outcome: "completed" as const,
    error: undefined,
    stageMs: 600,
    level: "warn" as const,
  },
  {
    label: "failed",
    outcome: "error" as const,
    error: "boom",
    stageMs: undefined,
    level: "warn" as const,
  },
])("logs profiling $label turn timings at $level", ({ outcome, error, stageMs, level }) => {
  const tracker = createAgentTurnTimingTracker({ profilerEnabled: true });
  if (stageMs === undefined) {
    advance(1_500);
  } else {
    tracker.measureSync("prepare", () => advance(stageMs));
  }
  tracker.logIfSlow({
    ...identity,
    outcome,
    ...(error ? { error } : {}),
  });

  const expected = {
    message: expect.stringContaining(`outcome=${outcome}`),
    details: {
      ...identity,
      outcome,
      ...(error ? { error } : {}),
      totalMs: stageMs ?? 1_500,
      spans: stageMs === undefined ? [] : [span("prepare", stageMs)],
    },
  };
  if (level === "info") {
    expect(subsystemInfo).toHaveBeenCalledExactlyOnceWith(expected.message, expected.details);
    expect(subsystemWarn).not.toHaveBeenCalled();
  } else {
    expect(subsystemWarn).toHaveBeenCalledExactlyOnceWith(expected.message, expected.details);
    expect(subsystemInfo).not.toHaveBeenCalled();
  }
});

it.each([
  {
    label: "healthy turn with enclosing execution spans",
    preparationMs: 40,
    executionMs: 2_000,
    outcome: "completed" as const,
    level: "info" as const,
  },
  {
    label: "slow preparation inside execution",
    preparationMs: 800,
    executionMs: 2_000,
    outcome: "completed" as const,
    level: "warn" as const,
  },
  {
    label: "completed turn with an error",
    preparationMs: 40,
    executionMs: 2_000,
    outcome: "completed" as const,
    error: "provider failed",
    level: "warn" as const,
  },
  {
    label: "failed turn",
    preparationMs: 40,
    executionMs: 2_000,
    outcome: "error" as const,
    error: "boom",
    level: "warn" as const,
  },
])(
  "logs $label at $level from the production span composition",
  async ({ preparationMs, executionMs, outcome, error, level }) => {
    const tracker = createAgentTurnTimingTracker({ profilerEnabled: true });
    await tracker.measureExecution("model_fallback", async () => {
      await tracker.measureExecution("embedded_run", async () => {
        await tracker.measure("fallback_prepare_harness", () => advance(preparationMs));
        advance(executionMs);
      });
    });
    tracker.logIfSlow({ ...identity, outcome, ...(error ? { error } : {}) });

    const totalMs = preparationMs + executionMs;
    const expected = {
      message: expect.stringContaining(`outcome=${outcome} totalMs=${totalMs}`),
      details: {
        ...identity,
        outcome,
        ...(error ? { error } : {}),
        totalMs,
        spans: [
          span("fallback_prepare_harness", preparationMs),
          executionSpan("embedded_run", totalMs),
          executionSpan("model_fallback", totalMs),
        ],
      },
    };
    if (level === "info") {
      expect(subsystemInfo).toHaveBeenCalledExactlyOnceWith(expected.message, expected.details);
      expect(subsystemWarn).not.toHaveBeenCalled();
    } else {
      expect(subsystemWarn).toHaveBeenCalledExactlyOnceWith(expected.message, expected.details);
      expect(subsystemInfo).not.toHaveBeenCalled();
    }
  },
);

it("keeps agent milestones repeatable without reopening the terminal log", () => {
  vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1_500);
  const tracker = createAgentTurnTimingTracker({ profilerEnabled: true });

  tracker.logMilestoneIfSlow({ ...identity, milestone: "model_started" });
  tracker.logMilestoneIfSlow({ ...identity, milestone: "" });
  const terminal = { ...identity, outcome: "error" as const, error: "failed" };
  const privateFields = { milestone: "unexpected", token: "secret" };
  tracker.logIfSlow({ ...terminal, ...privateFields });
  tracker.logIfSlow({ ...identity, outcome: "completed" });

  expect(subsystemWarn.mock.calls.map(([, details]) => details)).toEqual([
    summary({ ...identity, milestone: "model_started" }),
    summary({ ...identity, milestone: "" }),
    summary({ ...identity, outcome: "error", error: "failed" }),
  ]);
  expect(JSON.stringify(subsystemWarn.mock.calls)).not.toMatch(/secret|unexpected/);
});

it("preserves dispatch timing messages and structured details", () => {
  vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1_500);
  const tracker = createReplyHotPathTimingTracker({ profilerEnabled: true });
  const context = {
    channel: "telegram",
    runId: "run-1",
    sessionId: "session-1",
    outcome: "skipped" as const,
  };
  const details = { ...context, token: "secret" };
  tracker.logIfSlow(details);
  tracker.logIfSlow(context);

  expect(subsystemWarn).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    summary({
      ...context,
      messageId: undefined,
      sessionKey: undefined,
      reason: undefined,
    }),
  );
  expect(JSON.stringify(subsystemWarn.mock.calls)).not.toContain("secret");
});

it.each([false, true])(
  "logs first execution observations only (slow admission=%s)",
  (slowAdmission) => {
    const agent = createAgentTurnTimingTracker();
    const dispatch = createReplyHotPathTimingTracker();
    const phase = (value: Parameters<typeof agent.logExecutionPhaseIfSlow>[0]["phase"]) =>
      agent.logExecutionPhaseIfSlow({ ...identity, phase: value });
    agent.logMilestoneIfSlow({ ...identity, milestone: "before_embedded_run" });
    phase(slowAdmission ? "runner_entered" : "turn_accepted");
    phase("model_call_started");
    expect(subsystemWarn).not.toHaveBeenCalled();
    nowMs = slowAdmission ? 21_000 : 20_000;
    if (slowAdmission) {
      phase("turn_accepted");
      nowMs = 24_000;
    }
    phase("assistant_output_started");
    phase("tool_execution_started");
    const outputMs = nowMs;
    nowMs = 30_000;
    phase("tool_execution_started");
    agent.logIfSlow({ ...identity, outcome: "completed" });
    dispatch.logIfSlow({ channel: "webchat", outcome: "completed" });
    expect(subsystemWarn.mock.calls.map(([, details]) => details)).toEqual(
      slowAdmission ? [summary({ ...identity, milestone: "turn_accepted" }, 21_000)] : [],
    );
    expect(subsystemInfo.mock.calls.map(([, details]) => details)).toEqual([
      summary({ ...identity, milestone: "assistant_output_started" }, outputMs),
      summary({ ...identity, milestone: "tool_execution_started" }, outputMs),
    ]);
  },
);

it("reports slow dispatch preparation and early cancellation without profiling", async () => {
  const tracker = createReplyHotPathTimingTracker();
  await tracker.measure("reply.load_reply_resolver", () => advance(5_000));
  tracker.logPreparationIfSlow({ channel: "webchat", sessionKey: "agent:main" });
  tracker.logIfSlow(
    { channel: "webchat", outcome: "skipped", reason: "reply_operation_aborted" },
    { beforeReplyResolver: true },
  );

  expect(subsystemWarn.mock.calls.map((call) => call[1])).toMatchObject([
    {
      channel: "webchat",
      sessionKey: "agent:main",
      outcome: "milestone",
      reason: "before_reply_resolver",
      totalMs: 5_000,
      spans: [span("reply.load_reply_resolver", 5_000)],
    },
    { outcome: "skipped", reason: "reply_operation_aborted", totalMs: 5_000 },
  ]);
});

import { channel } from "node:diagnostics_channel";
import { totalmem } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { recordCommandPoll } from "../agents/command-poll-backoff.js";
import { createAgentEventAuditRecorder } from "../audit/agent-event-audit.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  onDiagnosticEvent,
  onInternalDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  registerDiagnosticExporterListener,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  runWithParticipantProcessingTrace,
} from "../infra/diagnostic-trace-context.js";
import * as workerCpu from "../infra/worker-cpu.js";
import * as workerMessages from "../infra/worker-message-metrics.js";
import * as spawnDiagnostics from "../process/spawn-diagnostics.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { expectCallCount as expectCalls } from "../test-utils/mock-call-assertions.js";
import { emitMessageProcessedDiagnosticEvent } from "./diagnostic-message-content.js";
import * as runActivity from "./diagnostic-run-activity.js";
import {
  getDiagnosticSessionState,
  isDiagnosticSessionStateCurrent,
} from "./diagnostic-session-state.js";
import * as stabilityBundle from "./diagnostic-stability-bundle.js";
import * as stability from "./diagnostic-stability.js";
import {
  diagnosticLogger,
  logMessageDispatchCompleted,
  logMessageDispatchStarted,
  logMessageQueued,
  logSessionStateChange,
  logWebhookReceived,
  startGatewayDiagnosticHeartbeat,
  stopGatewayDiagnosticHeartbeat,
} from "./diagnostic.js";
import { resetDiagnosticStateForTest } from "./diagnostic.test-support.js";
import { createDiagnosticMessageLifecycle } from "./message-lifecycle.js";

function heartbeatOptions() {
  return {
    emitMemorySample: vi.fn(),
    sampleLiveness: vi.fn(() => null),
    getConfig: vi.fn(() => ({})),
    recoverStuckSession: vi.fn(),
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
function heartbeatFixture(internal = false, startedAt = Date.now()) {
  const clock = createGatewaySchedulerClock(startedAt);
  const scheduler = createTestGatewayScheduler(clock.clock);
  const events: DiagnosticEventPayload[] = [];
  cleanups.push(
    (internal ? onInternalDiagnosticEvent : onDiagnosticEvent)((event) => events.push(event)),
    () => scheduler.stop(),
  );
  return { clock, scheduler, events };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  clearRuntimeConfigSnapshot();
  resetDiagnosticStateForTest();
  setDiagnosticsEnabledForProcess(true);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("coalesces diagnostic heartbeats after sleep", async () => {
  const startedAt = Date.now();
  const { clock, scheduler, events } = heartbeatFixture(false, startedAt);
  const heartbeats = () => events.filter((event) => event.type === "diagnostic.heartbeat");
  scheduler.schedule({ id: "pending-work", atMs: startedAt + 60_000, run: () => {} });
  startGatewayDiagnosticHeartbeat(scheduler, {}, { sampleLiveness: () => null });
  logMessageQueued({ sessionKey: "diagnostic-schedule", source: "test" });
  await clock.advanceBy(30_000);
  await clock.advanceBy(120_000);
  await waitForDiagnosticEventsDrained();
  expect(heartbeats()).toHaveLength(2);
  stopGatewayDiagnosticHeartbeat();
  await clock.advanceBy(120_000);
  await waitForDiagnosticEventsDrained();
  expect(heartbeats()).toHaveLength(2);
});

it("samples quiet audit buffers on heartbeat without public events or early persistence", async () => {
  const { clock, scheduler, events: publicEvents } = heartbeatFixture();
  const events: DiagnosticEventPayload[] = [];
  cleanups.push(
    registerDiagnosticExporterListener(
      () => {},
      { include: [] },
      { includePrivateData: false, onAuditHealth: (event) => events.push(event) },
    ),
  );
  let monotonic = 100;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const record = vi.fn(() => true);
  const recorder = createAgentEventAuditRecorder({
    getConfig: () => ({}),
    writer: {
      ready: Promise.resolve(),
      record,
      recordRun: record,
      recordExecutionIdentity: () => true,
      recordExecutionDecision: () => true,
      recordExecutionDecisionWork: () => true,
      stop: async () => {},
    },
  });
  cleanups.push(() => recorder.stop());
  startGatewayDiagnosticHeartbeat(scheduler, {}, heartbeatOptions());
  await Promise.resolve();
  await waitForDiagnosticEventsDrained();
  const registrationSamples = events.filter((event) => event.type === "audit.health").length;
  runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
    recorder.record({
      runId: "private-buffered-run",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    }),
  );
  expect(events.filter((event) => event.type === "audit.health")).toHaveLength(registrationSamples);
  await Promise.resolve();
  await waitForDiagnosticEventsDrained();
  const audit = () => events.filter((event) => event.type === "audit.health");
  expect(audit()).toHaveLength(registrationSamples + 1);
  expect(audit().at(-1)?.bufferedRunStarts).toBe(1);
  expect(audit().at(-1)?.trace).toBeUndefined();
  const firstCount = audit().length;
  monotonic = 350;
  await clock.advanceBy(30_000);
  await waitForDiagnosticEventsDrained();
  expect(audit()).toHaveLength(firstCount + 1);
  expect(audit().at(-1)?.oldestBufferedStartMs).toBe(250);
  expect(record).not.toHaveBeenCalled();
  expect(JSON.stringify(audit())).not.toContain("private-buffered-run");
  expect(publicEvents.filter((event) => event.type === "audit.health")).toEqual([]);

  setDiagnosticsEnabledForProcess(false);
  await clock.advanceBy(30_000);
  await waitForDiagnosticEventsDrained();
  expect(audit()).toHaveLength(firstCount + 1);
  setDiagnosticsEnabledForProcess(true);
  monotonic = 450;
  await clock.advanceBy(30_000);
  await waitForDiagnosticEventsDrained();
  expect(audit().at(-1)?.oldestBufferedStartMs).toBe(350);
  expect(record).not.toHaveBeenCalled();
});

const MAX_DIAGNOSTIC_CONTENT_CHARS = 128 * 1024;

it.each([false, true])(
  "retains an explicitly captured processed trace in participant scope %s",
  async (participant) => {
    const events: DiagnosticEventPayload[] = [];
    cleanups.push(onDiagnosticEvent((event) => events.push(event)));
    const captured = createDiagnosticTraceContext();
    const active = createDiagnosticTraceContext();
    runWithDiagnosticTraceContext(active, () => {
      const emit = () =>
        emitMessageProcessedDiagnosticEvent({
          channel: "test",
          outcome: "completed",
          trace: captured,
        });
      return participant ? runWithParticipantProcessingTrace(emit) : emit();
    });
    await waitForDiagnosticEventsDrained();
    expect(events.filter((event) => event.type === "message.processed")).toMatchObject([
      { trace: captured },
    ]);
  },
);

it.each([false, true])(
  "keeps resolver dispatch internal with a matching trace (participant: %s)",
  async (participant) => {
    const events = vi.fn<Parameters<typeof onInternalDiagnosticEvent>[0]>();
    cleanups.push(
      onInternalDiagnosticEvent(events, {
        include: ["message.dispatch.started", "message.dispatch.completed"],
      }),
    );
    const turn = createDiagnosticTraceContext();
    runWithDiagnosticTraceContext(turn, () => {
      const dispatch = () => {
        logMessageDispatchStarted({ channel: "slack", source: "replyResolver" });
        logMessageDispatchCompleted({
          channel: "slack",
          source: "replyResolver",
          outcome: "completed",
          durationMs: 1,
        });
      };
      return participant ? runWithParticipantProcessingTrace(dispatch) : dispatch();
    });
    await waitForDiagnosticEventsDrained();
    const trace = participant ? { traceId: turn.traceId, parentSpanId: turn.spanId } : turn;
    const metadata = { internal: true, trusted: false };
    expect(events.mock.calls).toMatchObject([
      [{ type: "message.dispatch.started", source: "replyResolver", trace }, metadata],
      [{ type: "message.dispatch.completed", source: "replyResolver", trace }, metadata],
    ]);
    expect(events.mock.calls[1]?.[0].trace).toEqual(events.mock.calls[0]?.[0].trace);
  },
);

it("bounds captured content and preserves ingesting-agent attribution on dispatch", () => {
  setRuntimeConfigSnapshot({ diagnostics: { otel: { enabled: true, captureContent: true } } });
  const oversizedContent = `${"x".repeat(MAX_DIAGNOSTIC_CONTENT_CHARS - 1)}🚀tail`;
  const captured: Array<{ userPrompt?: string; finalResponse?: string }> = [];
  const agents: Array<string | undefined> = [];
  cleanups.push(
    onDiagnosticEvent((event) => {
      if (event.type === "message.processed") {
        agents.push(event.agentId);
      }
    }),
    onTrustedInternalDiagnosticEvent((event, _metadata, privateData) => {
      if (event.type === "message.processed" && privateData.messageContent) {
        captured.push(privateData.messageContent);
      }
    }),
  );
  const lifecycle = createDiagnosticMessageLifecycle({
    enabled: true,
    channel: "test",
    source: "test",
    trackSessionState: false,
    sessionKey: "agent:main:lifecycle",
    agentId: "main",
    userPrompt: oversizedContent,
  });
  lifecycle.markProcessed("completed", { finalResponse: oversizedContent });

  expect(captured).toHaveLength(1);
  expect(agents).toEqual(["main"]);
  for (const value of [captured[0]?.userPrompt, captured[0]?.finalResponse]) {
    expect(value?.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CONTENT_CHARS);
    expect(value?.charCodeAt((value?.length ?? 0) - 1)).not.toBe(0xd83d);
  }
});

it("preserves independent poll-backoff policy when diagnostic observation stops", () => {
  const session = { sessionKey: "diagnostic-tool-history" };
  const state = getDiagnosticSessionState(session);
  expect(recordCommandPoll(state, "fixture-command", false).retryInMs).toBe(5_000);
  expect(recordCommandPoll(state, "fixture-command", false).retryInMs).toBe(10_000);
  setDiagnosticsEnabledForProcess(false);
  stopGatewayDiagnosticHeartbeat();
  const current = getDiagnosticSessionState(session);
  expect(recordCommandPoll(current, "fixture-command", false).retryInMs).toBe(30_000);
});

it.each(["stop", "abort"] as const)(
  "protects startup memory before diagnostics and stays quiet after %s",
  async (finish) => {
    const { clock, scheduler, events } = heartbeatFixture(true, 0);
    const pressure = channel("openclaw.memory.critical");
    const critical = vi.fn();
    const readMemoryUsage = process.memoryUsage;
    const criticalRss = totalmem();
    Object.assign(
      vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
        ...readMemoryUsage(),
        rss: criticalRss,
      })),
      { rss: () => criticalRss },
    );
    pressure.subscribe(critical);
    cleanups.unshift(() => pressure.unsubscribe(critical));
    const opts = heartbeatOptions();
    setDiagnosticsEnabledForProcess(false);
    startGatewayDiagnosticHeartbeat(scheduler, undefined, opts);
    startGatewayDiagnosticHeartbeat(scheduler, undefined, opts);

    await clock.advanceBy(1_000);
    expect(critical).toHaveBeenCalledTimes(1);
    expectCalls(0, ...Object.values(opts));
    expect(events).toEqual([]);

    setDiagnosticsEnabledForProcess(true);
    startGatewayDiagnosticHeartbeat(scheduler, undefined, opts);
    await clock.advanceBy(28_999);
    expect(critical).toHaveBeenCalledTimes(2);
    expectCalls(0, ...Object.values(opts));
    await clock.advanceBy(1);
    expectCalls(1, opts.emitMemorySample, opts.sampleLiveness, opts.getConfig);
    expect(opts.recoverStuckSession).not.toHaveBeenCalled();
    await waitForDiagnosticEventsDrained();
    const observed = events.length;

    if (finish === "stop") {
      stopGatewayDiagnosticHeartbeat();
    } else {
      scheduler.beginClose();
    }
    await clock.advanceBy(30_000);
    await waitForDiagnosticEventsDrained();
    expect(critical).toHaveBeenCalledTimes(2);
    expectCalls(1, opts.emitMemorySample, opts.sampleLiveness, opts.getConfig);
    expect(events).toHaveLength(observed);
  },
);

it("keeps pressure sampling silent while reconciling diagnostic options", async () => {
  const { clock, scheduler, events } = heartbeatFixture(true);
  const pressure = channel("openclaw.memory.critical");
  const critical = vi.fn();
  const workerSamples = vi.spyOn(workerCpu, "sampleTrackedWorkerMemory");
  const workerMessageSamples = vi.spyOn(workerMessages, "getWorkerMessageMetrics");
  const childSamples = vi.spyOn(spawnDiagnostics, "emitChildProcessSpawnSample");
  const trackActivity = vi.spyOn(runActivity, "startDiagnosticRunActivityTracking");
  const recordStability = vi.spyOn(stability, "startDiagnosticStabilityRecorder");
  const fatalHook = vi.spyOn(stabilityBundle, "installDiagnosticStabilityFatalHook");
  const warn = vi.spyOn(diagnosticLogger, "warn");
  const readMemoryUsage = process.memoryUsage;
  const criticalRss = totalmem();
  Object.assign(
    vi.spyOn(process, "memoryUsage").mockImplementation(() => ({
      ...readMemoryUsage(),
      rss: criticalRss,
    })),
    { rss: () => criticalRss },
  );
  const first = heartbeatOptions();
  const latest = heartbeatOptions();
  const passive = [workerSamples, workerMessageSamples];
  pressure.subscribe(critical);
  cleanups.unshift(() => pressure.unsubscribe(critical));
  setDiagnosticsEnabledForProcess(false);
  startGatewayDiagnosticHeartbeat(scheduler, undefined, first);
  await clock.advanceBy(30_000);
  expect(critical).toHaveBeenCalledTimes(1);
  expect(events).toEqual([]);
  expectCalls(
    0,
    ...Object.values(first),
    ...passive,
    childSamples,
    trackActivity,
    recordStability,
    fatalHook,
    warn,
  );

  setDiagnosticsEnabledForProcess(true);
  startGatewayDiagnosticHeartbeat(scheduler, undefined, first);
  await clock.advanceBy(30_000);
  expect(first.emitMemorySample).toHaveBeenCalledTimes(1);
  await clock.advanceBy(15_000);
  startGatewayDiagnosticHeartbeat(scheduler, undefined, latest);
  await clock.advanceBy(15_000);
  expectCalls(
    1,
    first.emitMemorySample,
    latest.emitMemorySample,
    latest.sampleLiveness,
    latest.getConfig,
  );
  expect(childSamples).toHaveBeenCalledTimes(2);

  setDiagnosticsEnabledForProcess(false);
  startGatewayDiagnosticHeartbeat(scheduler, undefined, latest);
  await waitForDiagnosticEventsDrained();
  const observed = events.length;
  await clock.advanceBy(5 * 60_000);
  await waitForDiagnosticEventsDrained();
  expect(critical).toHaveBeenCalledTimes(5);
  expect(events).toHaveLength(observed);
  expectCalls(0, ...passive, latest.recoverStuckSession);
  expectCalls(1, latest.emitMemorySample, latest.sampleLiveness, latest.getConfig);
  expect(childSamples).toHaveBeenCalledTimes(2);

  setDiagnosticsEnabledForProcess(true);
  startGatewayDiagnosticHeartbeat(scheduler, undefined, latest);
  await clock.advanceBy(30_000);
  expect(latest.emitMemorySample).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("heartbeat delayed"));
  startGatewayDiagnosticHeartbeat(scheduler, { diagnostics: { enabled: false } }, latest);
  await clock.advanceBy(30_000);
  expect(critical).toHaveBeenCalledTimes(7);
  expect(latest.emitMemorySample).toHaveBeenCalledTimes(2);
  expectCalls(0, ...passive, warn);
  expect(childSamples).toHaveBeenCalledTimes(3);

  scheduler.beginClose();
  await scheduler.stop();
  startGatewayDiagnosticHeartbeat(scheduler, undefined, latest);
  await clock.advanceBy(30_000);
  expect(critical).toHaveBeenCalledTimes(7);
  expect(latest.emitMemorySample).toHaveBeenCalledTimes(2);
});

it("retires interrupted diagnostic observations before re-enable without reviving their authority", async () => {
  const { clock, scheduler, events } = heartbeatFixture();
  setDiagnosticsEnabledForProcess(true);
  const session = { sessionKey: "diagnostic-lifecycle", sessionId: "diagnostic-lifecycle" };
  startGatewayDiagnosticHeartbeat(scheduler, {}, { sampleLiveness: () => null });
  logMessageQueued({ ...session, source: "test" });
  logSessionStateChange({ ...session, state: "processing" });
  const generation = getDiagnosticSessionState(session).generation;
  expect(generation).toBeTypeOf("number");
  expect(isDiagnosticSessionStateCurrent({ ...session, generation, state: "processing" })).toBe(
    true,
  );
  setDiagnosticsEnabledForProcess(false);
  startGatewayDiagnosticHeartbeat(scheduler, {}, { sampleLiveness: () => null });
  logSessionStateChange({ ...session, state: "idle" });
  setDiagnosticsEnabledForProcess(true);
  startGatewayDiagnosticHeartbeat(scheduler, {}, { sampleLiveness: () => null });
  logWebhookReceived({ channel: "test" });
  await clock.advanceBy(30_000);
  await waitForDiagnosticEventsDrained();
  expect(events.findLast((event) => event.type === "diagnostic.heartbeat")).toMatchObject({
    active: 0,
    queued: 0,
    waiting: 0,
  });
  logMessageQueued({ ...session, source: "test" });
  logSessionStateChange({ ...session, state: "processing" });
  expect(isDiagnosticSessionStateCurrent({ ...session, generation, state: "processing" })).toBe(
    false,
  );
});

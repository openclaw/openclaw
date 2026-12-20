import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  markManagedWorktreePreparation,
  timeWorktreePreparationPhase,
  withWorktreePreparationTiming,
} from "../../agents/worktrees/preparation-timing.js";
import {
  areDiagnosticsEnabledForProcess,
  onInternalDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../../infra/diagnostic-otel-listener-provenance.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import {
  measureDiagnosticsTimelineSpan as measureSpan,
  measureDiagnosticsTimelineSpanSync as measureSpanSync,
  withDiagnosticsTimelineObserver as observeTimeline,
  transitionAdmissionPhase,
  type AdmissionDiagnostics,
} from "../../infra/diagnostics-timeline.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { startChatSendDiagnostics } from "./chat-send-diagnostics.js";

let previousDiagnostics: boolean;
let clock: number;
function createDiagnostics(info = vi.fn()) {
  return { info, diagnostics: startChatSendDiagnostics({ info }) };
}
function expectLog(info: ReturnType<typeof vi.fn>, message: string) {
  expect(info).toHaveBeenCalledExactlyOnceWith(message);
}
function at(time: number, action?: () => unknown) {
  clock = time;
  return action?.();
}
beforeEach(() => {
  previousDiagnostics = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(false);
  clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
  setDiagnosticsEnabledForProcess(previousDiagnostics);
  vi.restoreAllMocks();
});

test.each([999.9, 1_000])(
  "slow sends remain visible at the 1s threshold with diagnostics disabled (%sms)",
  (elapsedMs) => {
    const { info, diagnostics } = createDiagnostics();
    diagnostics.scope("authority");
    at(elapsedMs, () => diagnostics[Symbol.dispose]());
    expect(info.mock.calls).toEqual(
      elapsedMs < 1_000 ? [] : [["slow chat send 1000ms stage=request authority=1000ms"]],
    );
  },
);

test.each([false, true])(
  "does not format fast-send timings with diagnostics enabled=%s",
  async (enabled) => {
    setDiagnosticsEnabledForProcess(enabled);
    using _ = {
      [Symbol.dispose]: onTrustedInternalDiagnosticEvent(() => {}, {
        include: ["diagnostic.phase.completed"],
      }),
    };
    const { info, diagnostics } = createDiagnostics();
    const round = vi.spyOn(Math, "round");
    diagnostics.scope("authority");
    diagnostics.observeSpan("attempt.tool_catalog", undefined, 40);
    at(100, () => diagnostics.acknowledge());
    diagnostics.observeSpan("workspace", undefined, 20);
    at(200, diagnostics.finish);
    expect(info).not.toHaveBeenCalled();
    expect(round).not.toHaveBeenCalled();
    await waitForDiagnosticEventsDrained();
  },
);

test.each(["startup", "steer", "queued"] as const)(
  "acknowledgement splits overlapping phases into request and %s interval observations",
  async (stage) => {
    setDiagnosticsEnabledForProcess(true);
    const epoch = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => epoch + clock);
    const events: DiagnosticEventPayload[] = [];
    const stop = onTrustedInternalDiagnosticEvent(
      markTrustedOtelDiagnosticListener((event: DiagnosticEventPayload) => events.push(event)),
      { include: ["diagnostic.phase.completed"] },
    );
    using _ = { [Symbol.dispose]: stop };
    const trace = createDiagnosticTraceContext();
    const { info, diagnostics } = runWithDiagnosticTraceContext(trace, () => createDiagnostics());
    const request = diagnostics.scope("persist")!;
    diagnostics.setRunIdentity("synthetic-session", "synthetic-run");
    at(10, () => request.mark("response"));
    const snapshot = diagnostics.scope("snapshot")!;
    at(15, request.finish);
    diagnostics.acknowledge(stage === "queued" ? "startup" : stage);
    diagnostics[Symbol.dispose]();
    const parallel = diagnostics.scope("snapshot")!;
    at(815, parallel.finish);
    at(1_215, () => snapshot.mark("dispatch"));
    at(1_415);
    diagnostics.finish({
      isSteered: () => false,
      isEnqueued: () => stage === "queued",
      isTerminal: () => false,
    });
    expect(events).toEqual([]);
    expectLog(
      info,
      `slow chat send 1400ms stage=${stage} sessionId=synthetic-session runId=synthetic-run ack=15ms snapshot=2000ms dispatch=200ms`,
    );

    at(4_000, () => snapshot.mark("effects"));
    snapshot.finish();
    diagnostics.acknowledge();
    diagnostics.finish();
    expect(diagnostics.scope("worktree")).toBeUndefined();
    await waitForDiagnosticEventsDrained();
    const interval = (name: string, startedAt: number, endedAt: number, phaseStage: string) => ({
      name: `chat.send.${name}`,
      startedAt: epoch + startedAt,
      endedAt: epoch + endedAt,
      durationMs: endedAt - startedAt,
      details: {
        stage: phaseStage,
        sessionId: "synthetic-session",
        runId: "synthetic-run",
        interval: true,
      },
      trace,
    });
    const total = (name: string, durationMs: number, phaseStage: string, intervals: number) => ({
      name: `chat.send.${name}`,
      durationMs,
      details: {
        stage: phaseStage,
        sessionId: "synthetic-session",
        runId: "synthetic-run",
        intervals,
      },
      trace,
    });
    expect(events).toMatchObject([
      interval("persist", 0, 10, "request"),
      interval("response", 10, 15, "request"),
      interval("snapshot", 10, 15, "request"),
      total("persist", 10, "request", 1),
      total("snapshot", 5, "request", 1),
      total("response", 5, "request", 1),
      interval("snapshot", 15, 815, stage),
      interval("snapshot", 15, 1_215, stage),
      interval("dispatch", 1_215, 1_415, stage),
      total("snapshot", 2_000, stage, 2),
      total("dispatch", 200, stage, 1),
    ]);
    expect(info).toHaveBeenCalledOnce();
  },
);

test("phase subscribers outside the trace exporter see one total per phase", async () => {
  setDiagnosticsEnabledForProcess(true);
  const durations = { exporter: 0, trusted: 0, sdk: 0 };
  const sum =
    (key: keyof typeof durations) =>
    (event: DiagnosticEventPayload): void => {
      if (event.type === "diagnostic.phase.completed" && event.name === "chat.send.persist") {
        durations[key] += event.durationMs ?? 0;
      }
    };
  const filter = { include: ["diagnostic.phase.completed"] } as const;
  const stops = [
    onTrustedInternalDiagnosticEvent(markTrustedOtelDiagnosticListener(sum("exporter")), filter),
    onTrustedInternalDiagnosticEvent(sum("trusted"), filter),
    onInternalDiagnosticEvent(sum("sdk"), {
      ...filter,
      includeTrusted: ["diagnostic.phase.completed"],
    }),
  ];
  using _ = { [Symbol.dispose]: () => stops.forEach((stop) => stop()) };
  const clone = vi.spyOn(globalThis, "structuredClone");
  const { diagnostics } = createDiagnostics();
  const persist = diagnostics.scope("persist")!;
  at(10, persist.finish);
  diagnostics.finish();
  await waitForDiagnosticEventsDrained();
  expect(durations).toEqual({ exporter: 20, trusted: 10, sdk: 10 });
  expect(clone).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "diagnostic.phase.completed", name: "chat.send.persist" }),
  );
});

test("aggregate phase totals survive when trace interval detail is truncated", async () => {
  setDiagnosticsEnabledForProcess(true);
  const events: DiagnosticEventPayload[] = [];
  const stop = onTrustedInternalDiagnosticEvent(
    markTrustedOtelDiagnosticListener((event: DiagnosticEventPayload) => events.push(event)),
    { include: ["diagnostic.phase.completed"] },
  );
  using _ = { [Symbol.dispose]: stop };
  const { diagnostics } = createDiagnostics();
  for (let index = 0; index < 256; index += 1) {
    diagnostics.observeSpan("persist.stage", undefined, 1);
  }
  const dispatch = diagnostics.scope("dispatch")!;
  at(clock + 40, dispatch.finish);
  diagnostics.finish();
  await waitForDiagnosticEventsDrained();
  expect(
    events.filter(
      (event) => event.type === "diagnostic.phase.completed" && !event.details?.interval,
    ),
  ).toMatchObject([
    {
      name: "chat.send.dispatch",
      durationMs: 40,
      details: { stage: "request", intervalsTruncated: true },
    },
    {
      name: "chat.send.detail.persist.stage",
      durationMs: 256,
      details: { stage: "request", intervals: 256 },
    },
  ]);
});

test("error unwinding retires scopes without diagnostic failures replacing the send error", async () => {
  const { info, diagnostics } = createDiagnostics(
    vi.fn(() => {
      throw new Error("synthetic diagnostic sink failure");
    }),
  );
  const originalError = new Error("synthetic owner failure");
  const scope = diagnostics.scope("persist")!;
  await expect(async () => {
    try {
      using _ = diagnostics.scope("detail.persist.stage");
      await Promise.resolve();
      at(400);
      throw originalError;
    } finally {
      at(1_200, diagnostics.finish);
    }
  }).rejects.toBe(originalError);
  at(3_000, scope.finish);
  diagnostics.finish();
  expectLog(info, "slow chat send 1200ms stage=request persist=1200ms detail.persist.stage=400ms");
});

test("steer dispatch separates a long prepared reply from preparation", async () => {
  setDiagnosticsEnabledForProcess(true);
  const events: DiagnosticEventPayload[] = [];
  using _ = {
    [Symbol.dispose]: onTrustedInternalDiagnosticEvent((event) => events.push(event), {
      include: ["diagnostic.phase.completed"],
    }),
  };
  const { info, diagnostics } = createDiagnostics();
  at(51, () => diagnostics.acknowledge("steer"));
  const dispatch = diagnostics.scope("dispatch")!;
  dispatch.mark("replyInitialization");
  await observeTimeline(diagnostics.observeSpan, () =>
    measureSpan("auto_reply.dispatch_reply_from_config", () =>
      measureSpan("reply.run_reply_resolver", async () => {
        measureSpanSync("reply.init_session_state", () => at(121));
        dispatch.mark("preparation");
        at(135);
        await measureSpan("reply.run_prepared_reply", async () => at(476_517));
        at(476_537);
      }),
    ),
  );
  diagnostics.finish();
  expectLog(
    info,
    "slow chat send 476486ms stage=steer ack=51ms preparation=14ms replyInitialization=70ms dispatch=20ms run=476382ms detail.auto_reply.dispatch_reply_from_config=476486ms detail.reply.init_session_state=70ms detail.reply.run_prepared_reply=476382ms detail.reply.run_reply_resolver=476486ms",
  );
  await waitForDiagnosticEventsDrained();
  expect(events).toContainEqual(
    expect.objectContaining({
      name: "chat.send.run",
      durationMs: 476_382,
      details: { stage: "steer", intervals: 1 },
    }),
  );
});

test.each(["startup", "queued"] as const)(
  "%s diagnostics stop accounting for a prepared reply at their existing boundary",
  async (stage) => {
    const { info, diagnostics } = createDiagnostics();
    diagnostics.acknowledge();
    const dispatch = diagnostics.scope("dispatch")!;
    dispatch.mark("preparation");
    at(1_100);
    await observeTimeline(diagnostics.observeSpan, () =>
      measureSpan("reply.run_prepared_reply", async () => {
        at(1_200);
        diagnostics.finish({
          isSteered: () => false,
          isEnqueued: () => stage === "queued",
          isTerminal: () => false,
        });
        at(477_582);
      }),
    );
    dispatch.finish();
    diagnostics.finish();
    expectLog(
      info,
      `slow chat send 1200ms stage=${stage} ack=0ms preparation=1100ms dispatch=0ms run=100ms detail.reply.run_prepared_reply=100ms`,
    );
  },
);

test("startup spans stay request-owned and include unfinished parents without timeline logging", async () => {
  const { info: firstLog, diagnostics: first } = createDiagnostics();
  const { info: secondLog, diagnostics: second } = createDiagnostics();
  const resume = createDeferredCore();
  first.acknowledge();
  second.acknowledge();
  const parent = observeTimeline(first.observeSpan, () =>
    measureSpan("reply.init_session_state", async () => {
      await resume.promise;
      measureSpanSync("agent.prepare", () => at(1_100), {
        attributes: { stage: "attempt.tool_catalog" },
      });
      first.finish();
    }),
  );
  clock = 1_000;
  observeTimeline(second.observeSpan, () => measureSpanSync("workspace", () => at(1_020)));
  second.finish();
  resume.resolve();
  await parent;
  expectLog(
    firstLog,
    "slow chat send 1100ms stage=startup ack=0ms detail.attempt.tool_catalog=80ms detail.reply.init_session_state=1100ms",
  );
  expectLog(secondLog, "slow chat send 1020ms stage=startup ack=0ms detail.workspace=20ms");
});

test("span observer failures preserve synchronous and asynchronous results and errors", async () => {
  const failure = new Error("operation failure");
  const observer = () => {
    throw new Error("observer failure");
  };
  expect(observeTimeline(observer, () => measureSpanSync("sync", () => 42))).toBe(42);
  const rejectOperation = () => measureSpan("async", () => Promise.reject(failure));
  await expect(observeTimeline(() => observer, rejectOperation)).rejects.toBe(failure);
});

test("slow startup separates allocation wait from the sandbox owner's nested preparation", async () => {
  const { info, diagnostics } = createDiagnostics();
  diagnostics.acknowledge();
  await observeTimeline(diagnostics.observeSpan, () =>
    measureSpan(
      "agent.prepare",
      () =>
        withWorktreePreparationTiming("sandbox", async () => {
          markManagedWorktreePreparation();
          await timeWorktreePreparationPhase("allocationWait", async () => at(490_000));
          await timeWorktreePreparationPhase("reservation", async () => {
            await timeWorktreePreparationPhase("templatePrepare", async () => at(540_000));
            await timeWorktreePreparationPhase("containerStart", async () => at(546_000));
          });
        }),
      { attributes: { stage: "attempt.setup" } },
    ),
  );
  diagnostics.finish();
  expectLog(
    info,
    "slow chat send 546000ms stage=startup ack=0ms detail.attempt.setup=546000ms detail.worktree.sandbox=546000ms detail.worktree.sandbox.allocationWait=490000ms detail.worktree.sandbox.containerStart=6000ms detail.worktree.sandbox.reservation=56000ms detail.worktree.sandbox.templatePrepare=50000ms detail.worktree.sandbox.unattributed=0ms",
  );
});

test("slow sends retain admission time across fallback attempts", () => {
  const { info, diagnostics } = createDiagnostics();
  diagnostics.acknowledge();
  const first: AdmissionDiagnostics = {};
  const second: AdmissionDiagnostics = {};
  observeTimeline(diagnostics.observeSpan, () => {
    transitionAdmissionPhase(first, "writerMs");
    at(120_000, () => transitionAdmissionPhase(first));
    transitionAdmissionPhase(second, "writerMs");
    at(130_000, () => transitionAdmissionPhase(second, "placementMs"));
    at(135_000, () => transitionAdmissionPhase(second));
  });
  diagnostics.finish();
  expect(info.mock.calls[0]?.[0]).toContain('"writerMs":130000,"placementMs":5000');
});

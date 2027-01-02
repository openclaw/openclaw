import { afterEach, expect, it, vi } from "vitest";
import {
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  type DiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import {
  captureCronNoticeTrace,
  captureMcpTrace,
  formatPropagatedDiagnosticTraceparent,
  hasDiagnosticTracePropagationConsumer,
  registerDiagnosticTracePropagationBridge,
  resetDiagnosticTracePropagationForTest,
  runWithBackgroundCompletionTrace,
  runWithCronAttemptTrace,
  runWithCronExecutionTrace,
  runWithMcpSubscriptionTrace,
} from "./diagnostic-trace-propagation.js";

afterEach(resetDiagnosticTracePropagationForTest);

it("rechecks the cron parent when a delayed failure notice actually runs", async () => {
  const record = vi.fn<(trace: DiagnosticTraceContext) => void>();
  let retained = true;
  registerDiagnosticTracePropagationBridge({
    prepareEvent: () => {},
    startCronRun: () => () => {},
    resolveTraceContext: (trace) => (retained ? trace : undefined),
    recordCronFailure: record,
  });
  const notice = await runWithCronAttemptTrace("report", 100, async () => {
    await runWithCronExecutionTrace(
      { id: "report" },
      async () => undefined,
      () => "failed",
    );
    return captureCronNoticeTrace("report", { kind: "run", startedAt: 100, endedAt: 142 });
  });
  retained = false;
  const message = notice(getActiveDiagnosticTraceContext);
  expect(record).toHaveBeenCalledExactlyOnceWith(expect.anything(), 100, 42, "run", "report");
  const [fallback] = record.mock.calls[0]!;
  expect(message).toMatchObject({ traceId: fallback.traceId, parentSpanId: fallback.spanId });
});

it.each([
  { traceFlags: "00", purpose: "session-observer", nested: false },
  { traceFlags: "01", purpose: "session-observer", nested: false },
  { traceFlags: "00", purpose: "session-observer", nested: true },
  { traceFlags: "01", purpose: "session-activity-summary", nested: true },
] as const)(
  "keeps $purpose logs and children on the operation ($traceFlags, nested=$nested)",
  async ({ traceFlags, purpose, nested }) => {
    const caller = nested ? createDiagnosticTraceContext() : undefined;
    const end = vi.fn();
    let operation: DiagnosticTraceContext | undefined;
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: (trace) => ({ ...trace, traceFlags }),
      startSessionObserver(trace) {
        operation = trace;
        return end;
      },
    });
    await runWithDiagnosticTraceContext(caller, async () => {
      await runWithBackgroundCompletionTrace(purpose, async () => {
        expect(getActiveDiagnosticTraceContext()).toEqual({ ...operation, traceFlags });
        expect(createDiagnosticTraceContextFromActiveScope()).toMatchObject({
          parentSpanId: operation?.spanId,
          parentKind: "local",
          traceFlags,
        });
      });
      expect(getActiveDiagnosticTraceContext()).toEqual(caller);
    });
    expect(getActiveDiagnosticTraceContext()).toBeUndefined();
    expect(end).toHaveBeenCalledExactlyOnceWith(false);
  },
);

it("keeps a dropped operation's child flags separate from caller logs and nested runs", async () => {
  const request = createDiagnosticTraceContext();
  const nested = createDiagnosticTraceContext();
  const end = vi.fn();
  let operationId: string | undefined;
  registerDiagnosticTracePropagationBridge({
    resolveTraceContext: (context) => ({ ...context, traceFlags: "00" }),
    startBackgroundCompletion(context) {
      operationId = context.spanId;
      return end;
    },
  });
  await runWithDiagnosticTraceContext(request, async () => {
    await runWithBackgroundCompletionTrace("skill-diet", async () => {
      expect(getActiveDiagnosticTraceContext()).toEqual(request);
      await runWithDiagnosticTraceContext(nested, async () => {
        expect(createDiagnosticTraceContextFromActiveScope().parentSpanId).toBe(nested.spanId);
      });
      expect(createDiagnosticTraceContextFromActiveScope()).toMatchObject({
        parentSpanId: operationId,
        traceFlags: "00",
      });
    });
    expect(createDiagnosticTraceContextFromActiveScope()).toMatchObject({
      parentSpanId: request.spanId,
      traceFlags: "01",
    });
  });
  expect(end).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(["absent", "declined", "threw", "unresolved"] as const)(
  "preserves request correlation when background export is %s",
  async (availability) => {
    if (availability !== "absent") {
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: () => undefined,
        startBackgroundCompletion() {
          if (availability === "threw") {
            throw new Error("export unavailable");
          }
          return availability === "unresolved" ? () => {} : undefined;
        },
      });
    }
    const request = createDiagnosticTraceContext();
    for (const purpose of ["conversation-label", "skill-diet", "skill-workshop-review"] as const) {
      const observed = await runWithDiagnosticTraceContext(request, () =>
        runWithBackgroundCompletionTrace(purpose, async () => getActiveDiagnosticTraceContext()),
      );
      expect.soft(observed).toEqual(request);
    }
  },
);

it.each(["acknowledged", "failed"])(
  "clears the subscription parent after setup is %s",
  async (outcome) => {
    const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: (active) => ({ ...active, traceFlags: "01", exportEligible: true }),
    });
    const after = Promise.withResolvers<void>();
    const listen = () => captureMcpTrace(true, "subscriptions/listen");
    let late: Promise<ReturnType<typeof listen>> | undefined;
    const opening = runWithMcpSubscriptionTrace(trace, async () => {
      late = after.promise.then(listen);
      expect(listen()?.traceparent).toBe("00-11111111111111111111111111111111-2222222222222222-01");
      expect(captureMcpTrace(true, "tools/call")).toBeUndefined();
      expect(captureMcpTrace(false, "subscriptions/listen")).toBeUndefined();
      if (outcome === "failed") {
        throw new Error("setup failed");
      }
    });
    if (outcome === "failed") {
      await expect(opening).rejects.toThrow("setup failed");
    } else {
      await opening;
    }
    after.resolve();
    await expect(late).resolves.toBeUndefined();
  },
);

it("requires an active exporter before formatting a sampled trace parent", () => {
  const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: "01" };
  expect(
    formatPropagatedDiagnosticTraceparent(trace, { requireSampledExport: true }),
  ).toBeUndefined();
});

it.each(["00", "01", "02", "03", "invalid"])(
  "honors the exported sampling bit (%s)",
  (traceFlags) => {
    const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => ({ ...trace, traceFlags, exportEligible: true }),
    });
    expect(formatPropagatedDiagnosticTraceparent(trace, { requireSampledExport: true })).toBe(
      traceFlags === "01" || traceFlags === "03"
        ? "00-11111111111111111111111111111111-2222222222222222-" + traceFlags
        : undefined,
    );
  },
);

it.each([false, undefined])(
  "requires positive export eligibility for sampled propagation (eligible=%s)",
  (exportEligible) => {
    const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: "01" };
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => ({ ...trace, exportEligible }),
    });
    expect(
      formatPropagatedDiagnosticTraceparent(trace, { requireSampledExport: true }),
    ).toBeUndefined();
    expect(runWithDiagnosticTraceContext(trace, () => captureMcpTrace(true))).toBeUndefined();
    expect(formatPropagatedDiagnosticTraceparent(trace)).toBe(
      "00-11111111111111111111111111111111-2222222222222222-01",
    );
  },
);

it("shares exporter ordering and cleanup across module instances", async () => {
  const trace = {
    traceId: "1234567890abcdef1234567890abcdef",
    spanId: "1234567890abcdef",
  };
  const older = { resolveTraceContext: () => ({ ...trace, traceFlags: "00" }) };
  const current = {
    prepareEvent: () => undefined,
    resolveTraceContext: () => undefined,
  };
  expect(hasDiagnosticTracePropagationConsumer()).toBe(false);
  const stopOlder = registerDiagnosticTracePropagationBridge(older);
  expect(hasDiagnosticTracePropagationConsumer()).toBe(false);
  vi.resetModules();
  const duplicate = await import("./diagnostic-trace-propagation.js");
  const stopCurrent = duplicate.registerDiagnosticTracePropagationBridge(current);
  const stopDuplicate = registerDiagnosticTracePropagationBridge(older);

  expect(formatPropagatedDiagnosticTraceparent(trace)).toBeUndefined();
  expect(hasDiagnosticTracePropagationConsumer()).toBe(true);
  stopCurrent();
  expect(duplicate.hasDiagnosticTracePropagationConsumer()).toBe(false);
  expect(duplicate.formatPropagatedDiagnosticTraceparent(trace)).toBe(
    `00-${trace.traceId}-${trace.spanId}-00`,
  );

  const stopLatest = duplicate.registerDiagnosticTracePropagationBridge(current);
  stopOlder();
  stopDuplicate();
  expect(hasDiagnosticTracePropagationConsumer()).toBe(true);
  expect(formatPropagatedDiagnosticTraceparent(trace)).toBeUndefined();
  stopLatest();
  expect(formatPropagatedDiagnosticTraceparent(trace)).toBe(
    `00-${trace.traceId}-${trace.spanId}-01`,
  );

  registerDiagnosticTracePropagationBridge(current);
  duplicate.resetDiagnosticTracePropagationForTest();
  expect(hasDiagnosticTracePropagationConsumer()).toBe(false);
  expect(formatPropagatedDiagnosticTraceparent(trace)).toBe(
    `00-${trace.traceId}-${trace.spanId}-01`,
  );
});

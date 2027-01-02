import { context, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  emitDiagnosticEvent,
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  formatDiagnosticTraceparent,
  getActiveDiagnosticTraceContext,
  onInternalDiagnosticEvent,
  type DiagnosticTraceContext,
  type DiagnosticEventPrivateData,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import {
  emitInternalDiagnosticEventForTest,
  emitDiagnosticEventWithTrustedTraceContext,
  createExporterDiagnosticsForTest,
  runWithDiagnosticTraceContext,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, expectTypeOf, onTestFinished, test, vi } from "vitest";
import type { createDiagnosticsEventHandler } from "./service-events.js";
import {
  collectTestMetrics,
  installTestMeter,
  installRealOtelSdkTestHarness,
} from "./service.real-sdk.test-support.js";
import {
  auditHealthSample,
  startOtelService,
  startOtelServiceWithHostUsage,
  startOtlpReceiver,
  stopStartedOtelServices,
} from "./service.test-helpers.js";

const sdk = installRealOtelSdkTestHarness();
const emit = (event: Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[0]) =>
  emitTrustedDiagnosticEventWithPrivateData(event, {});
const finishedSpans = () => sdk.exporter.getFinishedSpans();
const finishedSpansNamed = (name: string) => finishedSpans().filter((span) => span.name === name);

function spanNamed(spans: ReadableSpan[], name: string) {
  return spans.find((span) => span.name === name);
}

function rpcPoints(metrics: Awaited<ReturnType<typeof collectTestMetrics>>, suffix: string) {
  return metrics.find((metric) => metric.descriptor.name === `openclaw.gateway.rpc.${suffix}`)
    ?.dataPoints;
}

function metricPoint(attributes: Record<string, string>, value: unknown) {
  return expect.objectContaining({ attributes, value });
}

function expectRpcPoints(
  metrics: Awaited<ReturnType<typeof collectTestMetrics>>,
  suffix: string,
  points: Array<[Record<string, string>, unknown]>,
) {
  expect(rpcPoints(metrics, suffix)).toEqual(
    expect.arrayContaining(points.map(([attributes, value]) => metricPoint(attributes, value))),
  );
}

const chatRpc = { type: "gateway.rpc", method: "chat.send" } as const;
const completed = { durationMs: 100, outcome: "completed" } as const;

function emitCompletedExec(scope: DiagnosticTraceContext | undefined) {
  emitDiagnosticEventWithTrustedTraceContext({
    type: "exec.process.completed",
    target: "host",
    mode: "child",
    commandLength: 12,
    trace: scope,
    ...completed,
  });
}

async function queuedCopy(probe: DiagnosticTraceContext) {
  let copiedParent: DiagnosticTraceContext | undefined;
  const unsubscribe = onInternalDiagnosticEvent((event) => {
    if (event.type === "message.received") {
      copiedParent = event.trace;
    }
  });
  try {
    emit({ type: "message.received", channel: "hook", source: "http", trace: probe });
    await waitForDiagnosticEventsDrained();
  } finally {
    unsubscribe();
  }
  expect(copiedParent?.spanId).toBe(probe.spanId);
  expect(copiedParent).not.toBe(probe);
  return copiedParent!;
}

test("marks queued message, usage and exec parents missing only after turn eviction", async () => {
  await startOtelService({ traces: true });
  const dispatch = (scope: DiagnosticTraceContext) => {
    const message = { channel: "web", trace: scope };
    emit({ type: "message.dispatch.started", ...message, source: "web" });
    emit({ type: "message.processed", ...message, ...completed });
  };
  const parent = createDiagnosticTraceContext();
  dispatch(parent);
  const copy = await queuedCopy(parent);
  const child = async () => {
    const scope = structuredClone(createChildDiagnosticTraceContext(copy));
    emit({ type: "model.usage", usage: { input: 1 }, trace: scope });
    emitCompletedExec(copy);
    emit({ type: "message.processed", channel: "hook", trace: scope, ...completed });
    await waitForDiagnosticEventsDrained();
    return finishedSpans().findLast(
      (span) =>
        span.name === "openclaw.message.processed" &&
        span.attributes["openclaw.channel"] === "hook",
    )!;
  };
  const original = spanNamed(finishedSpans(), "openclaw.message.processed")!;
  const retained = await child();
  expect(retained.parentSpanContext?.spanId).toBe(original.spanContext().spanId);
  expect(retained.attributes["openclaw.parent_missing"]).toBeUndefined();
  for (let i = 0; i < 1025; i++) {
    dispatch(createDiagnosticTraceContext());
  }
  await waitForDiagnosticEventsDrained();
  const expired = await child();
  expect(expired.parentSpanContext).toBeUndefined();
  expect(expired.attributes["openclaw.parent_missing"]).toBe(true);
  for (const name of ["openclaw.exec", "openclaw.model.usage"]) {
    const children = finishedSpansNamed(name);
    expect(children.map((span) => span.parentSpanContext?.spanId)).toEqual([
      original.spanContext().spanId,
      undefined,
    ]);
    expect(children.map((span) => span.attributes["openclaw.parent_missing"])).toEqual([
      undefined,
      true,
    ]);
  }
  expect(
    finishedSpansNamed("openclaw.exec").map((span) => span.attributes["openclaw.exec.root"]),
  ).toEqual([undefined, undefined]);
});

test("exports the HTTP server span and resolves its real ID for live and late children", async () => {
  const parent = createDiagnosticTraceContext();
  const request = createChildDiagnosticTraceContext(parent, { httpRequest: true });
  let start:
    | ((
        trace: DiagnosticTraceContext,
        method: string,
        scheme: "http" | "https",
      ) => (statusCode?: number, failed?: boolean, route?: string) => void)
    | undefined;
  let resolve:
    | ((trace: DiagnosticTraceContext, purpose?: "postgres") => DiagnosticTraceContext | undefined)
    | undefined;
  await startOtelService({
    traces: true,
    configure(ctx) {
      const diagnostics = ctx.internalDiagnostics!;
      ctx.internalDiagnostics = {
        ...diagnostics,
        registerTracePropagationBridge(bridge) {
          start = bridge.startGatewayHttpSpan;
          resolve = bridge.resolveTraceContext;
          return diagnostics.registerTracePropagationBridge!(bridge);
        },
      };
    },
  });
  const end = start?.(request, "POST", "https");
  const live = resolve?.(request);
  const message = { channel: "web", trace: request };
  emit({ type: "message.dispatch.started", ...message, source: "http" });
  const overlapping = { runId: "active", trace: createChildDiagnosticTraceContext(request) };
  emit({ type: "run.started", ...overlapping });
  emit({ type: "run.completed", ...overlapping, ...completed });
  emitCompletedExec(request);
  await waitForDiagnosticEventsDrained();
  const query = createChildDiagnosticTraceContext(request);
  expect(resolve?.(query, "postgres")?.spanId).toBe(live?.spanId);
  expect(resolve?.(request)?.spanId).toBe(live?.spanId);
  expect(spanNamed(finishedSpans(), "openclaw.exec")?.parentSpanContext?.spanId).toBe(live?.spanId);
  emit({ type: "message.processed", ...message, ...completed });
  await waitForDiagnosticEventsDrained();
  expect(resolve?.(request)?.spanId).toBe(live?.spanId);
  expect(spanNamed(finishedSpans(), "POST")).toBeUndefined();
  end?.(503);
  expect(resolve?.(request)?.spanId).toBe(live?.spanId);
  start?.(createDiagnosticTraceContext(), "CUSTOM", "http")(404);
  const run = { runId: "late", trace: createChildDiagnosticTraceContext(request) };
  emit({ type: "run.started", ...run });
  emit({ type: "run.completed", ...run, ...completed });
  await waitForDiagnosticEventsDrained();
  const spans = finishedSpans();
  const server = spanNamed(spans, "POST");
  expect(server).toMatchObject({
    kind: SpanKind.SERVER,
    parentSpanContext: { traceId: parent.traceId, spanId: parent.spanId, isRemote: true },
    attributes: {
      "http.request.method": "POST",
      "http.response.status_code": 503,
      "url.scheme": "https",
      "error.type": "503",
    },
    status: { code: SpanStatusCode.ERROR },
  });
  expect(live?.spanId).toBe(server?.spanContext().spanId);
  expect(server?.attributes).not.toHaveProperty("http.route");
  expect(spanNamed(spans, "openclaw.message.processed")?.parentSpanContext?.spanId).toBe(
    live?.spanId,
  );
  expect(spanNamed(spans, "HTTP")).toMatchObject({
    attributes: { "http.request.method": "_OTHER", "http.response.status_code": 404 },
    status: { code: SpanStatusCode.UNSET },
  });
  const children = spans.filter((span) => span.name === "openclaw.run");
  expect(children).toHaveLength(2);
  for (const child of children) {
    expect(child.parentSpanContext?.spanId).toBe(server?.spanContext().spanId);
    expect(child.attributes["openclaw.parent_missing"]).toBeUndefined();
  }
  const probe = createDiagnosticTraceContext({ httpRequest: true });
  const forwarded = createDiagnosticTraceContext({
    httpRequest: true,
    parentSpanId: "1234567890abcdef",
  });
  start?.(forwarded, "POST", "https")(202, false, "/hooks/{name}");
  const accepted = spanNamed(finishedSpans(), "POST /hooks/{name}");
  expect(accepted).toMatchObject({
    kind: SpanKind.SERVER,
    parentSpanContext: { traceId: forwarded.traceId, spanId: forwarded.parentSpanId },
    attributes: { "http.route": "/hooks/{name}", "http.response.status_code": 202 },
  });
  const copiedParent = await queuedCopy(probe);
  start?.(probe, "GET", "http")(200);
  expect(resolve?.(probe)).toBeDefined();
  for (let i = 0; i < 1025; i++) {
    start?.(createDiagnosticTraceContext(), "GET", "http")(200);
  }
  expect(resolve?.(probe)).toBeUndefined();
  expect(resolve?.(request)).toBeUndefined();
  expect(resolve?.(query, "postgres")).toBeUndefined();
  expect(resolve?.(run.trace)?.spanId).toBe(children[1]!.spanContext().spanId);
  emitCompletedExec(request);
  const scopes = [
    createChildDiagnosticTraceContext(request),
    structuredClone(createChildDiagnosticTraceContext(copiedParent)),
    structuredClone(createChildDiagnosticTraceContext(probe)),
    probe,
    forwarded,
  ];
  for (const [index, scope] of scopes.entries()) {
    const late = { channel: "hook", trace: scope };
    if (index % 2 === 0) {
      emit({ type: "message.dispatch.started", ...late, source: "http" });
    }
    emit({ type: "message.processed", ...late, ...completed });
  }
  await waitForDiagnosticEventsDrained();
  const lateExec = finishedSpans().findLast((span) => span.name === "openclaw.exec")!;
  expect(lateExec.parentSpanContext).toBeUndefined();
  expect(lateExec.attributes["openclaw.parent_missing"]).toBe(true);
  const lateMessages = finishedSpans().filter(
    (span) =>
      span.name === "openclaw.message.processed" && span.attributes["openclaw.channel"] === "hook",
  );
  expect(lateMessages).toHaveLength(scopes.length);
  for (const messageSpan of lateMessages) {
    expect(messageSpan.parentSpanContext).toBeUndefined();
    expect(messageSpan.attributes["openclaw.parent_missing"]).toBe(true);
  }
  const lateEnd = start?.(createDiagnosticTraceContext({ httpRequest: true }), "PUT", "https");
  await stopStartedOtelServices();
  lateEnd?.(200, false, "/{pluginRoute}");
  expect(finishedSpansNamed("PUT")).toHaveLength(1);
  expect(spanNamed(finishedSpans(), "PUT")?.attributes).not.toHaveProperty("http.route");
  expect(finishedSpansNamed("PUT /{pluginRoute}")).toHaveLength(0);
});

test("falls back to the live run when the finished exec tool is evicted", async () => {
  await startOtelService({ traces: true });
  const run = { runId: "example-live", trace: createDiagnosticTraceContext() };
  const tool = {
    runId: run.runId,
    toolName: "exec",
    toolSource: "core" as const,
    trace: createChildDiagnosticTraceContext(run.trace),
  };
  emit({ type: "run.started", ...run });
  emit({ type: "tool.execution.started", ...tool });
  emit({ type: "tool.execution.completed", ...tool, durationMs: 10 });
  await waitForDiagnosticEventsDrained();
  emitCompletedExec(tool.trace);
  await waitForDiagnosticEventsDrained();
  for (let i = 0; i < 1025; i++) {
    const other = { runId: "other", trace: createDiagnosticTraceContext() };
    emit({ type: "run.started", ...other });
    emit({ type: "run.completed", ...other, ...completed });
  }
  await waitForDiagnosticEventsDrained();
  emitCompletedExec(tool.trace);
  await waitForDiagnosticEventsDrained();
  emit({ type: "run.completed", ...run, ...completed });
  await waitForDiagnosticEventsDrained();
  const execs = finishedSpansNamed("openclaw.exec");
  const live = finishedSpansNamed("openclaw.run").at(-1)!.spanContext();
  const cached = finishedSpansNamed("openclaw.tool.execution")[0]!.spanContext();
  expect(execs.map((s) => s.parentSpanContext?.spanId)).toEqual([cached.spanId, live.spanId]);
  for (const s of execs) {
    expect(s.spanContext().traceId).toBe(live.traceId);
    expect(s.attributes["openclaw.exec.root"]).toBeUndefined();
    expect(s.attributes["openclaw.parent_missing"]).toBeUndefined();
  }
});

test("parents exec to its launching run or finished exec tool", async () => {
  await startOtelService({ traces: true });
  const run = { runId: "example", trace: createDiagnosticTraceContext() };
  const tool = {
    runId: run.runId,
    toolName: "exec",
    toolSource: "core" as const,
    trace: createChildDiagnosticTraceContext(run.trace),
  };
  emit({ type: "run.started", ...run });
  emitCompletedExec(run.trace);
  emit({ type: "tool.execution.started", ...tool });
  emit({ type: "tool.execution.completed", ...tool, durationMs: 10 });
  emit({ type: "run.completed", ...run, ...completed });
  await waitForDiagnosticEventsDrained();
  emitCompletedExec(tool.trace);
  await waitForDiagnosticEventsDrained();

  const spans = finishedSpans();
  const runContext = spanNamed(spans, "openclaw.run")!.spanContext();
  const toolContext = spanNamed(spans, "openclaw.tool.execution")!.spanContext();
  const execs = finishedSpansNamed("openclaw.exec");
  expect(execs.map((span) => span.parentSpanContext?.spanId)).toEqual([
    runContext.spanId,
    toolContext.spanId,
  ]);
  for (const span of execs) {
    expect(span.spanContext().traceId).toBe(runContext.traceId);
    expect(span.attributes["openclaw.exec.root"]).toBeUndefined();
  }
});

test("marks only unresolved local parents, not intentional roots", async () => {
  installContext();
  await startOtelService({ traces: true });
  const root = createDiagnosticTraceContext();
  const unrelated = sdk.provider.getTracer("test").startSpan("unrelated");
  onTestFinished(() => unrelated.end());
  await context.with(trace.setSpan(context.active(), unrelated), async () => {
    for (const execTrace of [undefined, createDiagnosticTraceContext()]) {
      emitCompletedExec(execTrace);
    }
    for (const runTrace of [
      root,
      createChildDiagnosticTraceContext(createDiagnosticTraceContext()),
    ]) {
      const run = { runId: "example", trace: runTrace };
      emit({ type: "run.started", ...run });
      emit({ type: "run.completed", ...run, ...completed });
    }
    await waitForDiagnosticEventsDrained();
  });
  const runs = finishedSpansNamed("openclaw.run");
  const execs = finishedSpansNamed("openclaw.exec");
  expect(execs.map((span) => span.parentSpanContext)).toEqual([undefined, undefined]);
  expect(execs.map((span) => span.attributes["openclaw.exec.root"])).toEqual([true, undefined]);
  expect(execs.map((span) => span.attributes["openclaw.parent_missing"])).toEqual([
    undefined,
    true,
  ]);
  expect(runs.map((span) => span.parentSpanContext)).toEqual([undefined, undefined]);
  expect(runs.map((span) => span.attributes["openclaw.parent_missing"])).toEqual([undefined, true]);
});

function installContext() {
  context.disable();
  expect(context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())).toBe(
    true,
  );
}

function observeEvents(
  observe: (type: string) => void,
): NonNullable<NonNullable<Parameters<typeof startOtelService>[0]>["configure"]> {
  return (serviceContext) => {
    const bridge = serviceContext.internalDiagnostics!;
    serviceContext.internalDiagnostics = {
      ...bridge,
      onEvent(listener, filter, options) {
        const audit = options?.onAuditHealth;
        return bridge.onEvent(
          (event, metadata, privateData) => {
            observe(event.type);
            listener(event, metadata, privateData);
          },
          filter,
          {
            ...options,
            onAuditHealth:
              audit &&
              ((event, metadata) => {
                observe(event.type);
                audit(event, metadata);
              }),
          },
        );
      },
    };
  };
}

test("exports untimed response observations on their trusted turn without counting usage twice", async () => {
  const { reader } = installTestMeter();
  await startOtelService({ traces: true, metrics: true });
  const turn = {
    runId: "response-run",
    callId: "response-turn",
    provider: "openai",
    model: "test-model",
    observationUnit: "turn" as const,
    trace: createDiagnosticTraceContext(),
  };
  emit({ type: "model.call.started", ...turn });
  const response = {
    ...turn,
    type: "model.response.observed" as const,
    timestampSource: "receipt" as const,
    usageSource: "native-normalized" as const,
    usageScope: "response" as const,
    upstreamRequestIdHash: "sha256:0123456789abcdef",
    usage: {
      input: 6,
      output: 4,
      cacheRead: 3,
      cacheWrite: 1,
      reasoningTokens: 2,
      total: 14,
      promptTokens: 10,
    },
  };
  emitDiagnosticEvent(response);
  emit(response);
  emit({
    ...response,
    upstreamRequestIdHash: "sha256:fedcba9876543210",
    usage: { cacheRead: 3 },
  });
  emit({ type: "model.call.completed", ...turn, durationMs: 20 });
  emit({ type: "model.usage", provider: "openai", model: "test-model", usage: response.usage });
  await waitForDiagnosticEventsDrained();
  const span = spanNamed(finishedSpans(), "openclaw.model.call");
  expect(span?.events).toHaveLength(2);
  expect(span?.events[0]).toMatchObject({
    name: "openclaw.model.response.observed",
    attributes: {
      "openclaw.upstreamRequestIdHash": response.upstreamRequestIdHash,
      "openclaw.model_response.timestamp_source": "receipt",
      "openclaw.model_response.usage_source": "native-normalized",
      "openclaw.model_response.usage_scope": "response",
      "openclaw.model_call.usage.input_tokens": 6,
      "openclaw.model_call.usage.output_tokens": 4,
      "openclaw.model_call.usage.reasoning_output_tokens": 2,
      "gen_ai.usage.input_tokens": 10,
    },
  });
  expect(span?.events[1]?.attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
  expect(
    finishedSpans()
      .map((item) => item.name)
      .toSorted(),
  ).toEqual(["openclaw.model.call", "openclaw.model.usage"]);
  const tokenMetrics = (await collectTestMetrics(reader)).find(
    (metric) => metric.descriptor.name === "openclaw.tokens",
  );
  expect(
    tokenMetrics?.dataPoints.find((point) => point.attributes["openclaw.token"] === "total")?.value,
  ).toBe(14);
  emit(response);
  await waitForDiagnosticEventsDrained();
  expect(span?.events).toHaveLength(2);
});

test("keeps runtime phase parents explicit when observations arrive under another trace", async () => {
  installContext();
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const tracer = sdk.provider.getTracer("phase-caller");
  const caller = tracer.startSpan("catalog.caller");
  const unrelated = tracer.startSpan("unrelated.drain");
  const callerIds = { traceId: caller.spanContext().traceId, spanId: caller.spanContext().spanId };
  const parent = createDiagnosticTraceContext({
    traceparent: formatDiagnosticTraceparent(callerIds),
  });
  const requestTrace = createChildDiagnosticTraceContext(parent);
  const parentlessRequestTrace = createDiagnosticTraceContext();
  const phase = {
    type: "diagnostic.phase.completed" as const,
    startedAt: Date.now() - 25,
    durationMs: 25,
  };
  const providerEndedAt = Date.now() - 1_000;
  try {
    await context.with(trace.setSpan(context.active(), unrelated), async () => {
      await Promise.resolve();
      emit({
        ...phase,
        name: "sessions.catalog.list.provider",
        trace: requestTrace,
        startedAt: providerEndedAt - 25,
        endedAt: providerEndedAt,
      });
      emit({
        ...phase,
        name: "sessions.catalog.list.planning",
        details: { threadCpuMs: 1.25 },
      });
      emit({
        ...phase,
        name: "sessions.catalog.list.delivery",
        trace: parentlessRequestTrace,
      });
      emit({
        ...phase,
        name: "sessions.catalog.list.unbound",
        trace: createChildDiagnosticTraceContext(createDiagnosticTraceContext(callerIds)),
      });
      emit({
        ...phase,
        name: "sessions.catalog.list.copied",
        trace: createDiagnosticTraceContext(structuredClone(requestTrace)),
      });
      emitDiagnosticEvent({ ...phase, name: "startup.fixture", cpuTotalMs: 10 });
      await waitForDiagnosticEventsDrained();
    });
    const spans = finishedSpans();
    const phaseNamed = (name: string) =>
      spans.find((span) => span.attributes["openclaw.phase"] === name)!;
    const provider = phaseNamed("sessions.catalog.list.provider");
    const planning = phaseNamed("sessions.catalog.list.planning");
    const delivery = phaseNamed("sessions.catalog.list.delivery");
    const startup = phaseNamed("startup.fixture");
    for (const name of ["sessions.catalog.list.unbound", "sessions.catalog.list.copied"]) {
      const unbound = phaseNamed(name);
      expect(unbound.parentSpanContext).toBeUndefined();
      expect(unbound.attributes["openclaw.parent_missing"]).toBe(true);
    }
    expect(provider.parentSpanContext?.spanId).toBe(caller.spanContext().spanId);
    expect(provider.spanContext().traceId).toBe(caller.spanContext().traceId);
    expect(provider.endTime).toEqual([
      Math.floor(providerEndedAt / 1_000),
      (providerEndedAt % 1_000) * 1_000_000,
    ]);
    expect(provider.duration).toEqual([0, 25_000_000]);
    expect(planning.parentSpanContext).toBeUndefined();
    expect(planning.spanContext().traceId).not.toBe(unrelated.spanContext().traceId);
    expect(planning.attributes["openclaw.phase.detail.threadCpuMs"]).toBe(1.25);
    expect(planning.attributes).not.toHaveProperty("openclaw.phase.cpu_total_ms");
    expect(delivery.parentSpanContext).toBeUndefined();
    expect(delivery.spanContext().traceId).not.toBe(parentlessRequestTrace.traceId);
    expect(delivery.spanContext().traceId).not.toBe(unrelated.spanContext().traceId);
    expect(startup.parentSpanContext?.spanId).toBe(unrelated.spanContext().spanId);
    expect(startup.attributes["openclaw.phase.cpu_total_ms"]).toBe(10);
  } finally {
    caller.end();
    unrelated.end();
  }
});

test.each([
  { traces: true, metricsEnabled: true },
  { traces: false, metricsEnabled: true },
  { traces: true, metricsEnabled: false },
])(
  "honors preloaded signal toggles (traces=$traces metrics=$metricsEnabled)",
  async ({ traces, metricsEnabled }) => {
    const { reader } = installTestMeter();
    const delivered: string[] = [];
    await startOtelService({
      traces,
      metrics: metricsEnabled,
      configure: observeEvents((type) => delivered.push(type)),
    });
    const auditSamples: number[] = [];
    const peer = createExporterDiagnosticsForTest("diagnostics-prometheus");
    onTestFinished(() => peer.lease.revoke());
    peer.diagnostics.onEvent(
      () => {},
      { include: [] },
      { onAuditHealth: (event) => auditSamples.push(event.rows.accepted) },
    );
    emitInternalDiagnosticEventForTest(auditHealthSample(6));
    emit({ ...chatRpc, phase: "response", outcome: "ok", durationMs: 10 });
    emit({ type: "gateway.ws.event", event: "chat", count: 1, bytes: 128 });
    emit({ type: "gateway.ws.connections", operators: 1 });
    emit({ type: "sessions.list.retention", views: 3, refs: 17, estimatedBytes: 3_504 });
    emit({
      type: "worker.request",
      kind: "gitOperations",
      requestClass: "task",
      phase: "completed",
      queueDepth: 0,
      durationMs: 1,
    });
    emit({
      type: "model.usage",
      provider: "openai",
      model: "gpt-5.4",
      usage: { input: 5, output: 3, total: 8 },
    });
    emit({
      type: "diagnostic.phase.completed",
      name: "sessions.catalog.list.provider",
      startedAt: Date.now() - 10,
      durationMs: 10,
    });
    await waitForDiagnosticEventsDrained();

    expect(auditSamples).toEqual([6]);
    for (const [type, count] of [
      ["audit.health", metricsEnabled ? 1 : 0],
      ["diagnostic.phase.completed", traces ? 1 : 0],
      ["gateway.ws.event", metricsEnabled ? 1 : 0],
      ["gateway.ws.connections", metricsEnabled ? 1 : 0],
      ["sessions.list.retention", metricsEnabled ? 1 : 0],
      ["worker.request", traces ? 1 : 0],
    ] as const) {
      expect(delivered.filter((event) => event === type)).toHaveLength(count);
    }
    for (const name of [
      "openclaw.gateway.rpc.response",
      "openclaw.model.usage",
      "openclaw.diagnostic.phase",
    ]) {
      expect(Boolean(spanNamed(finishedSpans(), name))).toBe(traces);
    }
    const names = (await collectTestMetrics(reader)).map((metric) => metric.descriptor.name);
    if (metricsEnabled) {
      expect(names).toEqual(
        expect.arrayContaining(["openclaw.gateway.rpc.first_response_ms", "openclaw.tokens"]),
      );
    } else {
      expect(names).toEqual([]);
    }
  },
);

test("keeps parentless Gateway RPC spans out of unrelated ambient OpenTelemetry traces", async () => {
  installContext();
  const unrelated = sdk.provider.getTracer("unrelated").startSpan("unrelated.request");
  try {
    await startOtelService({ traces: true });
    await waitForDiagnosticEventsDrained();
    const diagnosticRoot = createDiagnosticTraceContext();
    await context.with(trace.setSpan(context.active(), unrelated), async () => {
      emit({ ...chatRpc, phase: "response", outcome: "ok", durationMs: 10 });
      emit({
        ...chatRpc,
        phase: "handler",
        outcome: "returned",
        durationMs: 20,
        admissionMs: 5,
        trace: diagnosticRoot,
      });
      emit({ ...chatRpc, ...dispatched(25), trace: diagnosticRoot });
      await waitForDiagnosticEventsDrained();
    });

    const spans = finishedSpans().filter((span) => span.name.startsWith("openclaw.gateway.rpc."));
    expect(spans.map((span) => span.name).toSorted()).toEqual([
      "openclaw.gateway.rpc.dispatch",
      "openclaw.gateway.rpc.handler",
      "openclaw.gateway.rpc.response",
    ]);
    for (const span of spans) {
      expect(span.parentSpanContext).toBeUndefined();
      expect(span.spanContext().traceId).not.toBe(unrelated.spanContext().traceId);
    }
  } finally {
    unrelated.end();
  }
});

test("groups each callerless RPC under its own dispatch, including a late response", async () => {
  await startOtelService({ traces: true });
  const list = { ...chatRpc, method: "node.pair.list", trace: createDiagnosticTraceContext() };
  const result = {
    ...chatRpc,
    method: "node.invoke.result",
    trace: createDiagnosticTraceContext(),
  };
  const response = { phase: "response", outcome: "ok", durationMs: 10 } as const;
  const handler = {
    phase: "handler",
    outcome: "returned",
    durationMs: 20,
    admissionMs: 2,
  } as const;
  emit({ ...list, phase: "received" });
  emit({ ...result, phase: "received" });
  emitDiagnosticEvent({ ...list, ...handler });
  emit({ ...list, ...response });
  emit({ ...list, ...handler });
  emit({ ...list, ...dispatched(25) });
  emit({ ...result, ...handler });
  emit({ ...result, ...dispatched(25), response: "none" });
  emit({ ...result, ...response, durationMs: 30 });
  await waitForDiagnosticEventsDrained();

  const traces = [list, result].map(({ method }) => {
    const spans = finishedSpans().filter(
      (span) => span.attributes["openclaw.gateway.rpc.method"] === method,
    );
    const dispatch = spanNamed(spans, "openclaw.gateway.rpc.dispatch")!;
    const { traceId, spanId } = dispatch.spanContext();
    expect(dispatch.parentSpanContext).toBeUndefined();
    expect(spans.map((span) => span.name).toSorted()).toEqual([
      "openclaw.gateway.rpc.dispatch",
      "openclaw.gateway.rpc.handler",
      "openclaw.gateway.rpc.response",
    ]);
    expect(new Set(spans.map((span) => span.spanContext().traceId))).toEqual(new Set([traceId]));
    for (const span of spans) {
      if (span !== dispatch) {
        expect(span.parentSpanContext?.spanId).toBe(spanId);
      }
    }
    return traceId;
  });
  expect(traces[0]).not.toBe(traces[1]);
});

test("keeps callerless node and client traffic in metrics without exporting RPC roots", async () => {
  const { reader } = installTestMeter();
  const { service, ctx } = await startOtelService({ traces: true, metrics: true });
  const methods = ["node.event", "health", "connect", "system-event"];
  const caller = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
  for (const method of methods) {
    for (const scope of [
      createDiagnosticTraceContext(),
      createChildDiagnosticTraceContext(caller),
    ]) {
      const rpc = { type: "gateway.rpc", method, trace: scope } as const;
      emit({ ...rpc, phase: "received" });
      emit({ ...rpc, phase: "response", outcome: "ok", durationMs: 10 });
      emit({ ...rpc, phase: "handler", outcome: "returned", durationMs: 20, admissionMs: 2 });
      emit({ ...rpc, ...dispatched(25), queueWaitMs: 1 });
    }
  }
  await waitForDiagnosticEventsDrained();
  const metrics = await collectTestMetrics(reader, "openclaw.gateway.rpc.");
  await service.stop?.(ctx);
  for (const method of methods) {
    const attrs = { "openclaw.gateway.rpc.method": method };
    expectRpcPoints(metrics, "requests", [[attrs, 2]]);
    for (const metric of ["first_response_ms", "handler_ms", "admission_ms", "queue_wait_ms"]) {
      expectRpcPoints(metrics, metric, [[attrs, expect.objectContaining({ count: 2 })]]);
    }
    const spans = finishedSpans().filter(
      (span) => span.attributes["openclaw.gateway.rpc.method"] === method,
    );
    expect(spans.map((span) => span.name).toSorted()).toEqual([
      "openclaw.gateway.rpc.dispatch",
      "openclaw.gateway.rpc.handler",
      "openclaw.gateway.rpc.response",
    ]);
    for (const span of spans) {
      expect(span.parentSpanContext).toMatchObject(caller);
    }
  }
});

test("uses the exported node.invoke dispatch as parent for progress and result phases", async () => {
  let resolve: ((scope: DiagnosticTraceContext) => DiagnosticTraceContext | undefined) | undefined;
  await startOtelService({
    traces: true,
    configure(ctx) {
      const diagnostics = ctx.internalDiagnostics!;
      ctx.internalDiagnostics = {
        ...diagnostics,
        registerTracePropagationBridge(bridge) {
          resolve = (scope) => bridge.resolveTraceContext(scope, "node");
          return diagnostics.registerTracePropagationBridge!(bridge);
        },
      };
    },
  });
  const caller = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
  const invoke = {
    type: "gateway.rpc",
    method: "node.invoke",
    trace: createChildDiagnosticTraceContext(caller),
  } as const;
  emit({ ...invoke, phase: "received" });
  const exported = resolve?.(invoke.trace);
  expect(exported?.traceId).toBe(caller.traceId);
  for (const method of ["node.invoke.progress", "node.invoke.result"]) {
    const reply = { ...invoke, method, trace: createChildDiagnosticTraceContext(exported!) };
    emit({ ...reply, phase: "received" });
    emit({ ...reply, phase: "response", outcome: "ok", durationMs: 1 });
    emit({ ...reply, phase: "handler", outcome: "returned", durationMs: 2, admissionMs: 1 });
    emit({ ...reply, ...dispatched(3) });
  }
  emit({ ...invoke, ...dispatched(10) });
  await waitForDiagnosticEventsDrained();
  const spans = finishedSpans();
  const parent = spans.find(
    (span) => span.attributes["openclaw.gateway.rpc.method"] === "node.invoke",
  )!;
  expect(parent.parentSpanContext).toMatchObject(caller);
  const replies = spans.filter(
    (span) => span !== parent && span.name.startsWith("openclaw.gateway.rpc."),
  );
  expect(replies).toHaveLength(6);
  for (const reply of replies) {
    expect(reply.spanContext().traceId).toBe(caller.traceId);
    expect(reply.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
  }
});

test("counts relayed Control UI export frames without starting Gateway spans", async () => {
  const { reader } = installTestMeter();
  const { service, ctx } = await startOtelService({ traces: true, metrics: true });
  const exportRpc = {
    type: "gateway.rpc" as const,
    method: "diagnostics.otel.controlUi.export",
    trace: createDiagnosticTraceContext(),
  };
  emit({ ...exportRpc, phase: "received" });
  emit({ ...exportRpc, phase: "response", outcome: "ok", durationMs: 5 });
  emit({ ...exportRpc, ...dispatched(5) });
  await waitForDiagnosticEventsDrained();
  expectRpcPoints(await collectTestMetrics(reader, "openclaw.gateway.rpc."), "requests", [
    [{ "openclaw.gateway.rpc.method": exportRpc.method }, 1],
  ]);
  // Stopping flushes any dispatch span left open, so a leaked one shows up here.
  await service.stop?.(ctx);
  expect(
    finishedSpans().filter(
      (span) => span.attributes["openclaw.gateway.rpc.method"] === exportRpc.method,
    ),
  ).toEqual([]);
});

test("exports Gateway RPC phase metrics with real SDK aggregation and upstream trace parents", async () => {
  const { reader } = installTestMeter();
  const { service, ctx } = await startOtelService({ traces: true, metrics: true });
  const upstream = sdk.provider.getTracer("rpc-peer").startSpan("peer.request");
  const upstreamContext = upstream.spanContext();
  const parent = createDiagnosticTraceContext({
    traceparent: formatDiagnosticTraceparent({
      traceId: upstreamContext.traceId,
      spanId: upstreamContext.spanId,
      traceFlags: "01",
    }),
  });
  const base = {
    type: "gateway.rpc" as const,
    method: "sessions.list",
    trace: createChildDiagnosticTraceContext(parent),
  };
  try {
    emit({ ...base, phase: "received" });
    emit({ ...base, phase: "response", outcome: "ok", durationMs: 250 });
    emit({
      ...base,
      phase: "response",
      outcome: "ok",
      durationMs: 750,
      responseBytes: 8192,
      firstResponse: false,
    });
    emit({ ...base, phase: "handler", outcome: "returned", durationMs: 400, admissionMs: 100 });
    emit({ ...base, ...dispatched(500), queueWaitMs: 75 });
    emit({ ...base, method: "health", phase: "response", outcome: "ok", durationMs: 10 });
    emit({ ...base, method: "health", phase: "response", outcome: "error", durationMs: 20 });
    const rejected = { ...base, method: "unknown" };
    emit({ ...rejected, phase: "received" });
    emit({ ...rejected, phase: "response", outcome: "unavailable", durationMs: 20 });
    emit({ ...rejected, phase: "response", outcome: "suppressed", durationMs: 30 });
    emit({
      ...rejected,
      phase: "dispatch",
      outcome: "rejected",
      durationMs: 30,
      response: "suppressed",
    });
    emitDiagnosticEvent({ ...rejected, phase: "response", outcome: "ok", durationMs: 50 });
    await waitForDiagnosticEventsDrained();

    const rpcMetrics = await collectTestMetrics(reader, "openclaw.gateway.rpc.");
    const methodAttrs = { "openclaw.gateway.rpc.method": "sessions.list" };
    expectRpcPoints(rpcMetrics, "requests", [
      [methodAttrs, 1],
      [{ "openclaw.gateway.rpc.method": "unknown" }, 1],
    ]);
    for (const [metric, sum] of [
      ["first_response", 250],
      ["handler", 400],
      ["admission", 100],
      ["queue_wait", 75],
    ]) {
      const points = rpcPoints(rpcMetrics, `${metric}_ms`);
      expectRpcPoints(rpcMetrics, `${metric}_ms`, [
        [methodAttrs, expect.objectContaining({ count: 1, sum })],
      ]);
      expect(
        points?.some((point) => point.attributes["openclaw.gateway.rpc.method"] === "unknown"),
      ).toBe(false);
    }
    const outcomes = rpcPoints(rpcMetrics, "outcomes");
    expectRpcPoints(rpcMetrics, "first_response_ms", [
      [{ "openclaw.gateway.rpc.method": "health" }, expect.objectContaining({ count: 2, sum: 30 })],
    ]);
    expectRpcPoints(rpcMetrics, "outcomes", [
      [{ "openclaw.gateway.rpc.phase": "response", "openclaw.gateway.rpc.outcome": "ok" }, 2],
      [{ "openclaw.gateway.rpc.phase": "dispatch", "openclaw.gateway.rpc.outcome": "rejected" }, 1],
    ]);
    expect(outcomes?.every((point) => !("openclaw.gateway.rpc.method" in point.attributes))).toBe(
      true,
    );
    expect(
      JSON.stringify(
        rpcMetrics.map((metric) => metric.dataPoints.map((point) => point.attributes)),
      ),
    ).not.toContain(parent.traceId);
    const rpcSpans = finishedSpans().filter(
      (span) => span.attributes["openclaw.gateway.rpc.method"] === "sessions.list",
    );
    expect(rpcSpans.map((span) => span.name).toSorted()).toEqual([
      "openclaw.gateway.rpc.dispatch",
      "openclaw.gateway.rpc.handler",
      "openclaw.gateway.rpc.response",
    ]);
    expect(
      rpcSpans.every(
        (span) =>
          span.parentSpanContext?.spanId === upstreamContext.spanId &&
          span.spanContext().traceId === upstreamContext.traceId,
      ),
    ).toBe(true);
  } finally {
    upstream.end();
    await service.stop?.(ctx);
  }
});

test("exports the producing agent identity on run, harness, message, tool-loop, and model-call spans", async () => {
  const { service, ctx } = await startOtelService({ traces: true });
  const agent = { agentId: "ops", sessionId: "session-agent" };
  const model = {
    ...agent,
    runId: "run-agent-1",
    provider: "anthropic",
    model: "claude-opus-4-7",
  };

  emitTrustedDiagnosticEvent({
    type: "run.completed",
    ...model,
    ...completed,
  });
  emitTrustedDiagnosticEvent({
    type: "harness.run.completed",
    ...model,
    harnessId: "claude-cli",
    ...completed,
  });
  emitTrustedDiagnosticEvent({
    type: "message.processed",
    ...agent,
    channel: "webchat",
    durationMs: 5,
    outcome: "completed",
  });
  emitTrustedDiagnosticEvent({
    type: "tool.loop",
    ...agent,
    toolName: "read",
    level: "warning",
    action: "warn",
    detector: "tool_repeat",
    count: 3,
    message: "repeated read calls",
  });
  emitTrustedDiagnosticEvent({
    type: "model.call.completed",
    ...model,
    callId: "call-agent-1",
    api: "claude-code",
    transport: "stdio-live",
    observationUnit: "turn",
    durationMs: 80,
  });
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);

  const spanAgent = (name: string) =>
    finishedSpansNamed(name).map((span) => span.attributes["openclaw.agent"]);
  for (const name of ["run", "harness.run", "message.processed", "tool.loop", "model.call"]) {
    expect(spanAgent(`openclaw.${name}`)).toEqual(["ops"]);
  }
});

test("adds plugin attribution only from trusted exporter-private provenance", async () => {
  const started = await startOtelServiceWithHostUsage();
  const { service, ctx } = started;
  const usage = { type: "model.usage", provider: "openai", model: "gpt-5.5" } as const;

  started.emitHostPluginUsage(
    {
      type: "model.usage",
      sessionKey: "session-key",
      sessionId: "session-id",
      provider: "anthropic",
      model: "anthropic/claude-sonnet-4.6",
      usage: {
        input: 100,
        output: 40,
        cacheRead: 30,
        cacheWrite: 20,
        promptTokens: 150,
        total: 190,
      },
      durationMs: 25,
    },
    "llm-task",
  );
  emitTrustedDiagnosticEvent({
    ...usage,
    usage: { input: 2 },
    pluginId: "public-emitter-spoof",
  } as Parameters<typeof emitTrustedDiagnosticEvent>[0] & { pluginId: string });
  emitTrustedDiagnosticEvent({ ...usage, usage: { input: 3 } });
  emitTrustedDiagnosticEventWithPrivateData({ ...usage, usage: { input: 5 } }, {
    hostPluginId: "private-data-spoof",
  } as Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[1] & { hostPluginId: string });
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);

  const usageSpans = finishedSpansNamed("openclaw.model.usage");
  const modelUsageAttributes = usageSpans[0]?.attributes;
  expect(modelUsageAttributes).toMatchObject({
    "gen_ai.operation.name": "chat",
    "gen_ai.system": "anthropic",
    "gen_ai.request.model": "anthropic/claude-sonnet-4.6",
    "gen_ai.usage.input_tokens": 150,
    "gen_ai.usage.output_tokens": 40,
    "gen_ai.usage.cache_read.input_tokens": 30,
    "gen_ai.usage.cache_creation.input_tokens": 20,
  });
  for (const key of [
    "openclaw.sessionKey",
    "openclaw.sessionId",
    "gen_ai.provider.name",
    "gen_ai.input.messages",
    "gen_ai.output.messages",
  ]) {
    expect(modelUsageAttributes).not.toHaveProperty(key);
  }
  expect(JSON.stringify(modelUsageAttributes)).not.toContain("session-key");
  expect(usageSpans).toHaveLength(4);
  expect(usageSpans.map((span) => span.attributes["openclaw.plugin"])).toEqual([
    "llm-task",
    undefined,
    undefined,
    undefined,
  ]);
});

test("retains event-loop and GC durations only as metrics with all preloaded SDK signals enabled", async () => {
  const receiver = await startOtlpReceiver();
  let meterProvider: ReturnType<typeof installTestMeter>["meterProvider"] | undefined;
  try {
    const observedParents: Array<string | undefined> = [];
    installContext();
    const installed = installTestMeter(
      ["openclaw.gateway.event_loop.*", "openclaw.gc.duration_ms"].map((instrumentName) => ({
        instrumentName,
        attributesProcessors: [
          {
            process(attributes, measurementContext) {
              observedParents.push(
                measurementContext ? trace.getSpanContext(measurementContext)?.traceId : undefined,
              );
              return attributes;
            },
          },
        ],
      })),
    );
    meterProvider = installed.meterProvider;
    const { metricExporter } = installed;
    let deliveredSamples = 0;
    await startOtelService({
      endpoint: receiver.endpoint,
      traces: true,
      metrics: true,
      logs: true,
      configure: observeEvents((type) => {
        if (type === "gateway.event_loop.sample" || type === "diagnostic.gc") {
          deliveredSamples++;
        }
      }),
    });
    await waitForDiagnosticEventsDrained();
    const ambientTraceId = "11111111111111111111111111111111";
    const ambient = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: ambientTraceId,
      spanId: "1111111111111111",
      traceFlags: 1,
    });
    const sampleMetrics = () => {
      const samples =
        metricExporter
          .getMetrics()
          .at(-1)
          ?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
      return Object.fromEntries(
        samples
          .filter(
            (metric) =>
              metric.descriptor.name.startsWith("openclaw.gateway.event_loop.") ||
              metric.descriptor.name === "openclaw.gc.duration_ms",
          )
          .map(
            ({ descriptor, dataPoints }) =>
              [
                descriptor.name,
                {
                  unit: descriptor.unit,
                  points: dataPoints.map(({ attributes, value }) => ({ attributes, value })),
                },
              ] as const,
          ),
      );
    };
    const measured = (value: unknown, attributes = {}) => ({
      unit: "ms",
      points: [{ attributes, value }],
    });
    for (const [intervalMs, delayMaxMs, totalMs, count, sum] of [
      [2_000, 1_250, 2_000, 1, 1_250],
      [8_000, 20, 10_000, 2, 1_270],
    ] as const) {
      await context.with(ambient, async () => {
        expect(trace.getSpanContext(context.active())?.traceId).toBe(ambientTraceId);
        emitInternalDiagnosticEventForTest({
          type: "gateway.event_loop.sample",
          intervalMs,
          delayMaxMs,
        });
        emitInternalDiagnosticEventForTest({
          type: "diagnostic.gc",
          kind: "scavenge",
          thread: "main",
          durationMs: delayMaxMs,
        });
        await waitForDiagnosticEventsDrained();
      });
      await meterProvider.forceFlush();
      expect(sampleMetrics()).toMatchObject({
        "openclaw.gateway.event_loop.delay_max_ms": measured({ count, sum }),
        "openclaw.gateway.event_loop.observed_ms": measured(totalMs),
        "openclaw.gc.duration_ms": measured(
          { count, sum },
          {
            "openclaw.gc.kind": "scavenge",
            "openclaw.gc.thread": "main",
          },
        ),
      });
    }
    const retained = sampleMetrics();
    emitDiagnosticEvent({
      type: "gateway.event_loop.sample",
      intervalMs: 99_000,
      delayMaxMs: 99_000,
    });
    emitDiagnosticEvent({ type: "diagnostic.gc", durationMs: 99_000 });
    await waitForDiagnosticEventsDrained();
    await meterProvider.forceFlush();
    expect(sampleMetrics()).toEqual(retained);
    expect(
      Object.values(sampleMetrics()).flatMap((metric) =>
        metric.points.map(({ attributes }) => attributes),
      ),
    ).toEqual(
      expect.arrayContaining([
        {},
        {},
        { "openclaw.gc.kind": "scavenge", "openclaw.gc.thread": "main" },
      ]),
    );
    emitInternalDiagnosticEventForTest({
      type: "diagnostic.gc",
      kind: "mark_sweep_compact",
      thread: "code-mode-node.worker.js",
      workerSlot: 2,
      durationMs: 8,
    });
    await waitForDiagnosticEventsDrained();
    await meterProvider.forceFlush();
    expect(sampleMetrics()["openclaw.gc.duration_ms"]?.points).toContainEqual(
      expect.objectContaining({
        attributes: {
          "openclaw.gc.kind": "mark_sweep_compact",
          "openclaw.gc.thread": "code-mode-node.worker.js",
          "openclaw.gc.worker_slot": 2,
        },
        value: expect.objectContaining({ count: 1, sum: 8 }),
      }),
    );
    expect(deliveredSamples).toBe(7);
    expect(observedParents).toEqual(Array(7).fill(undefined));
    await stopStartedOtelServices();
    expect(finishedSpans()).toEqual([]);
    expect(receiver.requests).toEqual([]);
  } finally {
    try {
      await stopStartedOtelServices();
    } finally {
      try {
        await meterProvider?.shutdown();
      } finally {
        await receiver.close();
      }
    }
  }
}, 30_000);

test.each([false, true])(
  "exports completed commentary with content capture %s",
  async (captureContent) => {
    await startOtelService({ traces: true, captureContent });
    const harness = { runId: "run-1", harnessId: "codex", trace: createDiagnosticTraceContext() };
    const run = { runId: harness.runId, trace: createChildDiagnosticTraceContext(harness.trace) };
    const commentary = {
      ...harness,
      type: "agent.commentary" as const,
      itemId: "private-item-id",
      sourceSequence: 7,
      sourceTimestampMs: Date.now(),
      textLength: 100,
      contentCaptured: true,
      contentTruncated: false,
    };
    const content = {
      modelContent: {
        outputMessages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Checking files. Bearer " + "a".repeat(80) }],
          },
        ],
      },
    };
    emitTrustedDiagnosticEvent({ ...harness, type: "harness.run.started" });
    emitTrustedDiagnosticEvent({ ...run, type: "run.started" });
    emitDiagnosticEvent(commentary);
    emitTrustedDiagnosticEventWithPrivateData(commentary, content);
    const completion = { outcome: "completed", durationMs: 1 } as const;
    emitTrustedDiagnosticEvent({ ...run, ...completion, type: "run.completed" });
    emitTrustedDiagnosticEvent({ ...harness, ...completion, type: "harness.run.completed" });
    await waitForDiagnosticEventsDrained();
    const span = finishedSpans().find((entry) => entry.name === "openclaw.harness.run");
    expect(span?.events).toHaveLength(1);
    expect(span?.events[0]).toMatchObject({
      name: "openclaw.agent.commentary",
      attributes: {
        "openclaw.harness.id": "codex",
        "openclaw.commentary.sequence": 7,
        "openclaw.commentary.text_length": 100,
      },
    });
    const exported = JSON.stringify(span?.events);
    expect(exported.includes("Checking files.")).toBe(captureContent);
    expect(exported).not.toContain("a".repeat(80));
    expect(exported).not.toContain("private-item-id");
    emitTrustedDiagnosticEventWithPrivateData(commentary, content);
    await waitForDiagnosticEventsDrained();
    expect(span?.events).toHaveLength(1);
    expect(finishedSpans()).toHaveLength(2);
  },
);

const chatSend = (scope: DiagnosticTraceContext) => ({ ...chatRpc, trace: scope }) as const;
const processedMessage = {
  type: "message.processed",
  channel: "webchat",
  durationMs: 30,
  outcome: "completed",
} as const;
const sqliteWriter = {
  type: "worker.request",
  kind: "sqlite_writer",
  requestClass: "session.transcript.append",
  phase: "completed",
  queueDepth: 0,
} as const;

const dispatched = (durationMs: number) =>
  ({ phase: "dispatch", outcome: "returned", durationMs, response: "sent" }) as const;

test("keeps acknowledged chat.send phases on the run or a root, never the RPC dispatch", async () => {
  await startOtelService({ traces: true });
  const request = createDiagnosticTraceContext();
  const rpc = chatSend(request);
  const phase = (stage: string, scope: DiagnosticTraceContext) =>
    emit({
      type: "diagnostic.phase.completed",
      name: "chat.send.dispatch",
      details: { stage, interval: true },
      trace: scope,
      startedAt: Date.now() - 1,
      durationMs: 1,
    });
  emit({ ...rpc, phase: "received" });
  emit({ ...rpc, ...dispatched(1) });
  await waitForDiagnosticEventsDrained();
  phase("request", request);
  for (const stage of ["startup", "steer", "queued"]) {
    phase(stage, request);
  }
  const run = { runId: "queued", trace: createChildDiagnosticTraceContext(request) };
  emit({ type: "run.started", ...run });
  phase("queued", run.trace);
  await waitForDiagnosticEventsDrained();
  emit({ type: "run.completed", ...run, ...completed });
  await waitForDiagnosticEventsDrained();
  const dispatch = finishedSpansNamed("openclaw.gateway.rpc.dispatch")[0]!.spanContext();
  const owner = finishedSpansNamed("openclaw.run")[0]!.spanContext();
  const phases = finishedSpansNamed("openclaw.diagnostic.phase");
  expect(phases.map((item) => item.parentSpanContext?.spanId)).toEqual([
    dispatch.spanId,
    undefined,
    undefined,
    undefined,
    owner.spanId,
  ]);
  expect(phases.some((item) => item.attributes["openclaw.parent_missing"])).toBe(false);
});

test("nests request phases and SQLite worker requests under the live Gateway RPC dispatch span", async () => {
  await startOtelService({
    traces: true,
    configure(ctx) {
      ctx.internalDiagnostics = {
        ...ctx.internalDiagnostics!,
        registerTracePropagationBridge: undefined,
      };
    },
  });
  await waitForDiagnosticEventsDrained();
  const request = createDiagnosticTraceContext();
  const rpc = chatSend(request);
  const startedAt = Date.now() - 1_000;
  const phase = (name: string, from: number, to: number, intervalsTruncated = false) => {
    const event = {
      type: "diagnostic.phase.completed",
      name,
      startedAt: startedAt + from,
      endedAt: startedAt + to,
      durationMs: to - from,
      trace: request,
    } as const;
    emit({ ...event, details: { stage: "request", interval: true } });
    emit({
      ...event,
      details: {
        stage: "request",
        intervals: 1,
        ...(intervalsTruncated ? { intervalsTruncated } : {}),
      },
    });
  };
  const sqlite = {
    ...sqliteWriter,
    durationMs: 300,
  } as const;
  emit({ ...rpc, phase: "received" });
  await waitForDiagnosticEventsDrained();
  phase("chat.send.authority", 0, 10);
  phase("chat.send.persist", 10, 400);
  emit({ ...sqlite, trace: request });
  emit({ ...sqlite, requestClass: "below.floor", durationMs: 0.5, trace: request });
  emit({ ...sqlite, kind: "catalog", requestClass: "not.sqlite", trace: request });
  emit({ ...sqlite, requestClass: "untraced" });
  emit({ ...rpc, phase: "handler", outcome: "returned", durationMs: 490, admissionMs: 10 });
  emit({ ...rpc, ...dispatched(500) });
  await waitForDiagnosticEventsDrained();
  phase("chat.send.dispatch", 500, 900, true);
  emit({
    type: "diagnostic.phase.completed",
    name: "chat.send.detail.run_admission.steer_settlement",
    startedAt: startedAt + 900,
    endedAt: startedAt + 950,
    durationMs: 50,
    details: { stage: "steer", interval: true },
    trace: request,
  });
  await waitForDiagnosticEventsDrained();

  const spans = finishedSpans();
  const dispatch = spanNamed(spans, "openclaw.gateway.rpc.dispatch")!;
  const children = spans.filter(
    (span) => span.parentSpanContext?.spanId === dispatch.spanContext().spanId,
  );
  expect(dispatch.parentSpanContext).toBeUndefined();
  expect(dispatch.attributes).toMatchObject({
    "openclaw.gateway.rpc.method": "chat.send",
    "openclaw.gateway.rpc.outcome": "returned",
    "openclaw.gateway.rpc.response": "sent",
  });
  expect(
    children
      .map((span) => `${span.name} ${String(span.attributes["openclaw.phase"])}`)
      .toSorted((a, b) => a.localeCompare(b)),
  ).toEqual([
    "openclaw.diagnostic.phase chat.send.authority",
    "openclaw.diagnostic.phase chat.send.dispatch",
    "openclaw.diagnostic.phase chat.send.dispatch",
    "openclaw.diagnostic.phase chat.send.persist",
    "openclaw.gateway.rpc.handler undefined",
    "openclaw.sqlite.request undefined",
  ]);
  for (const child of children) {
    expect(child.spanContext().traceId).toBe(dispatch.spanContext().traceId);
  }
  expect(spanNamed(children, "openclaw.sqlite.request")?.attributes).toEqual({
    "db.system.name": "sqlite",
    "openclaw.sqlite.kind": "writer",
    "openclaw.sqlite.request_class": "session.transcript.append",
  });
  expect(spans.filter((span) => span.name === "openclaw.sqlite.request")).toHaveLength(1);
  const steer = spans.find(
    (span) =>
      span.attributes["openclaw.phase"] === "chat.send.detail.run_admission.steer_settlement",
  );
  expect(steer?.parentSpanContext).toBeUndefined();
  expect(
    spans
      .filter((span) => span.name === "openclaw.diagnostic.phase")
      .map((span) => span.attributes["openclaw.phase.detail.intervalsTruncated"]),
  ).toEqual([undefined, undefined, undefined, "true", undefined]);
});

function readPhase(
  name: string,
  scope: DiagnosticTraceContext,
  startedAt: number,
  details?: { outcome: "error" },
) {
  return {
    type: "diagnostic.phase.completed",
    name,
    trace: scope,
    startedAt,
    durationMs: 1,
    details: { interval: true, read: "rpc", ...details },
  } as const;
}

async function startPostgresRpc() {
  let resolve:
    | ((context: DiagnosticTraceContext) => DiagnosticTraceContext | undefined)
    | undefined;
  const { emitHostPostgres } = await startOtelServiceWithHostUsage((ctx) => {
    const diagnostics = ctx.internalDiagnostics!;
    expectTypeOf<DiagnosticEventPrivateData>().not.toHaveProperty("postgres");
    expectTypeOf<
      NonNullable<Parameters<typeof diagnostics.emit>[1]>
    >().toEqualTypeOf<DiagnosticEventPrivateData>();
    expectTypeOf<
      NonNullable<Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[1]>
    >().toEqualTypeOf<DiagnosticEventPrivateData>();
    expectTypeOf<
      Parameters<Parameters<typeof diagnostics.onEvent>[0]>[2]
    >().toEqualTypeOf<DiagnosticEventPrivateData>();
    expectTypeOf<Parameters<ReturnType<typeof createDiagnosticsEventHandler>>[2]>().toHaveProperty(
      "postgres",
    );
    const register = diagnostics.registerTracePropagationBridge!;
    ctx.internalDiagnostics = {
      ...diagnostics,
      registerTracePropagationBridge(bridge) {
        resolve = (diagnostic) => bridge.resolveTraceContext(diagnostic, "postgres");
        return register(bridge);
      },
    };
  });
  const request = createDiagnosticTraceContext({ parentSpanId: "1111111111111111" });
  const rpc = chatSend(request);
  emit({ ...rpc, phase: "received" });
  const worker = {
    ...sqliteWriter,
    durationMs: 0.8,
    trace: request,
  } as const;
  const traceparent = formatDiagnosticTraceparent(resolve?.(request));
  if (!traceparent) {
    throw new Error("Dispatch must be ready before the first worker request");
  }
  return { rpc, worker, traceparent, resolve, emitHostPostgres };
}

test("only the broker can label PostgreSQL writes without captured statements", async () => {
  const { rpc, worker, emitHostPostgres } = await startPostgresRpc();
  const prepare = { ...worker, durationMs: 2, requestClass: "session.turn.prepare" };
  expectTypeOf<
    Extract<Parameters<typeof emit>[0], { type: "worker.request" }>
  >().not.toHaveProperty("databaseEngine");
  const claimed = { ...prepare, databaseEngine: "postgres" };
  const privateClaim = { errorMessage: "ignored", workerDatabase: { engine: "postgres" } };
  emitTrustedDiagnosticEventWithPrivateData(claimed, privateClaim);
  emitHostPostgres(prepare, { workerDatabase: { engine: "postgres", failed: true } });
  emit({ ...rpc, ...dispatched(5) });
  await waitForDiagnosticEventsDrained();
  const spans = finishedSpans();
  const dispatch = spanNamed(spans, "openclaw.gateway.rpc.dispatch")!;
  const database = spanNamed(spans, "openclaw.postgresql.request");
  expect(database?.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
  expect(database?.attributes["db.system.name"]).toBe("postgresql");
  expect(database?.status).toEqual({ code: SpanStatusCode.ERROR });
  expect(spanNamed(spans, "openclaw.sqlite.request")?.attributes["db.system.name"]).toBe("sqlite");
  expect(spans).toHaveLength(3);
});

test.each([
  ["postgres", "postgresql", "session.entry.patch.commit", "agent"],
  ["sqlite", "sqlite", "session.nativeBindings.delete", "state"],
] as const)(
  "keeps the %s worker owner and its PostgreSQL statements under the enclosing harness",
  async (requestEngine, system, requestClass, store) => {
    const { rpc, worker, resolve, emitHostPostgres } = await startPostgresRpc();
    const harness = {
      runId: "run",
      harnessId: "openclaw",
      trace: createChildDiagnosticTraceContext(rpc.trace),
    };
    emit({ ...harness, type: "harness.run.started" });
    const child = createChildDiagnosticTraceContext(harness.trace);
    expect(runWithDiagnosticTraceContext(child, getActiveDiagnosticTraceContext)).toBeUndefined();
    const traceparent = formatDiagnosticTraceparent(resolve?.(child));
    expect(traceparent).toBeDefined();
    emitHostPostgres(
      {
        ...worker,
        trace: child,
        requestClass,
        timing: {
          admissionWaitMs: 1,
          lockWaitMs: 2,
          commitMs: 3,
          nativeCommitMs: 4,
        },
      },
      {
        workerDatabase: {
          engine: requestEngine,
          postgresTiming: { lockWaitMs: 5, statementMs: 6, commitMs: 7 },
        },
        postgres: {
          traceparent: traceparent!,
          dropped: 0,
          statements: ["UPDATE", "COMMIT"].map((operation, index) => ({
            operation,
            backendPid: 1200 + index,
            store,
            startedAt: Date.now(),
            durationMs: 0.2,
            outcome: "ok" as const,
          })),
        },
      },
    );
    emit({ ...harness, type: "harness.run.completed", ...completed });
    emit({ ...rpc, ...dispatched(5) });
    await waitForDiagnosticEventsDrained();
    const spans = finishedSpans();
    const database = spanNamed(spans, `openclaw.${system}.request`)!;
    expect(database.attributes["db.system.name"]).toBe(system);
    expect(database.attributes).toMatchObject({
      "openclaw.sqlite.admission_wait_ms": 1,
      "openclaw.sqlite.lock_wait_ms": 2,
      "openclaw.sqlite.commit_ms": 3,
      "openclaw.sqlite.native_commit_ms": 4,
      "openclaw.postgresql.lock_wait_ms": 5,
      "openclaw.postgresql.statement_ms": 6,
      "openclaw.postgresql.commit_ms": 7,
    });
    expect(database.parentSpanContext?.spanId).toBe(
      spanNamed(spans, "openclaw.harness.run")!.spanContext().spanId,
    );
    expect(database.attributes["openclaw.postgresql.store"]).toBe(
      requestEngine === "postgres" ? store : undefined,
    );
    expect(database.attributes["openclaw.postgresql.backend_pid"]).toBeUndefined();
    for (const [operation, pid] of [
      ["UPDATE", 1200],
      ["COMMIT", 1201],
    ] as const) {
      const statement = spanNamed(spans, operation)!;
      expect(statement.parentSpanContext?.spanId).toBe(database.spanContext().spanId);
      expect(statement.attributes).toEqual({
        "db.system.name": "postgresql",
        "db.operation.name": operation,
        "db.query.summary": operation,
        "openclaw.postgresql.store": store,
        "openclaw.postgresql.backend_pid": pid,
      });
    }
  },
);

test("uses a recording preloaded harness for restart links, not outbound propagation", async () => {
  const { ctx } = await startOtelService({
    traces: true,
    configure(serviceContext) {
      vi.spyOn(serviceContext.internalDiagnostics!, "registerTracePropagationBridge");
    },
  });
  const bridge = vi.mocked(ctx.internalDiagnostics!.registerTracePropagationBridge!).mock
    .calls[0]![0];
  const harness = {
    runId: "interrupted",
    harnessId: "test",
    trace: createDiagnosticTraceContext(),
  };
  emit({ ...harness, type: "harness.run.started" });
  const link = bridge.resolveTraceContext(harness.trace, "restart");
  expect(bridge.resolveTraceContext(harness.trace)?.exportEligible).toBe(false);
  emit({ ...harness, type: "harness.run.completed", ...completed });
  await waitForDiagnosticEventsDrained();
  const { traceId, spanId } = finishedSpansNamed("openclaw.harness.run")[0]!.spanContext();
  expect(link).toMatchObject({ traceId, spanId, traceFlags: "01", exportEligible: true });
  expect(bridge.resolveTraceContext(harness.trace, "restart")?.exportEligible).toBe(false);
});

test("links a restarted harness only to a valid exported predecessor", async () => {
  await startOtelService({ traces: true });
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const spanId = "00f067aa0ba902b7";
  for (const restartTraceparent of [`00-${traceId}-${spanId}-01`, "invalid", undefined]) {
    const harness = { runId: "resume", harnessId: "test", trace: createDiagnosticTraceContext() };
    emitTrustedDiagnosticEventWithPrivateData(
      { ...harness, type: "harness.run.started" },
      { restartTraceparent },
    );
    emit({ ...harness, type: "harness.run.completed", ...completed });
  }
  await waitForDiagnosticEventsDrained();
  const spans = finishedSpansNamed("openclaw.harness.run");
  expect(spans.map((span) => span.links.map((link) => link.context))).toEqual([
    [expect.objectContaining({ traceId, spanId, isRemote: true })],
    [],
    [],
  ]);
  expect(spans[0]?.parentSpanContext).toBeUndefined();
  expect(spans[0]?.spanContext().traceId).not.toBe(traceId);
});

test("links live and delayed agent harness runs to the caller's RPC dispatch", async () => {
  await startOtelService({ traces: true });
  const caller = {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
    traceFlags: "01",
  };
  const rpc = {
    type: "gateway.rpc",
    method: "agent",
    trace: createChildDiagnosticTraceContext(caller),
  } as const;
  emit({ ...rpc, phase: "received" });
  const execute = (runId: string) => {
    const harness = {
      runId,
      harnessId: "test",
      trace: createChildDiagnosticTraceContext(rpc.trace),
    };
    const run = { runId, trace: createChildDiagnosticTraceContext(harness.trace) };
    emit({ ...harness, type: "harness.run.started" });
    emit({ ...run, type: "run.started" });
    emit({ ...run, type: "run.completed", ...completed });
    emit({ ...harness, type: "harness.run.completed", ...completed });
  };
  execute("live");
  await waitForDiagnosticEventsDrained();
  emit({ ...rpc, ...dispatched(10) });
  await waitForDiagnosticEventsDrained();
  execute("late");
  await waitForDiagnosticEventsDrained();
  const spans = finishedSpans();
  const dispatch = spanNamed(spans, "openclaw.gateway.rpc.dispatch")!;
  expect(dispatch.parentSpanContext).toMatchObject({
    traceId: caller.traceId,
    spanId: caller.spanId,
  });
  const harnesses = spans.filter((span) => span.name === "openclaw.harness.run");
  expect(harnesses).toHaveLength(2);
  for (const harness of harnesses) {
    expect(harness.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
    expect(harness.spanContext().traceId).toBe(caller.traceId);
    expect(harness.attributes["openclaw.parent_missing"]).toBeUndefined();
    const run = spans.find(
      (span) =>
        span.name === "openclaw.run" &&
        span.parentSpanContext?.spanId === harness.spanContext().spanId,
    );
    expect(run?.spanContext().traceId).toBe(caller.traceId);
  }
});

test("keeps live and retained PostgreSQL dispatch parents out of the plugin trace getter", async () => {
  const { rpc, traceparent, resolve } = await startPostgresRpc();
  const pluginTrace = () =>
    runWithDiagnosticTraceContext(rpc.trace, getActiveDiagnosticTraceContext);
  expect(pluginTrace()).toBeUndefined();
  emit({ ...rpc, ...dispatched(5) });
  await waitForDiagnosticEventsDrained();
  expect(pluginTrace()).toBeUndefined();
  expect(formatDiagnosticTraceparent(resolve?.(rpc.trace))).toBe(traceparent);
});

test.each(["session.history.read", "state.read"])(
  "ignores PostgreSQL metadata on generic SDK %s diagnostics",
  async (name) => {
    const { rpc, worker, traceparent } = await startPostgresRpc();
    const data = {
      errorMessage: "synthetic failure",
      postgres: {
        traceparent,
        statements: [
          {
            operation: "SELECT",
            store: "agent",
            startedAt: Date.now(),
            durationMs: 1,
            outcome: "ok" as const,
          },
        ],
        dropped: 0,
      },
    };
    emitTrustedDiagnosticEventWithPrivateData(worker, data);
    emitTrustedDiagnosticEventWithPrivateData(readPhase(name, rpc.trace, Date.now()), data);
    emit({ ...rpc, ...dispatched(5) });
    await waitForDiagnosticEventsDrained();
    const spans = finishedSpans();
    expect(spanNamed(spans, "openclaw.gateway.rpc.dispatch")).toBeDefined();
    expect(spanNamed(spans, "openclaw.diagnostic.phase")).toBeDefined();
    expect(spans.filter((span) => span.attributes["db.system.name"] === "postgresql")).toHaveLength(
      0,
    );
  },
);

test.each(["session.history.read", "state.read"])(
  "marks failed PostgreSQL %s requests even when no statement was submitted",
  async (name) => {
    const { rpc, worker, traceparent, emitHostPostgres } = await startPostgresRpc();
    const postgres = { traceparent, statements: [], dropped: 0, failed: true as const };
    emitHostPostgres(worker, { postgres });
    emitHostPostgres(readPhase(name, rpc.trace, Date.now(), { outcome: "error" }), { postgres });
    emit({ ...rpc, ...dispatched(5) });
    await waitForDiagnosticEventsDrained();
    const requests = finishedSpansNamed("openclaw.postgresql.request");
    expect(requests.map((span) => span.status)).toEqual([
      { code: SpanStatusCode.ERROR },
      { code: SpanStatusCode.ERROR },
    ]);
  },
);

test("links fast PostgreSQL statements to the RPC without exporting SQL or error text", async () => {
  const { rpc, worker, traceparent, emitHostPostgres } = await startPostgresRpc();
  const timing = {
    backendPid: 4321,
    store: "agent",
    namespace: "fixture_agent_0123456789abcdef",
    outcome: "ok",
    startedAt: Date.now(),
    durationMs: 0.2,
  } as const;
  const postgres: Parameters<typeof emitHostPostgres>[1]["postgres"] = {
    traceparent,
    dropped: 2,
    statements: [
      { ...timing, operation: "BEGIN" },
      { ...timing, operation: "SELECT", collection: "session_nodes" },
      { ...timing, operation: "INSERT", collection: "session_pending_inputs", outcome: "error" },
      { ...timing, operation: "ROLLBACK" },
    ],
  };
  emitDiagnosticEvent(worker);
  emitHostPostgres(worker, {
    postgres,
    workerDatabase: {
      engine: "postgres",
      postgresTiming: { lockWaitMs: 3, statementMs: 7, commitMs: 2 },
    },
  });
  emit({ ...rpc, ...dispatched(5) });
  await waitForDiagnosticEventsDrained();
  const spans = finishedSpans();
  const dispatch = spanNamed(spans, "openclaw.gateway.rpc.dispatch")!;
  const database = spanNamed(spans, "openclaw.postgresql.request")!;
  expect(spans).toHaveLength(6);
  expect(database.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
  expect(database.parentSpanContext?.isRemote).toBe(false);
  expect(database.attributes["db.system.name"]).toBe("postgresql");
  expect(database.attributes["openclaw.postgresql.statements_dropped"]).toBe(2);
  expect(database.attributes["db.query.text"]).toBeUndefined();
  expect(database.attributes).toMatchObject({
    "openclaw.postgresql.backend_pid": 4321,
    "openclaw.postgresql.lock_wait_ms": 3,
    "openclaw.postgresql.statement_ms": 7,
    "openclaw.postgresql.commit_ms": 2,
  });
  expect(database.attributes["openclaw.sqlite.lock_wait_ms"]).toBeUndefined();
  expect(database.attributes["openclaw.sqlite.commit_ms"]).toBeUndefined();
  expect(database.status).toEqual({ code: SpanStatusCode.UNSET });
  expect(database.attributes["openclaw.sqlite.request_class"]).toBe("session.transcript.append");
  expect(database.attributes["openclaw.postgresql.store"]).toBe("agent");
  for (const [summary, operation, collection] of [
    ["BEGIN", "BEGIN"],
    ["SELECT session_nodes", "SELECT", "session_nodes"],
    ["INSERT session_pending_inputs", "INSERT", "session_pending_inputs"],
    ["ROLLBACK", "ROLLBACK"],
  ] as const) {
    const span = spanNamed(spans, summary)!;
    expect(spans.indexOf(dispatch)).toBeLessThan(spans.indexOf(span));
    expect(spans.indexOf(database)).toBeLessThan(spans.indexOf(span));
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.parentSpanContext?.spanId).toBe(database.spanContext().spanId);
    expect(span.spanContext().traceId).toBe(dispatch.spanContext().traceId);
    expect(span.attributes).toEqual({
      "db.system.name": "postgresql",
      "db.operation.name": operation,
      "db.namespace": "fixture_agent_0123456789abcdef",
      "openclaw.postgresql.store": "agent",
      "openclaw.postgresql.backend_pid": 4321,
      ...(collection ? { "db.collection.name": collection } : {}),
      "db.query.summary": summary,
    });
    expect(span.status).toEqual({
      code: operation === "INSERT" ? SpanStatusCode.ERROR : SpanStatusCode.UNSET,
    });
  }
});

test.each(["session.history.read", "state.read"])(
  "keeps a queued PostgreSQL %s on its completed run, not the live harness",
  async (name) => {
    const { emitHostPostgres } = await startOtelServiceWithHostUsage();
    const harness = { runId: "run", harnessId: "openclaw", trace: createDiagnosticTraceContext() };
    const run = { runId: harness.runId, trace: createChildDiagnosticTraceContext(harness.trace) };
    emit({ ...harness, type: "harness.run.started" });
    emit({ ...run, type: "run.started" });
    emit({ ...run, type: "run.completed", ...completed });
    const span = spanNamed(finishedSpans(), "openclaw.run")!;
    const { traceId, spanId } = span.spanContext();
    emitHostPostgres(readPhase(name, run.trace, Date.now() - 1), {
      postgres: {
        traceparent: formatDiagnosticTraceparent({ traceId, spanId })!,
        dropped: 0,
        bridgeMs: 0.75,
        roundTrips: 1,
        statementMs: 0.1,
        statements: [
          {
            operation: "SELECT",
            store: "state",
            startedAt: Date.now(),
            durationMs: 0.1,
            outcome: "ok",
          },
        ],
      },
    });
    await waitForDiagnosticEventsDrained();
    const spans = finishedSpans();
    const database = spanNamed(spans, "openclaw.postgresql.request")!;
    expect(database.parentSpanContext).toMatchObject({ spanId, isRemote: false });
    expect(database.attributes).toMatchObject({
      "openclaw.sqlite.request_class": name === "state.read" ? "state-read" : "history-page",
      "openclaw.postgresql.bridge_ms": 0.75,
      "openclaw.postgresql.round_trips": 1,
      "openclaw.postgresql.statement_ms": 0.1,
    });
    for (const recorded of spans) {
      expect(recorded.attributes).not.toHaveProperty(["db.query.text"]);
    }
    expect(spanNamed(spans, "SELECT")?.parentSpanContext?.spanId).toBe(
      database.spanContext().spanId,
    );
  },
);

test("keeps dispatch and handler span durations equal to the measured RPC timings", async () => {
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const request = createDiagnosticTraceContext();
  const rpc = chatSend(request);
  const receivedAfter = Date.now();
  emit({ ...rpc, phase: "received" });
  const receivedBefore = Date.now();
  await waitForDiagnosticEventsDrained();
  emit({ ...rpc, phase: "handler", outcome: "returned", durationMs: 7, admissionMs: 3 });
  emit({ ...rpc, ...dispatched(0.6) });
  await waitForDiagnosticEventsDrained();

  const spans = finishedSpans();
  const ms = (time: readonly [number, number]) => time[0] * 1_000 + time[1] / 1_000_000;
  const dispatch = spanNamed(spans, "openclaw.gateway.rpc.dispatch")!;
  expect(ms(dispatch.startTime)).toBeGreaterThanOrEqual(receivedAfter - 1);
  expect(ms(dispatch.startTime)).toBeLessThanOrEqual(receivedBefore + 1);
  expect(ms(dispatch.endTime) - ms(dispatch.startTime)).toBeCloseTo(0.6, 3);
  const handler = spanNamed(spans, "openclaw.gateway.rpc.handler")!;
  expect(ms(handler.endTime) - ms(handler.startTime)).toBeCloseTo(7, 3);
  expect(handler.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
});

test("ends the oldest live dispatch span at its start when its completion never arrives", async () => {
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const requests = Array.from({ length: 4097 }, () => createDiagnosticTraceContext());
  for (const request of requests) {
    emit({ ...chatRpc, phase: "received", trace: request });
  }
  await waitForDiagnosticEventsDrained();
  const ended = finishedSpansNamed("openclaw.gateway.rpc.dispatch");
  expect(ended).toHaveLength(1);
  expect(ended[0]?.status).toMatchObject({ message: "completion not observed" });
  expect(ended[0]?.duration).toEqual([0, 0]);
});

test("keeps a message dispatch that shares the request trace separate from the RPC dispatch span", async () => {
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const request = createDiagnosticTraceContext();
  const rpc = chatSend(request);
  emit({ ...rpc, phase: "received" });
  await waitForDiagnosticEventsDrained();
  emit({ type: "message.dispatch.started", channel: "webchat", source: "gateway", trace: request });
  emit({ ...rpc, ...dispatched(20) });
  emit({ ...processedMessage, trace: request });
  await waitForDiagnosticEventsDrained();

  const spans = finishedSpans();
  const dispatches = spans.filter((span) => span.name === "openclaw.gateway.rpc.dispatch");
  const messages = spans.filter((span) => span.name === "openclaw.message.processed");
  expect(dispatches).toHaveLength(1);
  expect(messages).toHaveLength(1);
  expect(dispatches[0]?.attributes).toMatchObject({
    "openclaw.gateway.rpc.method": "chat.send",
    "openclaw.gateway.rpc.outcome": "returned",
  });
  expect(dispatches[0]?.attributes["openclaw.channel"]).toBeUndefined();
  expect(messages[0]?.attributes).toMatchObject({
    "openclaw.channel": "webchat",
    "openclaw.outcome": "completed",
  });
  expect(messages[0]?.attributes["openclaw.gateway.rpc.method"]).toBeUndefined();
});

test("ends a live RPC dispatch span when the exporter stops", async () => {
  const { service, ctx } = await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const request = createDiagnosticTraceContext();
  emit({ ...chatRpc, trace: request, phase: "received" });
  await waitForDiagnosticEventsDrained();
  expect(finishedSpansNamed("openclaw.gateway.rpc.dispatch")).toHaveLength(0);

  await service.stop?.(ctx);

  const dispatches = finishedSpansNamed("openclaw.gateway.rpc.dispatch");
  expect(dispatches).toHaveLength(1);
  expect(dispatches[0]?.attributes["openclaw.gateway.rpc.method"]).toBe("chat.send");
  expect(dispatches[0]?.parentSpanContext).toBeUndefined();
});

test("parents run SQLite work under the message span once the RPC dispatch has completed", async () => {
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const request = createDiagnosticTraceContext();
  const rpc = chatSend(request);
  emit({ ...rpc, phase: "received" });
  await waitForDiagnosticEventsDrained();
  emit({ ...rpc, ...dispatched(20) });
  emit({ type: "message.dispatch.started", channel: "webchat", source: "gateway", trace: request });
  emit({
    ...sqliteWriter,
    requestClass: "interactive",
    durationMs: 5,
    trace: request,
  });
  emit({ ...processedMessage, trace: request });
  await waitForDiagnosticEventsDrained();

  const spans = finishedSpans();
  const message = spans.find((span) => span.name === "openclaw.message.processed");
  const sqlite = spans.find((span) => span.name === "openclaw.sqlite.request");
  expect(message).toBeDefined();
  expect(sqlite?.parentSpanContext?.spanId).toBe(message?.spanContext().spanId);
});

test("exports SQLite wait, commit and checkpoint timing with the lock holder", async () => {
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const request = createDiagnosticTraceContext();
  const rpc = chatSend(request);
  emit({ ...rpc, phase: "received" });
  await waitForDiagnosticEventsDrained();
  emit({
    ...sqliteWriter,
    durationMs: 40,
    trace: request,
    timing: {
      enqueued: 100,
      dispatched: 104.25,
      posted: 104.5,
      received: 105.5,
      executeStarted: 110,
      executeFinished: 130,
      admissionWaitMs: 3,
      lockWaitMs: 2,
      commitMs: 6,
      nativeCommitMs: 5,
      walCheckpointMs: 4,
    },
    lockHolderOperation: "session.compact",
  });
  emit({ ...rpc, ...dispatched(50) });
  await waitForDiagnosticEventsDrained();

  expect(spanNamed(finishedSpans(), "openclaw.sqlite.request")?.attributes).toEqual({
    "db.system.name": "sqlite",
    "openclaw.sqlite.kind": "writer",
    "openclaw.sqlite.request_class": "session.transcript.append",
    "openclaw.sqlite.queue_wait_ms": 4.3,
    "openclaw.sqlite.delivery_ms": 1,
    "openclaw.sqlite.admission_wait_ms": 3,
    "openclaw.sqlite.lock_wait_ms": 2,
    "openclaw.sqlite.execute_ms": 20,
    "openclaw.sqlite.commit_ms": 6,
    "openclaw.sqlite.native_commit_ms": 5,
    "openclaw.sqlite.wal_checkpoint_ms": 4,
    "openclaw.sqlite.lock_holder_operation": "session.compact",
  });
});

test("exports a plugin reload as its own root and links calls it interrupted", async () => {
  await startOtelService({ traces: true });
  await waitForDiagnosticEventsDrained();
  const call = createDiagnosticTraceContext();
  const reload = createDiagnosticTraceContext();
  const now = Date.now();
  emit({
    type: "diagnostic.phase.completed",
    name: "gateway.plugin_reload",
    startedAt: now - 50,
    endedAt: now,
    durationMs: 50,
    trace: reload,
    details: { root: true, trigger: "reload", outcome: "applied", pluginIds: "demo" },
  });
  await waitForDiagnosticEventsDrained();
  emit({
    type: "diagnostic.phase.completed",
    name: "gateway.plugin_reload.interrupted_call",
    startedAt: now - 10,
    endedAt: now - 10,
    durationMs: 0,
    trace: call,
    details: { pluginId: "demo", linkTraceId: reload.traceId, linkSpanId: reload.spanId! },
  });
  await waitForDiagnosticEventsDrained();

  const spans = finishedSpans();
  const phaseSpan = (name: string) =>
    spans.find((span) => span.attributes["openclaw.phase"] === name)!;
  const root = phaseSpan("gateway.plugin_reload");
  const interrupted = phaseSpan("gateway.plugin_reload.interrupted_call");
  expect(root.parentSpanContext).toBeUndefined();
  expect(root.attributes).toEqual({
    "openclaw.phase": "gateway.plugin_reload",
    "openclaw.phase.detail.trigger": "reload",
    "openclaw.phase.detail.outcome": "applied",
    "openclaw.phase.detail.pluginIds": "demo",
  });
  expect(interrupted.attributes).not.toHaveProperty("openclaw.phase.detail.linkSpanId");
  expect(interrupted.links.map((link) => link.context.spanId)).toEqual([root.spanContext().spanId]);
});

test("puts the chat.history reply type and size on the handler span", async () => {
  await startOtelService({ traces: true });
  const rpc = { type: "gateway.rpc", method: "chat.history", phase: "handler" } as const;
  const timing = { outcome: "returned", durationMs: 20, admissionMs: 5 } as const;
  emit({ ...rpc, ...timing, reply: { type: "delta", bytes: 1_234 } });
  emit({ ...rpc, ...timing, reply: { type: "reset" } });
  emit({ ...rpc, ...timing });
  await waitForDiagnosticEventsDrained();
  const attributes = finishedSpansNamed("openclaw.gateway.rpc.handler").map((span) => [
    span.attributes["openclaw.gateway.rpc.reply_type"],
    span.attributes["openclaw.gateway.rpc.reply_bytes"],
  ]);
  expect(attributes).toEqual([
    ["delta", 1_234],
    ["reset", undefined],
    [undefined, undefined],
  ]);
});

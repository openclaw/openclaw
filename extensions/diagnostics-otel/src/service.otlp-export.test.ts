import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  context,
  createTraceState,
  diag,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { hostDetector } from "@opentelemetry/resources";
import {
  SamplingDecision,
  TraceIdRatioBasedSampler,
  TracerProvider,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";
import { createChannelPairingChallengeIssuer } from "openclaw/plugin-sdk/channel-pairing";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  emitDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext as getExportedTrace,
  onDiagnosticEvent,
  onInternalDiagnosticEvent,
  parseDiagnosticTraceparent,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import {
  registerDiagnosticTracePropagationBridge,
  runWithDiagnosticTraceContext,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  createSubsystemLogger,
  resetLogger,
  setLoggerOverride,
} from "openclaw/plugin-sdk/runtime-env";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  captureCronNoticeTrace,
  createGatewayStartupTrace,
  logMessageDispatchStarted,
  logMessageProcessed,
  runOtelBackgroundCompletion,
  runWithDashboardTurnTrace,
  runWithWorkshopTrace,
  dispatchWithBindingRefresh,
  sendGroupOtelReplies,
  sendOtelChannelReply,
  sendOtelCronAnnouncement,
  startDiagnosticGatewayHttpSpan,
} from "../../../test/e2e/qa-lab/runtime/otel-background.test-support.js";
import {
  callStdioTraceProbe,
  openMcpTraceProbe,
} from "../../../test/e2e/qa-lab/runtime/otel-mcp.test-support.js";
import { runModelCallAndCaptureTraceparent } from "../../../test/e2e/qa-lab/runtime/otel-model-call.test-support.js";
import { startLocalOtlpReceiver } from "../../../test/e2e/qa-lab/runtime/otel-test-support.js";
import { MAX_RETAINED_TRUSTED_SPAN_CONTEXTS } from "./service-constants.js";
import { createControlUiTelemetryRelay } from "./service-control-ui-relay.js";
import { createDiagnosticsOtelService } from "./service.js";
import {
  captureOtelDiagnostics,
  collectTestMetrics,
  installRealOtelSdkTestHarness,
  installTestMeter,
  PRELOAD_ENV,
} from "./service.real-sdk.test-support.js";
import {
  clearOtelGlobals,
  createOtelContext,
  emitRealSdkSignals,
  registeredOtelGlobals,
  registeredOtelLogs,
  startOtelService,
  startOtlpReceiver,
  SPAN_ID,
  TRACE_ID,
} from "./service.test-helpers.js";

const sdk = installRealOtelSdkTestHarness({
  env: ["OTEL_RESOURCE_ATTRIBUTES", "OTEL_NODE_RESOURCE_DETECTORS", "OTEL_SERVICE_NAME"],
});
const collector = "https://collector.example.com/otlp";

const emit = (event: Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[0]) =>
  emitTrustedDiagnosticEventWithPrivateData(event, {});

function releasePreloadedOtelGlobals() {
  clearOtelGlobals();
  process.env[PRELOAD_ENV] = "0";
}

function relayClick(relay: ReturnType<typeof createControlUiTelemetryRelay>) {
  const span = {
    name: "ui.click",
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    startTimeUnixNano: "1000000",
    endTimeUnixNano: "2000000",
  };
  relay.relay({ traces: { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] } });
}

test("flushes Control UI spans while the excluded machine ID is pending", async () => {
  releasePreloadedOtelGlobals();
  const machineId = Promise.withResolvers<string>();
  const host = vi.spyOn(hostDetector, "detect").mockReturnValue({
    attributes: { "host.id": machineId.promise, "host.name": "gateway.example.test" },
  });
  onTestFinished(() => host.mockRestore());
  const receiver = await startOtlpReceiver();
  onTestFinished(() => receiver.close());
  const relay = createControlUiTelemetryRelay();
  const service = createDiagnosticsOtelService(relay);
  const ctx = createOtelContext(receiver.endpoint, { traces: true });
  ctx.config.diagnostics!.otel!.controlUi = true;
  try {
    await service.start(ctx);
    relayClick(relay);
    await service.stop?.(ctx);
    expect(host).toHaveBeenCalledOnce();
    expect(receiver.requests.map((request) => request.url)).toEqual(["/v1/traces"]);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  } finally {
    machineId.resolve("synthetic-machine");
  }
});

test.each(["runtime", "operator", "detectors"] as const)(
  "shares Gateway identity with Control UI spans (%s)",
  async (source) => {
    releasePreloadedOtelGlobals();
    process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment.name=test";
    if (source === "operator") {
      process.env.OTEL_NODE_RESOURCE_DETECTORS = "serviceinstance,process,env";
      process.env.OTEL_RESOURCE_ATTRIBUTES += ",service.instance.id=blue,service.version=custom";
    } else if (source === "detectors") {
      process.env.OTEL_NODE_RESOURCE_DETECTORS = "env,host,process,serviceinstance";
      process.env.OTEL_RESOURCE_ATTRIBUTES += ",host.id=fallback,service.instance.id=shared";
      const host = vi.spyOn(hostDetector, "detect").mockReturnValue({
        attributes: { "host.id": Promise.resolve(undefined) },
      });
      onTestFinished(() => host.mockRestore());
    }
    const receiver = await startOtlpReceiver();
    onTestFinished(() => receiver.close());
    const exported = vi.spyOn(OTLPTraceExporter.prototype, "export");
    onTestFinished(() => exported.mockRestore());
    const metrics = vi.spyOn(OTLPMetricExporter.prototype, "export");
    onTestFinished(() => metrics.mockRestore());
    const relay = createControlUiTelemetryRelay();
    const service = createDiagnosticsOtelService(relay, "1.2.3");
    const ctx = createOtelContext(receiver.endpoint, { traces: true, metrics: true });
    ctx.internalDiagnostics!.getRuntimeIdentity = () => ({ processInstanceId: "process-1" });
    ctx.config.diagnostics!.otel!.controlUi = true;
    ctx.config.diagnostics!.otel!.serviceName = "gateway";
    await service.start(ctx);
    try {
      await emitRealSdkSignals();
      relayClick(relay);
    } finally {
      await service.stop?.(ctx);
    }
    const spans = exported.mock.calls.flatMap(([batch]) => batch);
    const browser = spans.find((span) => span.name === "ui.click")?.resource.attributes;
    const gateway = spans.find((span) => span.name === "openclaw.run")?.resource.attributes;
    for (const key of [
      "host.id",
      "process.command_args",
      "process.command",
      "process.executable.path",
      "process.owner",
    ]) {
      expect.soft(Object.hasOwn(browser ?? {}, key), key).toBe(false);
    }
    const metricResource = metrics.mock.calls[0]?.[0].resource.attributes;
    expect(metricResource?.["service.name"]).toBe("gateway");
    const metricId = metricResource?.["service.instance.id"];
    if (source === "detectors") {
      expect(metricId).toEqual(expect.any(String));
      expect(metricId).not.toBe("shared");
      expect(gateway?.["host.id"]).toBe("fallback");
    } else if (source === "operator") {
      expect(metricId).toBe("blue");
    } else {
      expect.soft(metricId).toBeUndefined();
      expect.soft(metricResource?.["service.version"]).toBeUndefined();
      expect(browser?.["host.name"]).toEqual(expect.any(String));
      expect(browser?.["host.name"]).toBe(gateway?.["host.name"]);
    }
    for (const [name, serviceName] of [
      ["openclaw.run", "gateway"],
      ["ui.click", "gateway-control-ui"],
    ]) {
      expect(spans.find((span) => span.name === name)?.resource.attributes).toMatchObject({
        "service.name": serviceName,
        "service.instance.id": source === "runtime" ? "process-1" : metricId,
        "service.version": source === "operator" ? "custom" : "1.2.3",
        "deployment.environment.name": "test",
        "process.pid": process.pid,
      });
    }
  },
);

async function collectSignals(
  configure: (ctx: ReturnType<typeof createOtelContext>, endpoint: string) => void,
  flags = { traces: true, metrics: true, logs: true },
) {
  const receiver = await startOtlpReceiver();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: receiver.endpoint,
    ...flags,
    configure: (serviceContext) => configure(serviceContext, receiver.endpoint),
  });
  await emitRealSdkSignals();
  await service.stop?.(ctx);
  return { requests: receiver.requests, ctx };
}

const completed = { outcome: "completed", durationMs: 80 } as const;
const runBase = { runId: "run-otlp", provider: "openai", model: "gpt-5.6-luna" };

test.each([false, true])(
  "gates log identities at both exporters on captureContent=%s",
  async (captureContent) => {
    const senderId = "+15550001111";
    const childSessionKey = `agent:main:whatsapp:direct:${senderId}`;
    const receiver = startLocalOtlpReceiver([senderId, childSessionKey]);
    const port = await receiver.listen();
    onTestFinished(() => receiver.close());
    const stateDir = mkdtempSync(path.join(tmpdir(), "otel-log-privacy-"));
    resetLogger();
    setLoggerOverride({
      level: "warn",
      consoleLevel: "silent",
      file: path.join(stateDir, "test.log"),
    });
    onTestFinished(() => {
      resetLogger();
      rmSync(stateDir, { recursive: true, force: true });
    });
    releasePreloadedOtelGlobals();
    const { service, ctx } = await startOtelService({
      endpoint: `http://127.0.0.1:${port}`,
      logs: true,
      logsExporter: "both",
      ...(captureContent ? { captureContent } : {}),
    });
    const stdout: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    onTestFinished(() => spy.mockRestore());
    const issueChallenge = createChannelPairingChallengeIssuer({
      channel: "whatsapp",
      accountId: "default",
      upsertPairingRequest: async () => ({ code: "", created: false, refused: "queue-full" }),
    });
    await issueChallenge({
      senderId,
      senderIdLine: `Your phone number: ${senderId}`,
      sendPairingReply: async () => {},
    });
    createSubsystemLogger("agents/subagent-registry").warn(
      "failed to persist killed subagent session timing",
      { childSessionKey, child_session_key: childSessionKey, sender_id: senderId },
    );
    await waitForDiagnosticEventsDrained();
    await service.stop?.(ctx);
    spy.mockRestore();
    expect(receiver.capturedRequests).toEqual([
      expect.objectContaining({ signal: "logs", status: 200, logCount: 2 }),
    ]);
    expect(receiver.capturedLogRecords.map((record) => record.body)).toEqual(
      captureContent
        ? [
            "DM pairing request refused: queue-full",
            "failed to persist killed subagent session timing",
          ]
        : ["log", "log"],
    );
    for (const exported of [receiver.capturedBodyText.logs?.join("\n"), stdout.join("")]) {
      expect(exported).toContain("WARN");
      expect(exported).toContain("queue-full");
      expect(exported?.includes(childSessionKey)).toBe(captureContent);
      expect(exported?.includes(senderId)).toBe(captureContent);
    }
  },
);

test("bounds tool metric series across collections while preserving span parameter lengths", async () => {
  const { reader } = installTestMeter();
  const paramsKey = "openclaw.tool.params";
  await startOtelService({ traces: true, metrics: true });
  for (const iteration of [1, 2]) {
    for (const paramsSummary of [
      { kind: "string", length: iteration * 3 },
      { kind: "array", length: iteration * 5 },
    ] as const) {
      const tool = { toolName: "read", paramsSummary };
      emit({ type: "tool.execution.completed", ...tool, durationMs: 17 });
      emit({ type: "tool.execution.blocked", ...tool, deniedReason: "policy", reason: "Blocked" });
    }
    await waitForDiagnosticEventsDrained();
    const exported = await collectTestMetrics(reader, "openclaw.tool.execution.");
    if (iteration !== 2) {
      continue;
    }
    for (const suffix of ["duration_ms", "blocked"]) {
      const points = exported.find((metric) => metric.descriptor.name.endsWith(suffix))?.dataPoints;
      expect(points).toHaveLength(2);
      const kinds = points?.map((point) => point.attributes[`${paramsKey}.kind`]).toSorted();
      expect(kinds).toEqual(["array", "string"]);
      for (const point of points ?? []) {
        expect(point.attributes).not.toHaveProperty(`${paramsKey}.length`);
        expect(typeof point.value === "number" ? point.value : point.value.count).toBe(2);
      }
    }
  }
  await sdk.provider.forceFlush();
  expect(
    sdk.exporter
      .getFinishedSpans()
      .map((span) => span.attributes[`${paramsKey}.length`])
      .toSorted((a, b) => Number(a) - Number(b)),
  ).toEqual([3, 3, 5, 5, 6, 6, 10, 10]);
});

test.each([
  ["config", "/v1/traces/", "traces metrics logs"],
  ["environment", "/?tenant=team/", "traces?tenant=team/ metrics?tenant=team/ logs?tenant=team/"],
  [
    "config",
    "/v1/traces/?tenant=team/",
    "traces/?tenant=team/ metrics?tenant=team/ logs?tenant=team/",
  ],
] as const)(
  "routes real exporters from %s endpoint %s",
  async (source, suffix, expected) => {
    const { requests } = await collectSignals((ctx, endpoint) => {
      const otel = ctx.config.diagnostics!.otel!;
      otel.endpoint = `${endpoint}/api/public/otel${suffix}`;
      if (source === "environment") {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = otel.endpoint;
        delete otel.endpoint;
      }
    });
    expect(new Set(requests.map((request) => request.url))).toEqual(
      new Set(expected.split(" ").map((signal) => `/api/public/otel/v1/${signal}`)),
    );
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.contentType).toBe("application/x-protobuf");
    }
  },
  30_000,
);

test("merges exporter headers with config and required protobuf precedence", async () => {
  process.env.OTEL_EXPORTER_OTLP_HEADERS =
    "x-env-only=env-value,x-precedence=env-value,content-type=text/plain";
  const { requests } = await collectSignals((ctx, endpoint) => {
    const otel = ctx.config.diagnostics!.otel!;
    otel.tracesEndpoint = `${endpoint}/custom-traces?tenant=red`;
    otel.metricsEndpoint = `${endpoint}/custom-metrics/`;
    otel.logsEndpoint = `${endpoint}/v1/traces`;
    otel.headers = {
      "content-type": "application/json",
      "x-config-only": "config-value",
      "x-precedence": "config-value",
    };
  });
  expect(new Set(requests.map((request) => request.url))).toEqual(
    new Set(["/custom-traces?tenant=red", "/custom-metrics/", "/v1/traces"]),
  );
  for (const request of requests) {
    expect(request).toMatchObject({
      method: "POST",
      headers: {
        "content-type": "application/x-protobuf",
        "x-config-only": "config-value",
        "x-env-only": "env-value",
        "x-precedence": "config-value",
      },
    });
  }
}, 30_000);

test("does not auto-enable rejected traces when metrics start the real SDK", async () => {
  process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf";
  process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "grpc";
  process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = "http/protobuf";
  const { requests, ctx } = await collectSignals(
    (serviceContext) => {
      delete serviceContext.config.diagnostics!.otel!.protocol;
    },
    { traces: true, metrics: true, logs: false },
  );
  expect(new Set(requests.map((request) => request.url))).toEqual(new Set(["/v1/metrics"]));
  expect(ctx.logger.warn).toHaveBeenCalledWith(
    "diagnostics-otel: unsupported traces protocol grpc; OTLP export disabled",
  );
}, 30_000);

test("distinguishes two MCP servers with colliding names in one catalog", async () => {
  releasePreloadedOtelGlobals();
  const probe = await openMcpTraceProbe("streamable-http", {
    serverName: "docs:search",
    siblingName: "docs-search",
  });
  const receiver = await startOtlpReceiver();
  onTestFinished(() => receiver.close());
  const exported = vi.spyOn(OTLPTraceExporter.prototype, "export");
  onTestFinished(() => exported.mockRestore());
  const { service, ctx } = await startOtelService({ endpoint: receiver.endpoint, traces: true });
  const tool = {
    toolName: "probe__ping",
    toolSource: "mcp" as const,
    trace: createDiagnosticTraceContext(),
  };
  try {
    emit({ type: "tool.execution.started", ...tool });
    await runWithDiagnosticTraceContext(tool.trace, async () => {
      await probe.call();
      await probe.call("docs-search");
    });
    emit({ type: "tool.execution.completed", ...tool, durationMs: 10 });
    await waitForDiagnosticEventsDrained();
  } finally {
    await service.stop?.(ctx);
  }
  const calls = exported.mock.calls
    .flatMap(([batch]) => batch)
    .filter((span) => span.name === "tools/call");
  expect(calls.map((span) => span.attributes["openclaw.mcp.server"])).toEqual([
    "docs-search",
    "docs-search-2",
  ]);
});

async function startSampledMcpExport() {
  const receiver = await startOtlpReceiver();
  onTestFinished(() => receiver.close());
  const exported = vi.spyOn(OTLPTraceExporter.prototype, "export");
  onTestFinished(() => exported.mockRestore());
  const { service, ctx } = await startOtelService({
    endpoint: receiver.endpoint,
    traces: true,
    configure: (fixture) => {
      fixture.config.diagnostics!.otel!.sampleRate = 1;
    },
  });
  const sampler = vi.spyOn(TraceIdRatioBasedSampler.prototype, "shouldSample").mockReturnValueOnce({
    decision: SamplingDecision.RECORD_AND_SAMPLED,
    traceState: createTraceState("vendor=value"),
  });
  onTestFinished(() => sampler.mockRestore());
  const tool = {
    toolName: "probe__ping",
    toolSource: "mcp" as const,
    trace: createDiagnosticTraceContext(),
  };
  return { service, ctx, exported, tool };
}

test("sends the exported subscription parent only on the opted-in stdio listen request", async ({
  signal,
}) => {
  releasePreloadedOtelGlobals();
  const { service, ctx, exported, tool } = await startSampledMcpExport();
  let receipt: Awaited<ReturnType<typeof callStdioTraceProbe>>;
  try {
    emit({ type: "tool.execution.started", ...tool });
    receipt = await runWithDiagnosticTraceContext(tool.trace, () => callStdioTraceProbe(signal));
    emit({ type: "tool.execution.completed", ...tool, durationMs: 10 });
    await waitForDiagnosticEventsDrained();
  } finally {
    await service.stop?.(ctx);
  }
  const spans = exported.mock.calls.flatMap(([batch]) => batch);
  const parent = spans.find((span) => span.name === "openclaw.tool.execution")!.spanContext();
  expect(parent.traceState?.serialize()).toBe("vendor=value");
  for (const [method, key] of [
    ["tools/call", "call"],
    ["subscriptions/listen", "subscription"],
  ] as const) {
    const request = spans.find((span) => span.name === method)!;
    expect(request.parentSpanContext?.spanId).toBe(parent.spanId);
    expect(request.attributes["openclaw.outcome"]).toBe("success");
    expect(receipt.traced).toMatchObject({
      [key]: {
        traceparent: `00-${parent.traceId}-${request.spanContext().spanId}-01`,
        tracestate: "vendor=value",
      },
    });
    expect(receipt.traced).not.toHaveProperty([key, "baggage"]);
  }
  expect(receipt.untraced).toHaveProperty("call");
  expect.soft(receipt.untraced).not.toHaveProperty("call.traceparent");
  expect.soft(receipt.untraced).not.toHaveProperty("call.tracestate");
  expect(spans.filter((span) => span.name === "tools/call")).toHaveLength(1);
});

test.each(["streamable-http", "sse"] as const)(
  "parents the %s server's trace to the exported MCP request, not the tool",
  async (transport) => {
    releasePreloadedOtelGlobals();
    const cold = transport === "streamable-http";
    const serverName = cold ? "docs:search" : "Ticket Search";
    const probe = await openMcpTraceProbe(transport, { fullContext: true, cold, serverName });
    const { service, ctx, exported, tool } = await startSampledMcpExport();
    try {
      const upstream = trace.setSpanContext(context.active(), {
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        traceFlags: 1,
        traceState: createTraceState("ambient=unrelated"),
      });
      context.with(upstream, () => emit({ type: "tool.execution.started", ...tool }));
      await runWithDiagnosticTraceContext(tool.trace, probe.call);
      await expect(runWithDiagnosticTraceContext(tool.trace, probe.fail)).resolves.toMatchObject({
        isError: true,
      });
      emit({ type: "tool.execution.completed", ...tool, durationMs: 10 });
      await waitForDiagnosticEventsDrained();
      await runWithDiagnosticTraceContext(tool.trace, probe.list);
    } finally {
      await service.stop?.(ctx);
    }
    const spans = exported.mock.calls.flatMap(([batch]) => batch);
    const parent = spans.find((span) => span.name === "openclaw.tool.execution")!.spanContext();
    expect(parent.traceId).not.toBe(TRACE_ID);
    expect(parent.traceState?.serialize()).toBe("vendor=value");
    const clients = spans.filter((span) => span.kind === SpanKind.CLIENT);
    const requests = cold
      ? [
          "server/discover",
          "subscriptions/listen",
          "tools/list",
          "tools/call",
          "tools/call",
          "tools/list",
        ]
      : ["tools/call", "tools/call", "tools/list"];
    expect(clients.map((span) => span.name)).toEqual(requests);
    expect(clients.every((span) => span.parentSpanContext?.spanId === parent.spanId)).toBe(true);
    const [client, failed, late] = clients.slice(-3);
    if (!client || !failed || !late) {
      throw new Error("Expected all three MCP requests");
    }
    expect(late.name).toBe("tools/list");
    expect(late.parentSpanContext?.spanId).toBe(parent.spanId);
    expect(failed.attributes).toMatchObject({
      "gen_ai.tool.name": "fail",
      "openclaw.outcome": "error",
      "error.type": "_OTHER",
    });
    expect(failed.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed.parentSpanContext?.spanId).toBe(parent.spanId);
    expect(client.name).toBe("tools/call");
    expect(JSON.stringify(clients.map((s) => [s.attributes, s.status]))).not.toContain(
      "private response",
    );
    expect(client.parentSpanContext).toMatchObject({
      traceId: parent.traceId,
      spanId: parent.spanId,
    });
    expect(client.attributes).toMatchObject({
      "mcp.method.name": "tools/call",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "ping",
      "openclaw.mcp.server": cold ? "docs-search" : "Ticket-Search",
      "openclaw.mcp.transport": transport,
      "openclaw.outcome": "success",
    });
    expect(client.spanContext().spanId).not.toBe(failed.spanContext().spanId);
    const parents = clients.map((span) => `00-${parent.traceId}-${span.spanContext().spanId}-01`);
    const states = requests.map(() => "vendor=value");
    if (cold) {
      expect(clients[1]?.attributes).toMatchObject({
        "mcp.method.name": "subscriptions/listen",
        "openclaw.outcome": "success",
      });
      expect(probe.methods).toEqual(requests);
    }
    expect(probe.seen).toEqual(parents);
    expect(probe.states).toEqual(states);
  },
);

test.each(["completed", "error"] as const)(
  "propagates a rooted OTLP trace with late children after %s",
  async (outcome) => {
    const receiver = startLocalOtlpReceiver();
    const port = await receiver.listen();
    const endpoint = `http://127.0.0.1:${port}`;
    releasePreloadedOtelGlobals();

    const peerProvider = new TracerProvider({
      spanProcessors: [
        new SimpleSpanProcessor({
          exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
        }),
      ],
    });
    const peerTracer = peerProvider.getTracer("openclaw-otel-peer");
    const peerRoot = peerTracer.startSpan("peer.request");
    const peerRootContext = peerRoot.spanContext();
    const inboundParent = parseDiagnosticTraceparent(
      `00-${peerRootContext.traceId}-${peerRootContext.spanId}-${peerRootContext.traceFlags.toString(16).padStart(2, "0")}`,
    )!;

    const { service, ctx } = await startOtelService({ endpoint, traces: true });

    try {
      const message = { channel: "web", trace: createChildDiagnosticTraceContext(inboundParent) };
      const harness = {
        ...runBase,
        harnessId: "openclaw",
        trace: createChildDiagnosticTraceContext(message.trace),
      };
      const run = { ...runBase, trace: createChildDiagnosticTraceContext(harness.trace) };
      emit({ type: "message.dispatch.started", ...message, source: "http" });
      emit({ type: "harness.run.started", ...harness });
      emit({ type: "run.started", ...run });
      const outboundTraceparent = await runModelCallAndCaptureTraceparent({
        ...run,
        callId: "call-live-bridge",
      });
      const outboundContext = parseDiagnosticTraceparent(outboundTraceparent);
      expect(outboundContext).toBeDefined();
      const peerCallback = peerTracer.startSpan(
        "peer.callback",
        {},
        trace.setSpanContext(context.active(), {
          traceId: outboundContext!.traceId,
          spanId: outboundContext!.spanId!,
          traceFlags: Number.parseInt(outboundContext!.traceFlags ?? "00", 16),
          isRemote: true,
        }),
      );
      peerCallback.end();

      emit({ type: "run.completed", ...run, ...completed });
      if (outcome === "completed") {
        emit({ type: "harness.run.completed", ...harness, ...completed });
      } else {
        emit({
          type: "harness.run.error",
          ...harness,
          phase: "send",
          errorCategory: "aborted",
          durationMs: 80,
        });
      }
      const tool = {
        runId: runBase.runId,
        toolName: "http",
        trace: createChildDiagnosticTraceContext(
          outcome === "completed" ? run.trace : harness.trace,
        ),
      };
      if (outcome === "completed") {
        emit({ type: "tool.execution.started", ...tool });
      }
      emit({ type: "tool.execution.completed", ...tool, durationMs: 10 });
      emit({
        type: "context.assembled",
        ...runBase,
        trace: createChildDiagnosticTraceContext(harness.trace),
        messageCount: 3,
        historyTextChars: 100,
        historyImageBlocks: 0,
        maxMessageTextChars: 100,
        systemPromptChars: 50,
        promptChars: 150,
        promptImages: 0,
      });
      emit({ type: "message.processed", ...message, ...completed });
      emit({
        type: "model.usage",
        ...runBase,
        usage: { input: 10, output: 5, total: 15 },
        durationMs: 30,
        trace: createChildDiagnosticTraceContext(message.trace),
      });
      await waitForDiagnosticEventsDrained();
      peerRoot.end();
      await service.stop?.(ctx);
      await peerProvider.shutdown();

      const spans = receiver.capturedSpans;
      const spanIds = new Set(spans.map((span) => span.spanId));
      const roots = spans.filter((span) => !span.parentSpanId);
      const modelSpan = spans.find((span) => span.name === "openclaw.model.call");

      expect(spans).toHaveLength(9);
      expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
      expect(roots.map((span) => span.name)).toEqual(["peer.request"]);
      expect(spans.every((span) => !span.parentSpanId || spanIds.has(span.parentSpanId))).toBe(
        true,
      );
      const { traceId, spanId } = modelSpan ?? {};
      expect(outboundContext).toMatchObject({ traceId, spanId });
      expect(spans.find((span) => span.name === "peer.callback")?.parentSpanId).toBe(spanId);
      const id = (name: string) => spans.find((span) => span.name === `openclaw.${name}`)?.spanId;
      expect(Object.fromEntries(spans.map((span) => [span.name, span.parentSpanId]))).toMatchObject(
        {
          "openclaw.harness.run": id("message.processed"),
          "openclaw.run": id("harness.run"),
          "openclaw.tool.execution": id(outcome === "completed" ? "run" : "harness.run"),
          "openclaw.context.assembled": id("harness.run"),
          "openclaw.model.usage": id("message.processed"),
        },
      );
    } finally {
      peerRoot.end();
      await service.stop?.(ctx);
      await peerProvider.shutdown();
      await receiver.close();
    }
  },
  30_000,
);

test.each([0, 1])("keeps caller IDs on warnings at sampleRate %s", async (sampleRate) => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
    logs: true,
    configure(fixture) {
      fixture.config.diagnostics!.otel!.sampleRate = sampleRate;
    },
  });
  const request = createDiagnosticTraceContext();
  const warn = async () => {
    emit({ type: "log.record", level: "WARN", message: "Synthetic completion failed" });
  };
  await runWithDiagnosticTraceContext(request, async () => {
    await runOtelBackgroundCompletion("conversation-label", warn);
    await runWithWorkshopTrace({}, "skill-diet", warn);
    await runWithWorkshopTrace({}, "skill-workshop-review", warn);
  });
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);
  expect(receiver.capturedLogRecords).toHaveLength(3);
  for (const record of receiver.capturedLogRecords) {
    expect(record).toMatchObject({ traceId: request.traceId, spanId: request.spanId });
  }
  expect(
    receiver.capturedSpans
      .filter((span) => !span.parentSpanId)
      .map((span) => span.name)
      .toSorted(),
  ).toEqual(
    sampleRate === 0
      ? []
      : [
          "openclaw.conversation_label.run",
          "openclaw.skill_diet.run",
          "openclaw.skill_workshop_review.run",
        ],
  );
});

test("does not resample attempts after a fractional sampler drops their operation", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
    configure(fixture) {
      fixture.config.diagnostics!.otel!.sampleRate = 0.25;
    },
  });
  const roots = vi
    .spyOn(TraceIdRatioBasedSampler.prototype, "shouldSample")
    .mockReturnValue({ decision: SamplingDecision.RECORD_AND_SAMPLED });
  onTestFinished(() => roots.mockRestore());
  for (const purpose of [
    "session-observer",
    "session-activity-summary",
    "conversation-label",
    "skill-diet",
  ] as const) {
    roots.mockReturnValueOnce({ decision: SamplingDecision.NOT_RECORD });
    await runOtelBackgroundCompletion(purpose, undefined, true);
    await waitForDiagnosticEventsDrained();
  }
  const caller = createDiagnosticTraceContext();
  emit({ type: "run.started", ...runBase, trace: caller });
  await waitForDiagnosticEventsDrained();
  roots.mockReturnValueOnce({ decision: SamplingDecision.NOT_RECORD });
  await runWithDiagnosticTraceContext(caller, () =>
    runOtelBackgroundCompletion("skill-diet", undefined, true),
  );
  emit({ type: "run.completed", ...runBase, ...completed, trace: caller });
  await waitForDiagnosticEventsDrained();
  const attemptFlags: Array<string | undefined> = [];
  const stop = ctx.internalDiagnostics!.onEvent((event) => {
    if (
      (event.type === "model.call.started" || event.type === "model.usage") &&
      event.purpose === "conversation-label"
    ) {
      attemptFlags.push(event.trace?.traceFlags);
    }
  });
  onTestFinished(stop);
  for (const kind of ["run", "harness.run", "message"] as const) {
    attemptFlags.length = 0;
    const owner = createDiagnosticTraceContext();
    const event = { ...runBase, trace: owner, harnessId: "openclaw", channel: "web" };
    roots.mockReturnValueOnce({ decision: SamplingDecision.NOT_RECORD });
    if (kind === "message") {
      emit({ type: "message.processed", ...event, ...completed });
    } else {
      emit({ type: kind === "run" ? "run.started" : "harness.run.started", ...event });
    }
    await waitForDiagnosticEventsDrained();
    const label = () =>
      runWithDiagnosticTraceContext(owner, () =>
        runOtelBackgroundCompletion("conversation-label", undefined, true),
      );
    await label();
    if (kind !== "message") {
      emit({
        type: kind === "run" ? "run.completed" : "harness.run.completed",
        ...event,
        ...completed,
      });
      await waitForDiagnosticEventsDrained();
      await label();
    }
    await waitForDiagnosticEventsDrained();
    expect.soft(attemptFlags).toEqual(Array<string>(kind === "message" ? 4 : 8).fill("00"));
  }
  roots.mockReturnValueOnce({ decision: SamplingDecision.NOT_RECORD });
  await runWithWorkshopTrace({}, "skill-workshop-review", async () => {
    const harness = {
      ...runBase,
      harnessId: "openclaw",
      trace: createDiagnosticTraceContextFromActiveScope(),
    };
    emit({ type: "harness.run.started", ...harness });
    emit({ type: "harness.run.completed", ...harness, ...completed });
  });
  await waitForDiagnosticEventsDrained();
  await runOtelBackgroundCompletion("skill-diet", undefined, true);
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);
  expect.soft(roots).toHaveBeenCalledTimes(11);
  const spans = receiver.capturedSpans;
  expect(spans.map((span) => span.name).toSorted()).toEqual([
    "openclaw.model.call",
    "openclaw.model.call",
    "openclaw.model.usage",
    "openclaw.model.usage",
    "openclaw.run",
    "openclaw.skill_diet.run",
  ]);
  const diet = spans.find((span) => span.name === "openclaw.skill_diet.run");
  expect(spans.filter((span) => span.parentSpanId === diet?.spanId)).toHaveLength(4);
});

test.each([
  "root",
  "sequential",
  "remote",
  "run",
  "operation",
  "deferred",
  "rounds",
  "external",
  "nested",
  "nested-operation",
  "twice",
] as const)(
  "keeps group replies in one trace under their queued participant: %s",
  async (origin) => {
    await startOtelService({ traces: true });
    const remote =
      origin === "remote" ? parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`) : undefined;
    const run = { ...runBase, trace: createDiagnosticTraceContext() };
    const operation = origin === "operation" || origin === "nested-operation";
    const hasRun = origin === "run" || operation;
    if (hasRun) {
      emit({ type: "run.started", ...run });
      await waitForDiagnosticEventsDrained();
    }
    const delivered = await runWithDiagnosticTraceContext(
      origin === "run" ? run.trace : remote,
      () =>
        sendGroupOtelReplies(
          origin === "root" || origin === "remote" || origin === "run" || origin === "operation"
            ? "parallel"
            : origin === "nested-operation"
              ? "nested"
              : origin,
          operation ? run.trace : undefined,
        ),
    );
    const order =
      origin === "rounds" || origin === "twice"
        ? ["alice", "alice"]
        : origin === "sequential"
          ? ["alice", "bob"]
          : ["bob", "alice"];
    expect(delivered).toEqual(order.map((agent) => expect.stringContaining(agent)));
    if (hasRun) {
      emit({ type: "run.completed", ...run, ...completed });
      await waitForDiagnosticEventsDrained();
    }
    const spans = sdk.exporter.getFinishedSpans();
    const parent =
      remote ??
      spans
        .find((s) => s.name === (hasRun ? "openclaw.run" : "openclaw.message.group"))
        ?.spanContext();
    const turns = spans.filter((s) => s.name === "openclaw.message.processed");
    const replies = spans.filter((s) => s.name === "openclaw.message.delivery");
    expect(turns).toHaveLength(2);
    expect(replies).toHaveLength(2);
    expect(new Set(turns.map((s) => s.spanContext().traceId)).size).toBe(1);
    expect(parent).toBeDefined();
    for (const [i, agent] of order.entries()) {
      const turn = turns[i];
      expect(turn?.attributes["openclaw.agent"]).toBe(agent);
      expect(replies[i]?.parentSpanContext?.spanId, agent).toBe(turn?.spanContext().spanId);
      expect(replies[i]?.spanContext().traceId, agent).toBe(turn?.spanContext().traceId);
      expect(turn?.parentSpanContext?.spanId, agent).toBe(parent?.spanId);
      if (parent) {
        expect(turn?.spanContext().traceId, agent).toBe(parent.traceId);
      }
    }
  },
);

test.each(["reject-prepared", "return-prepared"] as const)(
  "closes an unreported queued prepared callback: %s",
  async (phase) => {
    await startOtelService({ traces: true });
    const result = sendOtelChannelReply("discord", phase);
    if (phase === "reject-prepared") {
      await expect(result).rejects.toThrow("prepared dispatch rejected");
    } else {
      await result;
    }
    const turns = sdk.exporter
      .getFinishedSpans()
      .filter((s) => s.name === "openclaw.message.processed");
    expect(turns.map((s) => s.status.code)).toEqual([
      phase === "reject-prepared" ? SpanStatusCode.ERROR : SpanStatusCode.UNSET,
    ]);
  },
);

test("skips a queued nested prepared reply cancelled by the enclosing group with a custom reason", async () => {
  await startOtelService({ traces: true });
  const group = new AbortController();
  await sendGroupOtelReplies(
    "nested",
    undefined,
    async () => {
      group.abort(new Error("group cancelled"));
      group.signal.throwIfAborted();
    },
    group.signal,
  );
  const turns = sdk.exporter
    .getFinishedSpans()
    .filter((s) => s.name === "openclaw.message.processed");
  expect(turns.map((s) => [s.attributes["openclaw.outcome"], s.status.code])).toEqual([
    ["skipped", SpanStatusCode.UNSET],
    ["completed", SpanStatusCode.UNSET],
  ]);
});

test.each(["throw", "stop"] as const)(
  "closes queued group spans when dispatch exits via %s",
  async (exit) => {
    const { service, ctx } = await startOtelService({ traces: true });
    const spans = () => sdk.exporter.getFinishedSpans();
    const groups = () => spans().filter((s) => s.name === "openclaw.message.group");
    const turns = () => spans().filter((s) => s.name === "openclaw.message.processed");
    let atStop: number | undefined;
    const delivered = await sendGroupOtelReplies("parallel", undefined, async () => {
      if (exit === "throw") {
        throw new Error("synthetic dispatch rejection");
      }
      await service.stop?.(ctx);
      atStop = groups().length;
    });
    if (exit === "stop") {
      expect(atStop).toBe(1);
    } else {
      expect(delivered).toEqual([expect.stringContaining("alice")]);
      expect(
        turns()
          .map((s) => s.status.code)
          .toSorted((a, b) => a - b),
      ).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
    }
    expect(groups()).toHaveLength(1);
    expect(turns()).toHaveLength(2);
    expect(turns().map((s) => s.parentSpanContext?.spanId)).toEqual([
      groups()[0]?.spanContext().spanId,
      groups()[0]?.spanContext().spanId,
    ]);
  },
);

test.each([
  "cancel-after-refresh",
  "exhausted",
  "cancel-preparation",
  "failed-preparation",
  "return-preparation",
  "failed-activity",
] as const)("settles the queued binding refresh before exporter shutdown: %s", async (mode) => {
  const dir = mkdtempSync(path.join(tmpdir(), "otel-binding-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await startOtelService({ traces: true });
  const turns = () =>
    sdk.exporter.getFinishedSpans().filter((s) => s.name === "openclaw.message.processed");
  const finishedAtTouch: number[] = [];
  const dispatch = dispatchWithBindingRefresh(path.join(dir, "sessions.json"), mode, () =>
    finishedAtTouch.push(turns().length),
  );
  if (mode === "cancel-preparation" || mode === "failed-preparation") {
    await expect(dispatch).rejects.toThrow(
      mode === "cancel-preparation" ? "preparation cancelled" : "preparation failed",
    );
  } else if (mode === "exhausted") {
    await expect(dispatch).rejects.toThrow("conversation binding changed while recording activity");
  } else if (mode === "failed-activity") {
    await expect(dispatch).rejects.toThrow("activity failed");
  } else {
    await expect(dispatch).resolves.toMatchObject({ queuedFinal: false });
  }
  expect(finishedAtTouch).toEqual(
    mode === "cancel-after-refresh" || mode === "exhausted" ? [0, 0] : [0],
  );
  expect(turns()).toHaveLength(1);
  const failed = mode === "exhausted" || mode.startsWith("failed-");
  expect(turns()[0]?.attributes["openclaw.outcome"]).toBe(failed ? "error" : "skipped");
  expect(turns()[0]?.status.code).toBe(failed ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
});

test("keeps harness, usage and delivery under the turn or caller after tool churn", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
  });
  const local = createDiagnosticTraceContext();
  emit({ type: "message.processed", channel: "webchat", trace: local, ...completed });
  const ancestor = { runId: "live", trace: createDiagnosticTraceContext() };
  emit({ type: "run.started", ...ancestor });
  const tracked = createChildDiagnosticTraceContext(ancestor.trace);
  emit({ type: "message.dispatch.started", channel: "web", source: "web", trace: tracked });
  emit({ type: "message.processed", channel: "web", trace: tracked, ...completed });
  await waitForDiagnosticEventsDrained();
  for (let i = 0; i < MAX_RETAINED_TRUSTED_SPAN_CONTEXTS; i++) {
    const tool = {
      runId: "other",
      toolName: "exec",
      toolSource: "core" as const,
      trace: createDiagnosticTraceContext(),
    };
    emit({ type: "tool.execution.started", ...tool });
    emit({ type: "tool.execution.completed", ...tool, durationMs: 1 });
  }
  await waitForDiagnosticEventsDrained();
  emit({
    type: "message.processed",
    channel: "hook",
    trace: createChildDiagnosticTraceContext(tracked),
    ...completed,
  });
  for (const scope of [tracked, createChildDiagnosticTraceContext(tracked)]) {
    emit({
      type: "exec.process.completed",
      target: "host",
      mode: "child",
      commandLength: 12,
      trace: scope,
      ...completed,
    });
  }
  const caller = parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)!;
  const usage = {
    type: "model.usage",
    ...runBase,
    usage: { input: 10, output: 5, total: 15 },
  } as const;
  emit({ ...usage, trace: createChildDiagnosticTraceContext(caller, { traceFlags: "00" }) });
  for (const parent of [local, tracked, caller]) {
    const harness = {
      ...runBase,
      harnessId: "claude-cli",
      trigger: "user" as const,
      trace: createChildDiagnosticTraceContext(parent),
    };
    emit({ type: "harness.run.started", ...harness });
    emit({ type: "harness.run.completed", ...harness, ...completed });
    emit({ ...usage, trace: createChildDiagnosticTraceContext(parent) });
    emit({
      type: "message.delivery.completed",
      channel: "telegram",
      deliveryKind: "text",
      durationMs: 5,
      resultCount: 1,
      trace: parent === local ? createChildDiagnosticTraceContext(parent) : parent,
    });
  }
  await waitForDiagnosticEventsDrained();
  emit({ type: "run.completed", ...ancestor, ...completed });
  await service.stop?.(ctx);
  const spans = receiver.capturedSpans;
  const turns = spans.filter(
    (span) =>
      span.name === "openclaw.message.processed" && span.attributes["openclaw.channel"] !== "hook",
  );
  expect(turns).toHaveLength(2);
  const dispatch = turns.find((span) => span.attributes["openclaw.channel"] === "web")!;
  expect(dispatch.spanId).not.toBe(tracked.spanId);
  const execs = spans.filter((span) => span.name === "openclaw.exec");
  expect(execs).toHaveLength(2);
  for (const child of [
    spans.find((span) => span.attributes["openclaw.channel"] === "hook"),
    ...execs,
  ]) {
    expect.soft(child).toMatchObject({ traceId: dispatch.traceId, parentSpanId: dispatch.spanId });
  }
  expect(spans.filter((s) => s.name === "openclaw.tool.execution")).toHaveLength(
    MAX_RETAINED_TRUSTED_SPAN_CONTEXTS,
  );
  for (const name of [
    "openclaw.harness.run",
    "openclaw.model.usage",
    "openclaw.message.delivery",
  ]) {
    const children = spans.filter((span) => span.name === name);
    expect(children, name).toHaveLength(3);
    for (const { traceId, spanId } of [...turns, caller]) {
      expect
        .soft(children, name)
        .toContainEqual(expect.objectContaining({ traceId, parentSpanId: spanId }));
    }
    expect(children.every((span) => span.attributes["openclaw.parent_missing"] === undefined)).toBe(
      true,
    );
  }
});

test("keeps a queued Claude CLI user run under chat.send after RPC dispatch eviction", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
  });
  const dispatch = (method: string) => {
    const request = createDiagnosticTraceContext();
    const rpc = {
      type: "gateway.rpc",
      method,
      trace: freezeDiagnosticTraceContext(request),
    } as const;
    emit({ ...rpc, phase: "received" });
    const saved = freezeDiagnosticTraceContext(request);
    emit({ ...rpc, phase: "dispatch", outcome: "returned", response: "sent", durationMs: 1 });
    return saved;
  };
  const input = dispatch("chat.send");
  await waitForDiagnosticEventsDrained();
  for (let i = 0; i < 1025; i++) {
    dispatch("agent");
  }
  await waitForDiagnosticEventsDrained();
  const harness = {
    runId: "queued-dashboard",
    harnessId: "claude-cli",
    provider: "claude-cli",
    trigger: "user" as const,
    channel: "webchat",
    trace: createChildDiagnosticTraceContext(input),
  };
  emit({ type: "harness.run.started", ...harness });
  emit({ type: "harness.run.completed", ...harness, ...completed });
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);
  const dispatches = receiver.capturedSpans.filter(
    (span) => span.name === "openclaw.gateway.rpc.dispatch",
  );
  expect(dispatches).toHaveLength(1026);
  const original = dispatches.find(
    (span) => span.attributes["openclaw.gateway.rpc.method"] === "chat.send",
  )!;
  expect(original.spanId).not.toBe(input.spanId);
  const child = receiver.capturedSpans.find((span) => span.name === "openclaw.harness.run");
  expect.soft(child).toMatchObject({ traceId: original.traceId, parentSpanId: original.spanId });
  expect(child?.attributes["openclaw.parent_missing"]).toBeUndefined();
});

test("keeps the exported turn after eviction without accepting changed copies", async () => {
  await startOtelService({ traces: true });
  const dispatch = (scope: ReturnType<typeof createDiagnosticTraceContext>) => {
    emit({ type: "message.dispatch.started", channel: "webchat", source: "web", trace: scope });
    emit({ type: "message.processed", channel: "webchat", trace: scope, ...completed });
  };
  const local = createDiagnosticTraceContext();
  const early = freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(local));
  let publicCopy: typeof local | undefined;
  const stop = onInternalDiagnosticEvent((event) => {
    if (event.type === "message.processed") {
      publicCopy = event.trace;
    }
  });
  dispatch(freezeDiagnosticTraceContext(local));
  stop();
  await waitForDiagnosticEventsDrained();
  const original = sdk.exporter.getFinishedSpans()[0]!.spanContext();
  const wire = createDiagnosticTraceContext({
    traceparent: `00-${original.traceId}-${original.spanId}-01`,
  });
  expect(local.traceId).not.toBe(original.traceId);
  expect(local.spanId).not.toBe(original.spanId);
  expect(publicCopy?.spanId).toBe(local.spanId);
  expect
    .soft(JSON.stringify(createChildDiagnosticTraceContext(publicCopy!)))
    .not.toContain(original.traceId);
  const direct = createChildDiagnosticTraceContext(local);
  expect
    .soft(Object.keys(direct).toSorted())
    .toEqual(["parentKind", "parentSpanId", "spanId", "traceFlags", "traceId"]);
  expect.soft(JSON.stringify(direct).includes(original.traceId)).toBe(false);
  expect
    .soft(JSON.stringify(freezeDiagnosticTraceContext(direct)).includes(original.spanId))
    .toBe(false);
  const queued = freezeDiagnosticTraceContext(direct);
  const publicClone = structuredClone(queued);
  expect(queued).toMatchObject({
    traceId: local.traceId,
    parentSpanId: local.spanId,
    parentKind: "local",
  });
  for (let i = 0; i <= MAX_RETAINED_TRUSTED_SPAN_CONTEXTS; i++) {
    dispatch(createDiagnosticTraceContext());
  }
  await waitForDiagnosticEventsDrained();
  expect(sdk.exporter.getFinishedSpans()).toHaveLength(MAX_RETAINED_TRUSTED_SPAN_CONTEXTS + 2);
  const observed: unknown[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event, metadata) => {
      if (event.type === "model.usage") {
        observed.push({ trace: event.trace, metadata });
      }
    }),
  );
  const call = { ...runBase, callId: "late", trace: createChildDiagnosticTraceContext(local) };
  emit({ type: "model.call.started", ...call });
  emit({ type: "model.call.completed", ...call, durationMs: 1 });
  emit({
    type: "message.delivery.completed",
    channel: "telegram",
    deliveryKind: "text",
    resultCount: 1,
    durationMs: 1,
    trace: queued,
  });
  const changed = { ...queued, parentSpanId: "aabbccddeeff0011" };
  const reconstructed = createDiagnosticTraceContext(structuredClone(local));
  for (const scope of [
    queued,
    createChildDiagnosticTraceContext(wire),
    early,
    changed,
    publicClone,
    createChildDiagnosticTraceContext(publicCopy!),
    createChildDiagnosticTraceContext(reconstructed),
  ]) {
    emit({ type: "model.usage", usage: { input: 1 }, trace: scope });
  }
  await waitForDiagnosticEventsDrained();
  const children = sdk.exporter
    .getFinishedSpans()
    .filter((span) => span.name === "openclaw.model.usage");
  for (const name of ["openclaw.model.call", "openclaw.message.delivery"]) {
    const span = sdk.exporter.getFinishedSpans().find((item) => item.name === name);
    expect
      .soft(span?.parentSpanContext, name)
      .toMatchObject({ traceId: original.traceId, spanId: original.spanId });
  }
  expect(children).toHaveLength(7);
  expect(observed).toHaveLength(7);
  expect(JSON.stringify(observed[0])).not.toContain(original.traceId);
  expect(JSON.stringify(observed[0])).not.toContain("traceHandoff");
  for (const child of children.slice(0, 3)) {
    expect(child.parentSpanContext).toMatchObject({
      traceId: original.traceId,
      spanId: original.spanId,
    });
    expect(child.spanContext().traceId).toBe(original.traceId);
    expect(child.attributes["openclaw.parent_missing"]).toBeUndefined();
  }
  for (const child of children.slice(3)) {
    expect(child.parentSpanContext).toBeUndefined();
    expect(child.attributes["openclaw.parent_missing"]).toBe(true);
  }
});

test("drops the private parent of a frozen explicit-ID trace delivered to an SDK listener", async () => {
  await startOtelService({ traces: true });
  const parent = createDiagnosticTraceContext();
  emit({ type: "message.dispatch.started", channel: "webchat", source: "web", trace: parent });
  emit({ type: "message.processed", channel: "webchat", trace: parent, ...completed });
  const exported = sdk.exporter.getFinishedSpans()[0]!.spanContext();
  const original = freezeDiagnosticTraceContext(
    createChildDiagnosticTraceContext(parent, { spanId: SPAN_ID }),
  );
  let received: typeof parent | undefined;
  const stop = onDiagnosticEvent((event) => {
    if (event.type === "message.received") {
      received = event.trace;
    }
  });
  emitDiagnosticEvent({ type: "message.received", source: "web", trace: original });
  stop();
  expect(received).toMatchObject({
    traceId: parent.traceId,
    spanId: SPAN_ID,
    parentSpanId: parent.spanId,
    traceFlags: "01",
  });
  expect.soft(received).not.toBe(original);
  for (let i = 0; i < MAX_RETAINED_TRUSTED_SPAN_CONTEXTS; i++) {
    emit({
      type: "message.processed",
      channel: "web",
      trace: createDiagnosticTraceContext(),
      ...completed,
    });
  }
  await waitForDiagnosticEventsDrained();
  for (const scope of [original, received]) {
    emit({ type: "model.usage", usage: { input: 1 }, trace: scope });
  }
  await waitForDiagnosticEventsDrained();
  const usage = sdk.exporter
    .getFinishedSpans()
    .filter((span) => span.name === "openclaw.model.usage");
  expect(usage).toHaveLength(2);
  expect(usage[0]?.parentSpanContext).toMatchObject({
    traceId: exported.traceId,
    spanId: exported.spanId,
  });
  expect.soft(usage[1]?.parentSpanContext).toBeUndefined();
  expect(usage[1]?.attributes["openclaw.parent_missing"]).toBe(true);
});

test("does not use public, malformed or unresolved local IDs as remote parents", async () => {
  await startOtelService({ traces: true });
  const usage = { type: "model.usage", ...runBase, usage: { input: 1 } } as const;
  const caller = createChildDiagnosticTraceContext(
    parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)!,
  );
  emitDiagnosticEvent({ ...usage, trace: caller });
  emit({ ...usage, trace: { ...caller, parentSpanId: "0000000000000000" } });
  emit({ ...usage, trace: { ...caller, parentKind: "local" } });
  emit({ ...usage, trace: { ...caller, parentKind: "http" } });
  const supplied = {
    ...caller,
    parentKind: "local" as const,
    exportedParent: {
      traceId: caller.traceId,
      spanId: caller.parentSpanId,
      traceparent: `00-${TRACE_ID}-${SPAN_ID}-01`,
    },
  };
  emit({ ...usage, trace: supplied });
  await waitForDiagnosticEventsDrained();
  const spans = sdk.exporter.getFinishedSpans();
  expect(spans).toHaveLength(5);
  expect(spans.map((span) => span.attributes["openclaw.parent_missing"])).toEqual([
    undefined,
    true,
    true,
    true,
    true,
  ]);
  for (const span of spans) {
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.spanContext().traceId).not.toBe(TRACE_ID);
  }
});

test("links early, late and deferred channel deliveries to the exported turn", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
  });
  const cases = [
    ["telegram", "early"],
    ["discord", "late"],
    ["slack", "resolver"],
    ["imessage", "deferred"],
    ["signal", "unqueued"],
    ["matrix", "untracked"],
  ] as const;
  const startedAtMs = Date.now() - 5_000;
  for (const [channel, phase] of cases) {
    await sendOtelChannelReply(channel, phase, startedAtMs);
  }
  await service.stop?.(ctx);
  for (const [channel, phase] of cases) {
    const spans = receiver.capturedSpans.filter(
      (s) => s.attributes["openclaw.channel"] === channel,
    );
    const turns = spans.filter((s) => s.name === "openclaw.message.processed");
    const deliveries = spans.filter((s) => s.name === "openclaw.message.delivery");
    expect(turns, channel).toHaveLength(phase === "untracked" ? 0 : 1);
    expect(deliveries, channel).toHaveLength(1);
    if (phase === "untracked") {
      expect
        .soft(deliveries[0], channel)
        .toMatchObject({ parent: false, attributes: { "openclaw.parent_missing": true } });
    } else {
      expect.soft(turns[0]?.startTimeMs, channel).toBe(startedAtMs);
      expect
        .soft(deliveries[0], channel)
        .toMatchObject({ traceId: turns[0]?.traceId, parentSpanId: turns[0]?.spanId });
    }
  }
});

test("sets delivery status from the generic send result", async () => {
  await startOtelService({ traces: true });
  await sendOtelChannelReply("telegram", "early");
  await expect(sendOtelChannelReply("discord", "failed")).rejects.toThrow("send failed");
  await sendOtelChannelReply("slack", "unknown");
  const deliveries = sdk.exporter
    .getFinishedSpans()
    .filter((s) => s.name === "openclaw.message.delivery");
  expect(deliveries.map((s) => s.status.code)).toEqual([
    SpanStatusCode.OK,
    SpanStatusCode.ERROR,
    SpanStatusCode.UNSET,
  ]);
});

test.each(["gateway-first", "exporter-first"] as const)(
  "preserves observer and recap parents across a %s upgrade",
  async (order) => {
    const receiver = startLocalOtlpReceiver();
    const port = await receiver.listen();
    onTestFinished(() => receiver.close());
    releasePreloadedOtelGlobals();
    let bridge: Parameters<typeof registerDiagnosticTracePropagationBridge>[0] | undefined;
    const { service, ctx } = await startOtelService({
      endpoint: "http://127.0.0.1:" + port,
      traces: true,
      configure(fixture) {
        fixture.internalDiagnostics!.registerTracePropagationBridge = (registered) => {
          bridge = registered;
          return registerDiagnosticTracePropagationBridge({
            ...registered,
            ...(order === "gateway-first" ? { startBackgroundCompletion: undefined } : {}),
          });
        };
      },
    });
    for (const purpose of ["session-observer", "session-activity-summary"] as const) {
      if (order === "gateway-first") {
        await runOtelBackgroundCompletion(purpose);
      } else {
        const operation = createDiagnosticTraceContext();
        await runWithDiagnosticTraceContext(operation, async () => {
          const finish = bridge?.startSessionObserver?.(operation, purpose);
          for (const model of ["primary", "backup"]) {
            emit({
              type: "model.usage",
              ...runBase,
              purpose,
              model,
              usage: { input: 1, output: 1, total: 2 },
              trace: createDiagnosticTraceContextFromActiveScope(),
            });
          }
          finish?.(false);
          await waitForDiagnosticEventsDrained();
        });
      }
    }
    await service.stop?.(ctx);
    const spans = receiver.capturedSpans;
    const parents = spans.filter((span) => !span.parentSpanId);
    expect(parents.map((span) => span.name)).toEqual([
      "openclaw.session_observer.run",
      "openclaw.session_observer.run",
    ]);
    expect(spans).toHaveLength(6);
    expect(new Set(parents.map((span) => span.traceId)).size).toBe(2);
    for (const parent of parents) {
      expect(spans.filter((span) => span.parentSpanId === parent.spanId)).toEqual([
        expect.objectContaining({
          name: "openclaw.model.usage",
          traceId: parent.traceId,
          attributes: expect.objectContaining({
            "openclaw.purpose": parent.attributes["openclaw.purpose"],
            "openclaw.model": "primary",
          }),
        }),
        expect.objectContaining({
          name: "openclaw.model.usage",
          traceId: parent.traceId,
          attributes: expect.objectContaining({
            "openclaw.purpose": parent.attributes["openclaw.purpose"],
            "openclaw.model": "backup",
          }),
        }),
      ]);
    }
  },
);

test("distinguishes same-tick cron failures and parents each notice to its job", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: `http://127.0.0.1:${port}`,
    traces: true,
  });
  const startedAt = Date.now();
  const jobs = ["first", "second"];
  for (const id of jobs) {
    captureCronNoticeTrace(id, { startedAt, endedAt: startedAt, kind: "run" })(() => {
      logMessageDispatchStarted({ channel: "webchat", source: "replyResolver" });
      logMessageProcessed({ channel: "webchat", outcome: "completed", durationMs: 1 });
    });
  }
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);
  const failures = receiver.capturedSpans.filter((s) => s.name === "openclaw.cron.run");
  const messages = receiver.capturedSpans.filter((s) => s.name === "openclaw.message.processed");
  expect(failures).toHaveLength(2);
  expect(messages).toHaveLength(2);
  expect(new Set(failures.map((span) => span.traceId)).size).toBe(2);
  for (const id of jobs) {
    const parent = failures.find((span) => span.attributes["openclaw.cron.job_id"] === id);
    expect(parent?.spanId).toBeTruthy();
    expect(messages).toContainEqual(
      expect.objectContaining({ traceId: parent?.traceId, parentSpanId: parent?.spanId }),
    );
  }
});

test("exports background attempts under their run and cron delivery under its ended harness", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: `http://127.0.0.1:${port}`,
    traces: true,
  });
  for (const purpose of ["session-observer", "session-activity-summary", "skill-diet"] as const) {
    await runOtelBackgroundCompletion(purpose);
  }
  const http = createDiagnosticTraceContext({ httpRequest: true });
  const end = startDiagnosticGatewayHttpSpan(http, "POST", "https");
  await runWithDiagnosticTraceContext(http, () =>
    runOtelBackgroundCompletion("conversation-label"),
  );
  end?.(200, false);
  await runWithDiagnosticTraceContext(createChildDiagnosticTraceContext(http), () =>
    runOtelBackgroundCompletion("conversation-label"),
  );
  const missing = createChildDiagnosticTraceContext(createDiagnosticTraceContext());
  await runWithDiagnosticTraceContext(missing, () =>
    runOtelBackgroundCompletion("conversation-label"),
  );
  expect(await sendOtelCronAnnouncement()).toMatchObject([{ messageId: "msg-test" }]);
  await service.stop?.(ctx);

  const spans = receiver.capturedSpans;
  const roots = spans.filter((span) => !span.parentSpanId);
  expect
    .soft(roots.map((span) => span.name).toSorted())
    .toEqual([
      "POST",
      "openclaw.conversation_label.run",
      "openclaw.conversation_label.run",
      "openclaw.conversation_label.run",
      "openclaw.message.processed",
      "openclaw.session_observer.run",
      "openclaw.session_observer.run",
      "openclaw.skill_diet.run",
    ]);
  expect.soft(spans.filter((span) => span.attributes["openclaw.parent_missing"])).toEqual([]);
  expect(new Set(roots.map((span) => span.traceId)).size).toBe(8);
  for (const root of roots.filter((span) => span.name.endsWith(".run"))) {
    const calls = spans.filter((span) => span.parentSpanId === root.spanId);
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((span) => span.attributes["openclaw.model"]))).toEqual(
      new Set(["primary", "backup"]),
    );
    for (const call of calls) {
      expect(call).toMatchObject({
        name: "openclaw.model.usage",
        traceId: root.traceId,
        attributes: { "openclaw.purpose": root.attributes["openclaw.purpose"] },
      });
    }
  }
  const find = (name: string) => spans.find((span) => span.name === name);
  const processed = find("openclaw.message.processed");
  const ran = find("openclaw.harness.run");
  for (const span of [processed, ran]) {
    expect.soft(span?.attributes).toMatchObject({
      "openclaw.cron.job_id": "test-job",
      "openclaw.cron.job_name": "Daily report",
    });
  }
  expect(ran).toMatchObject({ traceId: processed?.traceId, parentSpanId: processed?.spanId });
  const deliveries = spans.filter((span) => span.name === "openclaw.message.delivery");
  expect(deliveries).toHaveLength(2);
  expect(deliveries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ traceId: ran?.traceId, parentSpanId: ran?.spanId }),
      expect.objectContaining({ traceId: processed?.traceId, parentSpanId: processed?.spanId }),
    ]),
  );
});

test.each(["internal logger", "public event"] as const)(
  "groups early, live and deferred Dashboard labels under chat.send (%s)",
  async (source) => {
    const receiver = startLocalOtlpReceiver();
    const port = await receiver.listen();
    onTestFinished(() => receiver.close());
    releasePreloadedOtelGlobals();
    const { service, ctx } = await startOtelService({
      endpoint: "http://127.0.0.1:" + port,
      traces: true,
    });
    const request = createDiagnosticTraceContext();
    const rpc = { type: "gateway.rpc", method: "chat.send", trace: request } as const;
    let liveMessageId: string | undefined;
    emit({ ...rpc, phase: "received" });
    await runWithDiagnosticTraceContext(request, () =>
      runWithDashboardTurnTrace(
        (runId) => runId === runBase.runId,
        async () => {
          const first = {
            ...runBase,
            harnessId: "openclaw",
            trace: createDiagnosticTraceContextFromActiveScope(),
          };
          const sibling = {
            ...first,
            runId: "other",
            harnessId: "other",
            trace: createDiagnosticTraceContextFromActiveScope(),
          };
          const proceed = Promise.withResolvers<void>();
          const started = Promise.withResolvers<void>();
          const early = runOtelBackgroundCompletion("conversation-label", () => {
            started.resolve();
            return proceed.promise;
          });
          try {
            await started.promise;
            const messageStart = { channel: "webchat", source: "replyResolver" } as const;
            if (source === "internal logger") {
              logMessageDispatchStarted(messageStart);
            } else {
              emitDiagnosticEvent({ type: "message.dispatch.started", ...messageStart });
            }
            await waitForDiagnosticEventsDrained();
            liveMessageId = getExportedTrace()?.spanId;
            emit({ type: "harness.run.started", ...first });
            emit({ type: "harness.run.started", ...sibling });
            await waitForDiagnosticEventsDrained();
            await runOtelBackgroundCompletion("conversation-label");
            await runWithDiagnosticTraceContext(sibling.trace, () =>
              runOtelBackgroundCompletion("conversation-label"),
            );
            emit({ type: "harness.run.completed", ...sibling, ...completed });
            emit({ type: "harness.run.completed", ...first, ...completed });
            logMessageProcessed({ channel: "webchat", ...completed });
            emit({
              ...rpc,
              phase: "dispatch",
              outcome: "returned",
              response: "sent",
              durationMs: 100,
            });
            await waitForDiagnosticEventsDrained();
          } finally {
            proceed.resolve();
          }
          await early;
          await runOtelBackgroundCompletion("conversation-label");
        },
      ),
    );
    await waitForDiagnosticEventsDrained();
    await service.stop?.(ctx);
    const spans = receiver.capturedSpans;
    const dispatch = spans.find((span) => span.name === "openclaw.gateway.rpc.dispatch");
    const message = spans.find((span) => span.name === "openclaw.message.processed");
    const harness = spans.find((span) => span.attributes["openclaw.harness.id"] === "openclaw");
    const label = spans.find((span) => span.name === "openclaw.conversation_label.run");
    expect(dispatch?.spanId).toBeDefined();
    expect(message?.spanId).toBeDefined();
    expect(harness?.spanId).toBeDefined();
    expect(label?.spanId).toBeDefined();
    if (source === "internal logger") {
      expect(liveMessageId).toBe(message?.spanId);
      expect(harness?.parentSpanId).toBe(message?.spanId);
    } else {
      expect(liveMessageId).toBeUndefined();
      expect(harness?.parentSpanId).toBe(dispatch?.spanId);
    }
    expect.soft(label?.parentSpanId).toBe(dispatch?.spanId);
    expect.soft(message?.parentSpanId).toBe(dispatch?.spanId);
    const calls = spans.filter((span) => span.name === "openclaw.model.usage");
    const sibling = spans.find((span) => span.attributes["openclaw.harness.id"] === "other");
    expect(sibling?.spanId).toBeDefined();
    expect(calls).toHaveLength(8);
    expect(calls.filter((span) => span.parentSpanId === sibling?.spanId)).toHaveLength(2);
    expect(calls.filter((span) => span.parentSpanId === label?.spanId)).toHaveLength(2);
    expect(calls.filter((span) => span.parentSpanId === harness?.spanId)).toHaveLength(4);
    expect(new Set(spans.map((span) => span.traceId))).toEqual(new Set([dispatch?.traceId]));
  },
);

test("exports a Workshop review trigger on its parent and harness without using the run ID", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
  });
  await runWithWorkshopTrace({}, "skill-workshop-review", async () => {
    const harness = {
      ...runBase,
      harnessId: "openclaw",
      trace: createDiagnosticTraceContextFromActiveScope(),
    };
    emit({ type: "harness.run.started", ...harness });
    emit({ type: "harness.run.completed", ...harness, ...completed });
    const fork = {
      ...harness,
      trigger: "subagent",
      trace: createDiagnosticTraceContextFromActiveScope(),
    };
    emit({ type: "harness.run.started", ...fork });
    emit({ type: "harness.run.completed", ...fork, ...completed });
    emit({
      type: "harness.run.completed",
      ...harness,
      trace: createDiagnosticTraceContextFromActiveScope(),
      ...completed,
    });
  });
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);
  const spans = receiver.capturedSpans;
  expect(spans).toHaveLength(4);
  const root = spans.find((span) => !span.parentSpanId);
  const attributes = { "openclaw.trigger": "skill-workshop-review" };
  expect(root).toMatchObject({ name: "openclaw.skill_workshop_review.run", attributes });
  const harnesses = spans.filter((span) => span.name === "openclaw.harness.run");
  expect(harnesses).toHaveLength(3);
  for (const harness of harnesses) {
    expect
      .soft(harness)
      .toMatchObject({ parentSpanId: root?.spanId, traceId: root?.traceId, attributes });
  }
});

test("keeps label attempts on the requesting turn even after it ends", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: `http://127.0.0.1:${port}`,
    traces: true,
    logs: true,
  });
  const turn = { ...runBase, trace: createDiagnosticTraceContext() };
  emit({ type: "run.started", ...turn });
  const expectedWarnings: Array<{ traceId: string; spanId?: string }> = [];
  const label = (owner = turn.trace) => {
    expectedWarnings.push({ traceId: owner.traceId, spanId: owner.spanId });
    return runWithDiagnosticTraceContext(owner, () =>
      runOtelBackgroundCompletion(
        "conversation-label",
        async () => {
          emit({ type: "log.record", level: "WARN", message: "Synthetic label warning" });
        },
        true,
      ),
    );
  };
  await waitForDiagnosticEventsDrained();
  await label();
  await label(createChildDiagnosticTraceContext(turn.trace));
  emit({ type: "run.completed", ...turn, ...completed });
  await waitForDiagnosticEventsDrained();
  await label();
  const processed = createDiagnosticTraceContext();
  emit({ type: "message.processed", channel: "web", trace: processed, ...completed });
  await waitForDiagnosticEventsDrained();
  await label(processed);
  const finishedRun = createDiagnosticTraceContext();
  const finishedHarness = createDiagnosticTraceContext();
  emit({ type: "run.completed", ...runBase, ...completed, outcome: "error", trace: finishedRun });
  emit({
    type: "harness.run.completed",
    ...runBase,
    ...completed,
    harnessId: "openclaw",
    trace: finishedHarness,
  });
  await waitForDiagnosticEventsDrained();
  await label(finishedRun);
  await label(finishedHarness);
  const http = createDiagnosticTraceContext({ httpRequest: true });
  const end = startDiagnosticGatewayHttpSpan(http, "POST", "https");
  emit({ type: "message.processed", channel: "web", trace: http, ...completed });
  await waitForDiagnosticEventsDrained();
  await label(http);
  end?.(200, false);
  await label(createChildDiagnosticTraceContext(http));
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);
  expect(receiver.capturedLogRecords).toMatchObject(expectedWarnings);
  const spans = receiver.capturedSpans;
  const roots = spans.filter((span) => !span.parentSpanId);
  expect(roots.map((span) => span.name).toSorted()).toEqual([
    "POST",
    "openclaw.harness.run",
    "openclaw.message.processed",
    "openclaw.run",
    "openclaw.run",
  ]);
  const request = roots.find((span) => span.name === "POST");
  expect(
    spans.filter((span) => span.parentSpanId === request?.spanId).map((span) => span.name),
  ).toEqual(["openclaw.message.processed"]);
  const liveRun = roots.find(
    (span) => span.name === "openclaw.run" && span.attributes["openclaw.outcome"] === "completed",
  );
  expect(liveRun).toBeDefined();
  for (const root of spans.filter(
    (span) =>
      span.name === "openclaw.run" ||
      span.name === "openclaw.message.processed" ||
      span.name === "openclaw.harness.run",
  )) {
    const calls = spans.filter((span) => span.parentSpanId === root.spanId);
    const attempts = root === liveRun ? 6 : root.parentSpanId ? 4 : 2;
    expect(calls.map((call) => call.name).toSorted()).toEqual([
      ...Array<string>(attempts).fill("openclaw.model.call"),
      ...Array<string>(attempts).fill("openclaw.model.usage"),
    ]);
    for (const call of calls) {
      expect(call.traceId).toBe(root.traceId);
      if (call.name === "openclaw.model.usage") {
        expect(call.attributes["openclaw.purpose"]).toBe("conversation-label");
      }
      expect(call.attributes["openclaw.parent_missing"]).toBeUndefined();
    }
  }
});

test("exports cache-write TTL facts without duplicate generic usage", async () => {
  await startOtelService({ traces: true });
  for (const usage of [
    { cacheWrite: 1_000_000, cacheWrite1h: 400_000, cacheWrite5m: 600_000 },
    { cacheWrite: 0, cacheWrite1h: 0, cacheWrite5m: 0 },
    { cacheWrite: 1_000_000 },
  ]) {
    emit({
      type: "model.call.completed",
      ...runBase,
      callId: "cache-write",
      durationMs: 10,
      usage,
    });
  }
  await waitForDiagnosticEventsDrained();
  const attrs = sdk.exporter.getFinishedSpans().map((span) => span.attributes);
  const generic = "gen_ai.usage.cache_creation.input_tokens";
  const local = "openclaw.model_call.usage.cache_creation_input_tokens";
  expect(attrs.map((a) => [a[generic], a[local], a[`${local}_1h`], a[`${local}_5m`]])).toEqual([
    [1_000_000, 1_000_000, 400_000, 600_000],
    [0, 0, 0, 0],
    [1_000_000, 1_000_000, undefined, undefined],
  ]);
  const ttlKeys = [generic, local, `${local}_1h`, `${local}_5m`].toSorted();
  expect(
    attrs.map((a) =>
      Object.keys(a)
        .filter((key) => key.includes("cache_creation"))
        .toSorted(),
    ),
  ).toEqual([ttlKeys, ttlKeys, [generic, local].toSorted()]);
});

test("leaves message and exec spans parentless when no ancestor was exported", async () => {
  const { service, ctx } = await startOtelService({ traces: true });

  const requestScope = createDiagnosticTraceContext();
  emit({ type: "message.processed", channel: "web", ...completed, trace: requestScope });
  const { emitDiagnosticEventWithTrustedTraceContext } =
    await import("openclaw/plugin-sdk/plugin-test-runtime");
  emitDiagnosticEventWithTrustedTraceContext({
    type: "exec.process.completed",
    target: "host",
    mode: "child",
    outcome: "completed",
    durationMs: 640,
    commandLength: 24,
    trace: createChildDiagnosticTraceContext(requestScope),
  } as Parameters<typeof emitDiagnosticEventWithTrustedTraceContext>[0]);
  await waitForDiagnosticEventsDrained();
  await service.stop?.(ctx);

  const spans = sdk.exporter.getFinishedSpans();
  expect(spans.map((span) => span.name)).toEqual(["openclaw.message.processed", "openclaw.exec"]);
  expect(spans.map((span) => span.attributes["openclaw.parent_missing"])).toEqual([
    undefined,
    true,
  ]);
  for (const span of spans) {
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.spanContext().traceId).not.toBe(requestScope.traceId);
  }
}, 30_000);

test.each(["signal", "shared"])(
  "rejects malformed collector %s before the real SDK can expose credentials",
  async (source) => {
    process.env[PRELOAD_ENV] = "0";
    const credential = "qa-otel-traces-endpoint-password-sentinel";
    const signal = source === "signal";
    const malformedEndpoint = signal
      ? `\u00a0https://operator:${credential}@collector.example.com/otlp`
      : `https://operator:${credential}@collector.example.com: `;
    process.env[`OTEL_EXPORTER_OTLP_${signal ? "TRACES_" : ""}ENDPOINT`] = malformedEndpoint;
    const ctx = createOtelContext(collector, { traces: true });
    if (signal) {
      ctx.config.diagnostics!.otel!.tracesEndpoint = "https://signal.example.com/otlp";
    }
    await expectSafeStartupFailure(
      ctx,
      credential,
      "Configured OpenTelemetry collector endpoint is invalid; check the collector URL",
    );
  },
);

test.each([
  ["METRICS", { traces: true, metrics: false, logs: false }],
  ["TRACES", { traces: false, metrics: true, logs: false }],
  ["LOGS", { traces: true, metrics: false, logs: true, logsExporter: "stdout" }],
] as const)("does not auto-create an undeclared %s OTLP exporter", async (signal, flags) => {
  process.env[PRELOAD_ENV] = "0";
  const credential = `qa-otel-${signal}-disabled-password`;
  process.env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`] = `https://operator:${credential}@[`;
  const diagnostics = captureOtelDiagnostics();
  const ctx = createOtelContext(collector, flags);
  await startupService(ctx).start(ctx);
  expect(diagnostics.join("\n")).not.toContain(credential);
});

const UNREADABLE_TLS_ERROR =
  "Configured OpenTelemetry TLS root certificate file is missing, empty, or unreadable; refusing insecure export";

function startupService(ctx: ReturnType<typeof createOtelContext>) {
  ctx.internalDiagnostics!.emit = () => {};
  const service = createDiagnosticsOtelService();
  onTestFinished(() => service.stop?.(ctx));
  return service;
}

async function expectSafeStartupFailure(
  ctx: ReturnType<typeof createOtelContext>,
  sentinel: string,
  message: string,
) {
  const diagnostics = captureOtelDiagnostics();
  const failure = await Promise.resolve()
    .then(() => startupService(ctx).start(ctx))
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  const startupError = failure as Error;
  expect(startupError.message).toBe(message);
  expect(startupError.stack).not.toContain(sentinel);
  expect(startupError).not.toHaveProperty("cause");
  expect(diagnostics.join("\n")).not.toContain(sentinel);
  for (const logger of [ctx.logger.error, ctx.logger.warn]) {
    expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain(sentinel);
  }
}

test.each(["missing", "default-endpoint", "untrimmed", "empty", "mTLS"] as const)(
  "rejects %s TLS material without exposing its path",
  async (kind) => {
    process.env[PRELOAD_ENV] = "0";
    const sentinel = "qa-otel-certificate-path";
    const certDir = mkdtempSync(path.join(tmpdir(), "openclaw-otel-tls-"));
    onTestFinished(() => rmSync(certDir, { force: true, recursive: true }));
    const certificate = {
      missing: path.join(certDir, `${sentinel}-missing.pem`),
      "default-endpoint": path.join(certDir, `${sentinel}-missing.pem`),
      untrimmed: ` ${process.execPath} `,
      empty: path.join(certDir, `${sentinel}-empty.pem`),
      mTLS: process.execPath,
    }[kind];
    if (kind === "empty") {
      writeFileSync(certificate, "");
    }
    process.env[
      `OTEL_EXPORTER_OTLP_TRACES_${kind === "mTLS" ? "CLIENT_CERTIFICATE" : "CERTIFICATE"}`
    ] = certificate;
    await expectSafeStartupFailure(
      createOtelContext(kind === "default-endpoint" ? "" : collector, { traces: true }),
      certificate,
      kind === "mTLS"
        ? "Configured OpenTelemetry mTLS requires both a client certificate and private key; refusing insecure export"
        : UNREADABLE_TLS_ERROR,
    );
  },
);

test("parents only measured startup phases when other diagnostics overlap a boot", async () => {
  await startOtelService({ traces: true });
  const startup = createGatewayStartupTrace(createSubsystemLogger("gateway-startup-test"));
  await startup.measure("sidecars.total", () => {
    emitDiagnosticEvent({
      type: "diagnostic.liveness.warning",
      reasons: ["cpu"],
      intervalMs: 30_000,
      active: 1,
      waiting: 0,
      queued: 0,
    });
    emit({
      type: "diagnostic.phase.completed",
      name: "gateway.plugin_reload",
      startedAt: Date.now(),
    });
  });
  startup.mark("sidecars.ready");
  await startup.measure("post-ready.startup-maintenance", () => {});
  await waitForDiagnosticEventsDrained();

  const spans = sdk.exporter.getFinishedSpans();
  const name = (span: (typeof spans)[number]) => {
    const phase = span.attributes["openclaw.phase"];
    return typeof phase === "string" ? phase : span.name;
  };
  const roots = spans.filter((span) => !span.parentSpanContext);
  expect(roots.map(name).toSorted()).toEqual([
    "gateway.plugin_reload",
    "gateway.startup",
    "openclaw.liveness.warning",
  ]);
  expect(new Set(roots.map((span) => span.spanContext().traceId)).size).toBe(3);
  expect(spans.some((span) => span.attributes["openclaw.parent_missing"])).toBe(false);
  const warning = roots.find((span) => span.name === "openclaw.liveness.warning");
  expect(warning?.status.code).toBe(SpanStatusCode.ERROR);
  const boot = roots.find((span) => name(span) === "gateway.startup")?.spanContext();
  expect(boot).toBeDefined();
  const children = spans.filter((span) => span.parentSpanContext);
  expect(children.map(name).toSorted()).toEqual([
    "post-ready.startup-maintenance",
    "sidecars.total",
  ]);
  for (const child of children) {
    expect(child.parentSpanContext?.spanId).toBe(boot?.spanId);
    expect(child.spanContext().traceId).toBe(boot?.traceId);
  }
});

test.each(["sampler", "client certificate"] as const)(
  "discards startup parents and pending phases on a %s reload at the same URL",
  async (change) => {
    releasePreloadedOtelGlobals();
    const exported = vi
      .spyOn(OTLPTraceExporter.prototype, "export")
      .mockImplementation((_batch, done) => done({ code: 0 }));
    onTestFinished(() => exported.mockRestore());
    const ctx = createOtelContext(collector, { traces: true });
    const service = startupService(ctx);
    const otel = ctx.config.diagnostics!.otel!;
    const log = createSubsystemLogger("gateway-startup-test");
    const ready = createGatewayStartupTrace(log);
    const pending = createGatewayStartupTrace(log);
    const changeSampler = change === "sampler";
    let rotate: () => void;
    if (changeSampler) {
      otel.sampleRate = 0;
      rotate = () => {
        delete otel.sampleRate;
        vi.stubEnv("OTEL_TRACES_SAMPLER", "always_on");
        onTestFinished(() => {
          vi.unstubAllEnvs();
        });
      };
    } else {
      const dir = mkdtempSync(path.join(tmpdir(), "openclaw-otel-client-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const cert = path.join(dir, "client.pem");
      const key = path.join(dir, "client-key.pem");
      process.env.OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE = cert;
      process.env.OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY = key;
      const replace = (label: string) => {
        writeFileSync(cert, "fixture certificate " + label);
        writeFileSync(key, "fixture key " + label);
      };
      replace("first");
      rotate = () => replace("second");
    }
    await service.start(ctx);
    ready.mark("sidecars.ready");
    await pending.measure("sidecars.total", () => {});
    await service.stop?.(ctx);
    const spans = () =>
      exported.mock.calls
        .flatMap(([batch]) => batch)
        .filter((span) => span.name === "openclaw.diagnostic.phase");
    expect(spans()).toHaveLength(changeSampler ? 0 : 1);
    exported.mockClear();
    rotate();
    await service.start(ctx);
    await ready.measure("post-ready.startup-maintenance", () => {});
    pending.mark("sidecars.ready");
    await service.stop?.(ctx);
    expect(spans().map((span) => span.attributes["openclaw.phase"])).toEqual([
      "post-ready.startup-maintenance",
      "gateway.startup",
    ]);
    for (const span of spans()) {
      expect(span.parentSpanContext).toBeUndefined();
      expect(span.attributes["openclaw.parent_missing"]).toBeUndefined();
    }
  },
);

test("flushes each private generation on restart and leaves global providers untouched", async () => {
  const receivers = [startLocalOtlpReceiver(), startLocalOtlpReceiver()];
  const contexts: ReturnType<typeof createOtelContext>[] = [];
  for (const receiver of receivers) {
    contexts.push(
      createOtelContext(`http://127.0.0.1:${await receiver.listen()}`, {
        traces: true,
        metrics: true,
        logs: true,
        flushIntervalMs: 60_000,
      }),
    );
  }
  releasePreloadedOtelGlobals();
  const messages = captureOtelDiagnostics();
  process.env.OTEL_LOG_LEVEL = "debug";
  const globals = { ...registeredOtelGlobals() };
  const logs = registeredOtelLogs();
  const service = createDiagnosticsOtelService();
  const requestCounts: number[] = [];
  try {
    process.env.OTEL_SDK_DISABLED = "true";
    await service.start(contexts[0]!);
    expect(propagation.fields()).toEqual(["traceparent", "tracestate", "baggage"]);
    await service.stop?.(contexts[0]!);
    process.env.OTEL_SDK_DISABLED = "false";
    for (const [index, ctx] of contexts.entries()) {
      const receiver = receivers[index]!;
      await service.start(ctx);
      expect(propagation.fields()).toEqual(["traceparent", "tracestate", "baggage"]);
      const logTrace = await emitRealSdkSignals(`generation-${index}`);
      await service.stop?.(ctx);
      requestCounts.push(receiver.capturedRequests.length);
      expect(new Set(receiver.capturedRequests.map((request) => request.signal))).toEqual(
        new Set(["traces", "metrics", "logs"]),
      );
      expect(receiver.capturedMetrics.length).toBeGreaterThan(0);
      const run = receiver.capturedSpans.find((span) => span.name === "openclaw.run");
      expect(run?.traceId).toBeTruthy();
      expect(run?.spanId).toBeTruthy();
      expect(
        receiver.capturedSpans.find((span) => span.name === "openclaw.model.call"),
      ).toMatchObject({ traceId: run?.traceId, parentSpanId: run?.spanId });
      expect(
        receiver.capturedLogRecords.find(
          (record) => record.traceId === logTrace.traceId && record.spanId === logTrace.spanId,
        ),
      ).toBeDefined();
      for (const key of ["trace", "metrics", "diag"] as const) {
        expect(registeredOtelGlobals()?.[key]).toBe(globals[key]);
      }
      expect(registeredOtelLogs()).toBe(logs);
      await emitRealSdkSignals(`after-${index}-stop`);
      await sleep(50);
      expect(receivers.slice(0, index + 1).map((item) => item.capturedRequests.length)).toEqual(
        requestCounts,
      );
    }
    diag.warn("host diagnostic logger remains active");
    expect(messages).toContain("host diagnostic logger remains active");
  } finally {
    for (const ctx of contexts) {
      await service.stop?.(ctx);
    }
    for (const receiver of receivers) {
      await receiver.close();
    }
  }
}, 30_000);

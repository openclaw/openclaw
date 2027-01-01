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
  getActiveDiagnosticTraceContext as getExportedTrace,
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
  logMessageDispatchStarted,
  logMessageProcessed,
  runOtelBackgroundCompletion,
  runWithDashboardTurnTrace,
  runWithWorkshopTrace,
  sendOtelBufferedReply,
  sendOtelChannelReply,
  deliverTelegramTestVideo,
  deliverAnnouncement,
  deliverTestPayload,
  dispatchWithoutDiagnostics,
  dispatchCopiedTurn,
  dispatchEarlyOutcome,
  rejectPlainDispatchSetup,
  sendOtelCronAnnouncement,
  sendReplyWithDiagnosticsOff,
  startDiagnosticGatewayHttpSpan,
} from "../../../test/e2e/qa-lab/runtime/otel-background.test-support.js";
import {
  callStdioTraceProbe,
  openMcpTraceProbe,
} from "../../../test/e2e/qa-lab/runtime/otel-mcp.test-support.js";
import { runModelCallAndCaptureTraceparent } from "../../../test/e2e/qa-lab/runtime/otel-model-call.test-support.js";
import { startLocalOtlpReceiver } from "../../../test/e2e/qa-lab/runtime/otel-test-support.js";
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
    const inboundParent = createDiagnosticTraceContext({
      traceId: peerRootContext.traceId,
      spanId: peerRootContext.spanId,
      traceFlags: peerRootContext.traceFlags.toString(16).padStart(2, "0"),
    });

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

test("links channel deliveries to their exported turn or marks a missing parent", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: `http://127.0.0.1:${port}`,
    traces: true,
  });
  const cases = [
    ["telegram", "early"],
    ["discord", "late"],
    ["slack", "resolver"],
    ["imessage", "sessionless"],
    ["matrix", "untracked"],
  ] as const;
  for (const [channel, phase] of cases) {
    const remote =
      phase === "early" ? parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`) : undefined;
    await runWithDiagnosticTraceContext(remote, () => sendOtelChannelReply(channel, phase));
  }
  await service.stop?.(ctx);

  for (const [channel, phase] of cases) {
    const spans = receiver.capturedSpans.filter(
      (s) => s.attributes["openclaw.channel"] === channel,
    );
    const deliveries = spans.filter((s) => s.name === "openclaw.message.delivery");
    const messages = spans.filter((s) => s.name === "openclaw.message.processed");
    if (phase === "untracked") {
      expect(messages).toHaveLength(0);
      expect
        .soft(deliveries, channel)
        .toMatchObject([{ parent: false, attributes: { "openclaw.parent_missing": true } }]);
    } else {
      expect(messages).toHaveLength(1);
      const [message] = messages;
      if (phase === "early") {
        expect(message).toMatchObject({ traceId: TRACE_ID, parentSpanId: SPAN_ID });
      }
      expect(deliveries).toHaveLength(phase === "sessionless" ? 2 : 1);
      for (const delivery of deliveries) {
        expect.soft(delivery, channel).toMatchObject({
          parent: true,
          traceId: message?.traceId,
          parentSpanId: message?.spanId,
        });
        expect.soft(delivery.attributes["openclaw.parent_missing"]).toBeUndefined();
      }
      if (phase === "resolver") {
        expect(message?.attributes["openclaw.source"]).toBe("replyResolver");
      }
    }
  }
});

test.each(["resolver", "late"] as const)(
  "retains an event-only processing parent when the exporter reloads: %s",
  async (phase) => {
    const { service, ctx } = await startOtelService({
      traces: true,
      configure(fixture) {
        delete fixture.internalDiagnostics!.registerTracePropagationBridge;
      },
    });
    await sendOtelChannelReply("discord", phase, { when: "after", run: () => service.start(ctx) });
    const spans = sdk.exporter.getFinishedSpans();
    const turns = spans.filter((s) => s.name === "openclaw.message.processed");
    expect(turns).toHaveLength(1);
    const delivery = spans.find((s) => s.name === "openclaw.message.delivery");
    expect(delivery?.parentSpanContext?.spanId).toBe(turns[0]?.spanContext().spanId);
    expect(delivery?.spanContext().traceId).toBe(turns[0]?.spanContext().traceId);
  },
);

test.each(["generated", "explicit", "child", "error-only"] as const)(
  "links standalone and restored sends to their event-only senders: %s",
  async (ids) => {
    await startOtelService({
      traces: true,
      configure(fixture) {
        delete fixture.internalDiagnostics!.registerTracePropagationBridge;
        if (ids === "error-only") {
          const subscribe = fixture.internalDiagnostics!.onEvent;
          fixture.internalDiagnostics!.onEvent = (listener) =>
            subscribe(listener, {
              include: ["run.started", "run.completed", "message.delivery.error"],
            });
        }
      },
    });
    if (ids !== "error-only") {
      await sendOtelBufferedReply("discord", false, {
        onSettled: async () => {
          await sendOtelBufferedReply("slack", false);
          await deliverTestPayload("discord");
        },
      });
    }
    const run = {
      ...runBase,
      trace: createDiagnosticTraceContext(
        ids === "explicit" ? { traceId: TRACE_ID, spanId: SPAN_ID } : {},
      ),
    };
    emit({ type: "run.started", ...run });
    emit({ type: "run.completed", ...run, ...completed });
    await waitForDiagnosticEventsDrained();
    const sender = ids === "child" ? createChildDiagnosticTraceContext(run.trace) : run.trace;
    const send = runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
      deliverAnnouncement(sender, ids === "error-only" ? "failed" : undefined),
    );
    if (ids === "error-only") {
      await expect(send).rejects.toThrow("send failed");
    } else {
      await send;
    }
    await waitForDiagnosticEventsDrained();
    const spans = sdk.exporter.getFinishedSpans();
    for (const [channel, origin] of [
      ["discord", "openclaw.message.processed"],
      ["matrix", "openclaw.run"],
    ]) {
      if (ids === "error-only" && channel === "discord") {
        continue;
      }
      const parent = spans.find(
        (s) =>
          s.name === origin &&
          (origin === "openclaw.run" || s.attributes["openclaw.channel"] === channel),
      );
      const delivery = spans.find(
        (s) =>
          s.name === "openclaw.message.delivery" && s.attributes["openclaw.channel"] === channel,
      );
      expect(parent, channel).toBeDefined();
      expect.soft(delivery?.parentSpanContext?.spanId, channel).toBe(parent?.spanContext().spanId);
      expect.soft(delivery?.spanContext().traceId, channel).toBe(parent?.spanContext().traceId);
    }
    if (ids === "error-only") {
      return;
    }
    await deliverAnnouncement(
      createDiagnosticTraceContext({
        traceId: TRACE_ID,
        spanId: "1111111111111111",
        parentSpanId: "2222222222222222",
      }),
    );
    await waitForDiagnosticEventsDrained();
    const missing = sdk.exporter
      .getFinishedSpans()
      .findLast((s) => s.name === "openclaw.message.delivery");
    expect(missing?.parentSpanContext).toBeUndefined();
    expect(missing?.attributes["openclaw.parent_missing"]).toBe(true);
  },
);

test.each(["root", "run", "remote", "direct-remote"] as const)(
  "keeps event-only group deliveries on exported processing spans: %s",
  async (origin) => {
    await startOtelService({
      traces: true,
      configure(fixture) {
        delete fixture.internalDiagnostics!.registerTracePropagationBridge;
      },
    });
    const run = { ...runBase, trace: createDiagnosticTraceContext() };
    if (origin === "run") {
      emit({ type: "run.started", ...run });
      await waitForDiagnosticEventsDrained();
    }
    const remote = origin.endsWith("remote")
      ? parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)
      : undefined;
    await runWithDiagnosticTraceContext(origin === "run" ? run.trace : remote, () =>
      sendOtelChannelReply("discord", origin === "direct-remote" ? "direct-group" : "group"),
    );
    if (origin === "run") {
      emit({ type: "run.completed", ...run, ...completed });
      await waitForDiagnosticEventsDrained();
    }
    const spans = sdk.exporter.getFinishedSpans();
    const upstream = remote ?? spans.find((s) => s.name === "openclaw.run")?.spanContext();
    if (origin !== "root") {
      expect(upstream).toBeDefined();
    }
    const messages = spans.filter((s) => s.name === "openclaw.message.processed");
    const deliveries = spans.filter((s) => s.name === "openclaw.message.delivery");
    expect(deliveries).toHaveLength(2);
    expect(messages).toHaveLength(2);
    for (const [index, agent] of ["alice", "bob"].entries()) {
      const sender = messages.find((s) => s.attributes["openclaw.agent"] === agent);
      expect(sender, agent).toBeDefined();
      if (upstream) {
        expect(sender?.spanContext().traceId, agent).toBe(upstream.traceId);
      }
      expect(sender?.parentSpanContext?.spanId, agent).toBe(upstream?.spanId);
      expect(deliveries[index]?.parentSpanContext?.spanId, agent).toBe(
        sender?.spanContext().spanId,
      );
      expect(deliveries[index]?.spanContext().traceId, agent).toBe(sender?.spanContext().traceId);
    }
  },
);

test("keeps early refusal and sender skip outcomes separate from delivery", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "otel-admission-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await startOtelService({ traces: true });
  for (const refusal of ["database", "operator"] as const) {
    await expect(dispatchEarlyOutcome(refusal)).resolves.toMatchObject({
      queuedFinal: true,
      counts: { final: 1 },
    });
  }
  await expect(dispatchEarlyOutcome("skip")).resolves.toMatchObject({
    queuedFinal: false,
    counts: { final: 0 },
  });
  const spans = sdk.exporter.getFinishedSpans();
  const turns = spans.filter((s) => s.name === "openclaw.message.processed");
  const deliveries = spans.filter((s) => s.name === "openclaw.message.delivery");
  expect(deliveries).toHaveLength(2);
  for (const [index, delivery] of deliveries.entries()) {
    expect(delivery.parentSpanContext?.spanId).toBe(turns[index]?.spanContext().spanId);
    expect(delivery.status.code).toBe(SpanStatusCode.OK);
  }
  expect(JSON.stringify(turns.map((s) => s.attributes))).not.toContain("private synthetic refusal");
  expect(turns.map((s) => [s.attributes["openclaw.outcome"], s.status])).toEqual([
    ["error", { code: SpanStatusCode.ERROR }],
    ["error", { code: SpanStatusCode.ERROR }],
    ["skipped", { code: SpanStatusCode.UNSET }],
  ]);
});

test("records the shared group adoption rejection on the owning turn", async () => {
  await startOtelService({ traces: true });
  const failure = new Error("synthetic shared adoption failure");
  const onAdopted = vi.fn(async () => {
    throw failure;
  });
  await expect(sendOtelBufferedReply("discord", true, { onAdopted })).rejects.toBe(failure);
  await waitForDiagnosticEventsDrained();
  expect(onAdopted).toHaveBeenCalledTimes(1);
  const turns = sdk.exporter
    .getFinishedSpans()
    .filter((s) => s.name === "openclaw.message.processed");
  expect(turns.map((s) => [s.attributes["openclaw.agent"], s.status])).toEqual([
    [undefined, { code: SpanStatusCode.ERROR }],
  ]);
});

test("resumes direct dispatch before exporting its first delivery", async () => {
  const { service, ctx } = await startOtelService({ traces: true });
  await sendOtelBufferedReply("discord", false, {
    beforeResolver: async () => {
      await service.start(ctx);
      await deliverTestPayload("discord");
      await waitForDiagnosticEventsDrained();
    },
  });
  await waitForDiagnosticEventsDrained();
  const spans = sdk.exporter.getFinishedSpans();
  const turns = spans.filter((s) => s.name === "openclaw.message.processed");
  expect(turns).toHaveLength(2);
  const deliveries = spans.filter((s) => s.name === "openclaw.message.delivery");
  expect(deliveries.map((s) => s.parentSpanContext?.spanId)).toEqual([
    turns[1]?.spanContext().spanId,
    turns[1]?.spanContext().spanId,
  ]);
});

test.each([false, true])(
  "records a participant rejection without changing sibling delivery (skipped: %s)",
  async (skipped) => {
    await startOtelService({ traces: true });
    const failure = new Error("synthetic private participant exception");
    await sendOtelBufferedReply("discord", true, {
      beforeResolver: async (agentId) => {
        if (agentId === "alice") {
          if (skipped) {
            logMessageProcessed({
              channel: "discord",
              agentId,
              outcome: "skipped",
              reason: "duplicate",
            });
          }
          throw failure;
        }
      },
    });
    await waitForDiagnosticEventsDrained();
    const spans = sdk.exporter.getFinishedSpans();
    const turns = spans.filter((s) => s.name === "openclaw.message.processed");
    const parent = turns.find((s) => !s.parentSpanContext);
    expect(parent).toBeDefined();
    const participants = turns.filter(
      (s) => s.parentSpanContext?.spanId === parent?.spanContext().spanId,
    );
    expect(
      participants.map((s) => [
        s.attributes["openclaw.agent"],
        s.attributes["openclaw.outcome"],
        s.status.code,
      ]),
    ).toEqual([
      skipped
        ? ["alice", "skipped", SpanStatusCode.UNSET]
        : ["alice", "error", SpanStatusCode.ERROR],
      ["bob", "completed", SpanStatusCode.UNSET],
    ]);
    expect(JSON.stringify(participants.map((s) => [s.attributes, s.status]))).not.toContain(
      failure.message,
    );
    expect(
      spans
        .filter((s) => s.name === "openclaw.message.delivery")
        .map((s) => s.parentSpanContext?.spanId),
    ).toEqual([parent?.spanContext().spanId]);
  },
);

test.each(["group", "direct-group", "remote-group"] as const)(
  "keeps participant processing separate from the shared delivery parent: %s",
  async (phase) => {
    await startOtelService({ traces: true });
    const remote =
      phase === "remote-group"
        ? parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)
        : undefined;
    await runWithDiagnosticTraceContext(remote, () =>
      sendOtelChannelReply("telegram", phase === "group" ? "group" : "direct-group"),
    );
    const spans = sdk.exporter.getFinishedSpans();
    const messages = spans.filter((span) => span.name === "openclaw.message.processed");
    const turn = messages.find((span) => span.parentSpanContext?.spanId === remote?.spanId);
    expect(turn).toBeDefined();
    if (phase === "remote-group") {
      expect(turn?.spanContext().traceId).toBe(TRACE_ID);
      expect(turn?.parentSpanContext?.spanId).toBe(SPAN_ID);
    }
    expect(messages).toHaveLength(3);
    const children = messages.filter((span) => span !== turn);
    expect(
      children
        .map((span) => span.attributes["openclaw.agent"])
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["alice", "bob"]);
    const deliveries = spans.filter((span) => span.name === "openclaw.message.delivery");
    expect(deliveries).toHaveLength(2);
    for (const child of [...children, ...deliveries]) {
      expect(child.spanContext().traceId).toBe(turn?.spanContext().traceId);
      expect(child.parentSpanContext?.spanId).toBe(turn?.spanContext().spanId);
    }
  },
);

test.each(["direct", "group", "batch", "nested", "after-dispatch"] as const)(
  "keeps buffered delivery on the sending turn through settlement: %s",
  async (mode) => {
    await startOtelService({ traces: true });
    const channels = mode === "direct" || mode === "group" ? ["telegram"] : ["telegram", "slack"];
    if (mode === "nested" || mode === "after-dispatch") {
      await sendOtelChannelReply("telegram", mode);
    } else {
      await runWithDiagnosticTraceContext(
        mode === "batch" ? createDiagnosticTraceContext() : undefined,
        () =>
          Promise.all(
            channels.map((channel) =>
              sendOtelBufferedReply(channel, mode !== "direct", {
                onSettled: () =>
                  emit({
                    type: "message.delivery.completed",
                    channel,
                    deliveryKind: "text",
                    resultCount: 1,
                    durationMs: 1,
                  }),
              }),
            ),
          ),
      );
    }
    await waitForDiagnosticEventsDrained();
    const spans = sdk.exporter.getFinishedSpans();
    for (const channel of channels) {
      const local = spans.filter((span) => span.attributes["openclaw.channel"] === channel);
      const turns = local.filter(
        (span) => span.name === "openclaw.message.processed" && !span.attributes["openclaw.agent"],
      );
      const deliveries = local.filter((span) => span.name === "openclaw.message.delivery");
      expect(turns, channel).toHaveLength(1);
      expect(deliveries, channel).toHaveLength(1);
      expect(deliveries[0]?.parentSpanContext?.spanId, channel).toBe(
        turns[0]?.spanContext().spanId,
      );
      expect(deliveries[0]?.spanContext().traceId, channel).toBe(turns[0]?.spanContext().traceId);
    }
  },
);

test("marks a rejected turn before resolver startup only when processing is unreported", async () => {
  const failure = new Error("synthetic unpublished runtime owner");
  const receiver = startLocalOtlpReceiver([failure.message]);
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: `http://127.0.0.1:${port}`,
    traces: true,
  });
  for (const phase of ["record", "dispatch", "skip", "reload", "skip-reload", "reload-skip"]) {
    await expect(
      sendOtelChannelReply("discord", "late", {
        when: phase === "record" ? "record" : "before",
        run: async () => {
          if (phase === "reload" || phase === "reload-skip") {
            await service.start(ctx);
          }
          if (phase.includes("skip")) {
            logMessageProcessed({ channel: "discord", outcome: "skipped", reason: "duplicate" });
          }
          if (phase === "skip-reload") {
            await service.start(ctx);
          }
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  }
  await service.stop?.(ctx);
  const turns = receiver.capturedSpans.filter((s) => s.name === "openclaw.message.processed");
  const failed = ["error", SpanStatusCode.ERROR];
  const skipped = ["skipped", SpanStatusCode.UNSET];
  const interrupted = [undefined, SpanStatusCode.UNSET];
  expect(turns.map((s) => [s.attributes["openclaw.outcome"], s.statusCode])).toEqual([
    failed,
    failed,
    skipped,
    interrupted,
    failed,
    skipped,
    interrupted,
    skipped,
  ]);
  expect(turns[4]?.parentSpanId).toBe(turns[3]?.spanId);
  expect(JSON.stringify(receiver.capturedBodyText)).not.toContain(failure.message);
});

test("distinguishes a failed observer recording from suppressed dispatch", async () => {
  await startOtelService({ traces: true });
  const failure = new Error("synthetic recording failure");
  await expect(
    sendOtelChannelReply("discord", "observer-skip", {
      when: "record",
      run: () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  await expect(sendOtelChannelReply("discord", "observer-skip")).resolves.toMatchObject({
    dispatchResult: { queuedFinal: false },
  });
  const spans = sdk.exporter.getFinishedSpans();
  expect(spans.some((s) => s.name === "openclaw.message.delivery")).toBe(false);
  expect(
    spans.filter((s) => s.name === "openclaw.message.processed").map((s) => s.status.code),
  ).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
});

test("keeps one processing span when assembly copies the prepared message", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "otel-assembly-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  await startOtelService({ traces: true });
  await expect(dispatchCopiedTurn(path.join(dir, "sessions.json"))).resolves.toMatchObject({
    dispatched: true,
    ctxPayload: { DmScope: "per-channel-peer" },
  });
  const spans = sdk.exporter.getFinishedSpans();
  const turns = spans.filter((s) => s.name === "openclaw.message.processed");
  expect(turns).toHaveLength(1);
  expect(turns[0]?.attributes["openclaw.outcome"]).toBe("completed");
  expect(spans.find((s) => s.name === "openclaw.message.delivery")?.parentSpanContext?.spanId).toBe(
    turns[0]?.spanContext().spanId,
  );
});

test("reports plain dispatcher setup rejection without the exception text", async () => {
  await startOtelService({ traces: true });
  const failure = new Error("synthetic dispatcher setup failure");
  await expect(rejectPlainDispatchSetup(failure)).rejects.toBe(failure);
  const turns = sdk.exporter
    .getFinishedSpans()
    .filter((s) => s.name === "openclaw.message.processed");
  expect(turns.map((s) => s.status)).toEqual([{ code: SpanStatusCode.ERROR }]);
});

test("respects a buffered dispatch diagnostics opt-out while the exporter is running", async () => {
  await startOtelService({ traces: true });
  await expect(dispatchWithoutDiagnostics()).resolves.toMatchObject({ queuedFinal: false });
  await waitForDiagnosticEventsDrained();
  expect(sdk.exporter.getFinishedSpans().map((s) => s.name)).not.toContain(
    "openclaw.message.processed",
  );
});

test.each([false, true])(
  "keeps delivery inside a child run connected to the sending turn (reload: %s)",
  async (reload) => {
    const { service, ctx } = await startOtelService({ traces: true });
    await sendOtelChannelReply("discord", "early", {
      when: "before",
      run: async () => {
        if (reload) {
          await service.start(ctx);
        }
        const run = { ...runBase, trace: createDiagnosticTraceContextFromActiveScope() };
        emit({ type: "run.started", ...run });
        await waitForDiagnosticEventsDrained();
        await runWithDiagnosticTraceContext(run.trace, () => deliverTestPayload("discord"));
        emit({ type: "run.completed", ...run, ...completed });
      },
    });
    const spans = sdk.exporter.getFinishedSpans();
    const turn = spans.find((s) => s.name === "openclaw.message.processed");
    const run = spans.find((s) => s.name === "openclaw.run");
    expect(turn).toBeDefined();
    expect(run?.parentSpanContext?.spanId).toBe(turn?.spanContext().spanId);
    const deliveries = spans.filter((s) => s.name === "openclaw.message.delivery");
    expect(deliveries.map((s) => s.parentSpanContext?.spanId)).toEqual([
      turn?.spanContext().spanId,
      run?.spanContext().spanId,
    ]);
    expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(1);
  },
);

test("resumes an unreported fast reply before delivery after a recording reload", async () => {
  const { service, ctx } = await startOtelService({ traces: true });
  await sendOtelChannelReply("discord", "unreported", {
    when: "record",
    run: () => service.start(ctx),
  });
  const spans = sdk.exporter.getFinishedSpans();
  const turns = spans.filter((s) => s.name === "openclaw.message.processed");
  expect(turns).toHaveLength(2);
  expect(turns[1]?.parentSpanContext?.spanId).toBe(turns[0]?.spanContext().spanId);
  expect(spans.find((s) => s.name === "openclaw.message.delivery")?.parentSpanContext?.spanId).toBe(
    turns[1]?.spanContext().spanId,
  );
});

test.each(["record", "attempt", "settling"] as const)(
  "resumes a retryable turn when the exporter reloads during %s",
  async (when) => {
    const { service, ctx } = await startOtelService({ traces: true });
    await sendOtelChannelReply("discord", "retry", { when, run: () => service.start(ctx) });
    const turns = sdk.exporter
      .getFinishedSpans()
      .filter((span) => span.name === "openclaw.message.processed");
    expect(turns.map((s) => [s.attributes["openclaw.outcome"], s.status.code])).toEqual([
      [undefined, SpanStatusCode.UNSET],
      ["completed", SpanStatusCode.UNSET],
    ]);
  },
);

test.each(["stop", "reload"] as const)(
  "preserves a reported terminal error on %s without a retry",
  async (mode) => {
    const { service, ctx } = await startOtelService({ traces: true });
    await expect(
      sendOtelChannelReply("discord", "terminal-error", {
        when: "settling",
        run: () => (mode === "stop" ? service.stop?.(ctx) : service.start(ctx)),
      }),
    ).rejects.toThrow("synthetic terminal failure");
    const failed = sdk.exporter
      .getFinishedSpans()
      .filter((s) => s.name === "openclaw.message.processed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed[0]?.attributes["openclaw.reason"]).toBe("terminal");
    expect(failed[0]?.status.message).toBe("synthetic terminal failure");
  },
);

test.each(["active", "restored", "child"] as const)(
  "preserves a standalone run parent for %s delivery after reload",
  async (mode) => {
    const { service, ctx } = await startOtelService({ traces: true });
    const run = { ...runBase, trace: createDiagnosticTraceContext() };
    emit({ type: "run.started", ...run });
    emit({ type: "run.completed", ...run, ...completed });
    await waitForDiagnosticEventsDrained();
    const parent = sdk.exporter.getFinishedSpans().find((s) => s.name === "openclaw.run");
    expect(parent).toBeDefined();
    await service.start(ctx);
    if (mode !== "active") {
      const captured = mode === "child" ? createChildDiagnosticTraceContext(run.trace) : run.trace;
      await runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () =>
        deliverAnnouncement(captured),
      );
    } else {
      await runWithDiagnosticTraceContext(run.trace, () => deliverTestPayload("discord"));
    }
    await waitForDiagnosticEventsDrained();
    const delivery = sdk.exporter
      .getFinishedSpans()
      .find((s) => s.name === "openclaw.message.delivery");
    expect(delivery?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    expect(delivery?.spanContext().traceId).toBe(parent?.spanContext().traceId);
  },
);

test("does not reuse a previous collector's sender for active or deferred deliveries", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const endpoint = "http://127.0.0.1:" + port;
  const { service } = await startOtelService({ endpoint, traces: true });
  const prior = {
    ...runBase,
    trace: createDiagnosticTraceContext({ traceId: TRACE_ID, spanId: SPAN_ID }),
  };
  emit({ type: "run.started", ...prior });
  emit({ type: "run.completed", ...prior, ...completed });
  await waitForDiagnosticEventsDrained();
  const next = createOtelContext(endpoint, { traces: true });
  next.config.diagnostics!.otel!.headers = { "x-tenant": "second" };
  await service.start(next);
  const other = { ...runBase, runId: "other", trace: createDiagnosticTraceContext() };
  emit({ type: "run.started", ...other });
  await waitForDiagnosticEventsDrained();
  await runWithDiagnosticTraceContext(other.trace, () => deliverAnnouncement(prior.trace));
  await deliverAnnouncement(createChildDiagnosticTraceContext(prior.trace));
  await runWithDiagnosticTraceContext(prior.trace, () => deliverTestPayload("discord"));
  await runWithDiagnosticTraceContext(createChildDiagnosticTraceContext(prior.trace), () =>
    deliverTestPayload("discord"),
  );
  emit({ type: "run.completed", ...other, ...completed });
  await waitForDiagnosticEventsDrained();
  await service.stop?.(next);
  const sent = receiver.capturedSpans.filter((s) => s.name === "openclaw.message.delivery");
  expect(sent).toHaveLength(4);
  for (const delivery of sent) {
    expect.soft(delivery).toMatchObject({
      parent: false,
      attributes: { "openclaw.parent_missing": true },
    });
  }
});

test.each(["settling", "offline"] as const)(
  "records the last rejection when the exporter reloads during attempt settlement: %s",
  async (mode) => {
    const { service, ctx } = await startOtelService({ traces: true });
    await expect(
      sendOtelChannelReply("discord", "retry-rejected", {
        when: "settling",
        run: () => (mode === "offline" ? service.stop?.(ctx) : service.start(ctx)),
        onBackoff: mode === "offline" ? () => service.start(ctx) : undefined,
      }),
    ).rejects.toThrow("synthetic preparation failure on retry");
    const turns = sdk.exporter
      .getFinishedSpans()
      .filter((span) => span.name === "openclaw.message.processed");
    expect(turns).toHaveLength(2);
    expect(turns[1]?.parentSpanContext?.spanId).toBe(turns[0]?.spanContext().spanId);
    expect(turns[1]?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(turns[1]?.attributes["openclaw.reason"]).toBeUndefined();
  },
);

test.each(["turn", "harness"] as const)(
  "keeps a deferred delivery under a settled %s across exporter reload",
  async (parent) => {
    const { service, ctx } = await startOtelService({ traces: true });
    const release = Promise.withResolvers<void>();
    let deferred: Promise<unknown> | undefined;
    await sendOtelChannelReply("discord", "early", {
      when: "before",
      run: async () => {
        if (parent === "harness") {
          const run = { ...runBase, trace: createDiagnosticTraceContextFromActiveScope() };
          const harness = {
            ...runBase,
            harnessId: "openclaw",
            trace: createChildDiagnosticTraceContext(run.trace),
          };
          emit({ type: "run.started", ...run });
          emit({ type: "harness.run.started", ...harness });
          await waitForDiagnosticEventsDrained();
          deferred = runWithDiagnosticTraceContext(harness.trace, () =>
            release.promise.then(() => deliverTestPayload("discord")),
          );
          emit({ type: "harness.run.completed", ...harness, ...completed });
          emit({ type: "run.completed", ...run, ...completed });
          return;
        }
        deferred = release.promise.then(() => deliverTestPayload("discord"));
      },
    });
    const turn = sdk.exporter
      .getFinishedSpans()
      .find((s) => s.name === "openclaw.message.processed");
    expect(turn).toBeDefined();
    expect(deferred).toBeDefined();
    await service.start(ctx);
    release.resolve();
    await deferred;
    await waitForDiagnosticEventsDrained();
    const deliveries = sdk.exporter
      .getFinishedSpans()
      .filter((s) => s.name === "openclaw.message.delivery");
    expect(deliveries).toHaveLength(2);
    const expectedParent =
      parent === "turn"
        ? turn
        : sdk.exporter.getFinishedSpans().find((s) => s.name === "openclaw.harness.run");
    expect(expectedParent).toBeDefined();
    expect(deliveries[1]?.parentSpanContext?.spanId).toBe(expectedParent?.spanContext().spanId);
    expect(deliveries[1]?.spanContext().traceId).toBe(turn?.spanContext().traceId);
  },
);

test("keeps a routed observer retry on one processing span", async () => {
  await startOtelService({ traces: true });
  await expect(sendOtelChannelReply("discord", "observer-retry")).resolves.toMatchObject({
    admission: { kind: "observeOnly" },
  });
  expect(
    sdk.exporter.getFinishedSpans().filter((span) => span.name === "openclaw.message.processed"),
  ).toMatchObject([
    { attributes: { "openclaw.outcome": "completed" }, status: { code: SpanStatusCode.UNSET } },
  ]);
});

test("exports only the last processing result after a session initialization retry", async () => {
  await startOtelService({ traces: true });
  expect(await sendOtelChannelReply("discord", "retry")).toMatchObject({
    dispatched: true,
    dispatchResult: { attempts: 2 },
  });
  await expect(sendOtelChannelReply("discord", "exhausted")).rejects.toThrow(
    "initialization conflicted",
  );
  const spans = sdk.exporter.getFinishedSpans();
  const turns = spans.filter((span) => span.name === "openclaw.message.processed");
  expect(turns).toHaveLength(2);
  const [recovered, failed] = turns;
  expect.soft(recovered?.attributes["openclaw.outcome"]).toBe("completed");
  expect.soft(recovered?.attributes["openclaw.reason"]).toBeUndefined();
  expect.soft(recovered?.status).toEqual({ code: SpanStatusCode.UNSET });
  expect(failed).toMatchObject({
    attributes: { "openclaw.outcome": "error", "openclaw.reason": "conflict" },
    status: {
      code: SpanStatusCode.ERROR,
      message: expect.stringContaining("initialization conflicted"),
    },
  });
  expect(spans.filter((span) => span.name === "openclaw.message.delivery")).toMatchObject([
    { parentSpanContext: { spanId: recovered?.spanContext().spanId } },
  ]);
});

test.each([false, true])("records terminal backoff cancellation (reload: %s)", async (reload) => {
  const { service, ctx } = await startOtelService({ traces: true });
  const cancelled = new Error("synthetic shutdown");
  await expect(
    sendOtelChannelReply("discord", "retry", {
      when: "backoff",
      run: async () => {
        if (reload) {
          await service.start(ctx);
        }
        throw cancelled;
      },
    }),
  ).rejects.toBe(cancelled);
  const spans = sdk.exporter.getFinishedSpans();
  expect(spans.some((span) => span.name === "openclaw.message.delivery")).toBe(false);
  expect(
    spans.filter(
      (span) =>
        span.name === "openclaw.message.processed" && span.status.code === SpanStatusCode.ERROR,
    ),
  ).toMatchObject([{ attributes: { "openclaw.outcome": "error" } }]);
});

test.each(["retry", "exhausted"] as const)(
  "does not settle an in-flight turn during %s backoff",
  async (phase) => {
    const receiver = startLocalOtlpReceiver();
    const port = await receiver.listen();
    onTestFinished(() => receiver.close());
    releasePreloadedOtelGlobals();
    const { service, ctx } = await startOtelService({
      endpoint: "http://127.0.0.1:" + port,
      traces: true,
    });
    const reply = sendOtelChannelReply("discord", phase, {
      when: "backoff",
      run: () => service.start(ctx),
    });
    if (phase === "retry") {
      await expect(reply).resolves.toMatchObject({ dispatchResult: { attempts: 2 } });
    } else {
      await expect(reply).rejects.toThrow("initialization conflicted");
    }
    await service.stop?.(ctx);
    const turns = receiver.capturedSpans.filter((s) => s.name === "openclaw.message.processed");
    expect(turns.map((s) => [s.attributes["openclaw.outcome"], s.statusCode])).toEqual([
      [undefined, SpanStatusCode.UNSET],
      phase === "retry" ? ["completed", SpanStatusCode.UNSET] : ["error", SpanStatusCode.ERROR],
    ]);
    expect(turns[1]?.parentSpanId).toBe(turns[0]?.spanId);
    if (phase === "retry") {
      expect(
        receiver.capturedSpans.find((s) => s.name === "openclaw.message.delivery")?.parentSpanId,
      ).toBe(turns[1]?.spanId);
    }
  },
);

test.each(["before", "after"] as const)(
  "links a late delivery when the exporter reloads %s processing",
  async (when) => {
    const receiver = startLocalOtlpReceiver([], ["user-agent"]);
    const port = await receiver.listen();
    onTestFinished(() => receiver.close());
    releasePreloadedOtelGlobals();
    const endpoint = "http://127.0.0.1:" + port;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "x-three=c,x-four=d,x-one=overridden";
    const { service, ctx } = await startOtelService({
      endpoint,
      traces: true,
      flushIntervalMs: 1000,
      configure: (initial) => {
        initial.config.diagnostics!.otel!.headers = {
          "x-one": "a",
          "x-two": "b",
          "User-Agent": "first",
        };
      },
    });
    const next = createOtelContext(endpoint, { traces: true, flushIntervalMs: 2000 });
    next.config.diagnostics!.otel!.headers = { "X-Two": "b", "x-one": "a", "User-Agent": "second" };
    const metricsOnly = createOtelContext(endpoint, { metrics: true });
    await sendOtelChannelReply("telegram", "late", {
      when,
      run: async () => {
        await service.stop?.(ctx);
        await service.start(metricsOnly);
        process.env.OTEL_EXPORTER_OTLP_HEADERS = "x-four=d,x-three=c,x-one=ignored";
        await service.start(next);
      },
    });
    await service.stop?.(next);
    const agents = receiver.capturedRequests
      .filter((r) => r.signal === "traces")
      .map((r) => r.headerValues?.["user-agent"]);
    expect(agents.length).toBeGreaterThanOrEqual(2);
    expect(agents[0]).toMatch(/^OTel-OTLP-Exporter-JavaScript/);
    expect(new Set(agents).size).toBe(1);
    const completedTurns = receiver.capturedSpans.filter(
      (s) =>
        s.name === "openclaw.message.processed" && s.attributes["openclaw.outcome"] === "completed",
    );
    expect(completedTurns).toHaveLength(1);
    const deliveries = receiver.capturedSpans.filter((s) => s.name === "openclaw.message.delivery");
    expect(new Set(receiver.capturedSpans.map((s) => s.traceId)).size).toBe(1);
    expect(deliveries).toMatchObject([
      { parentSpanId: completedTurns[0]?.spanId, traceId: completedTurns[0]?.traceId },
    ]);
    expect(deliveries[0]?.attributes["openclaw.parent_missing"]).toBeUndefined();
  },
);

test.each(["endpoint", "header", "environment", "signal"] as const)(
  "does not reuse a previous collector's turn when the %s changes",
  async (change) => {
    const first = startLocalOtlpReceiver();
    const port = await first.listen();
    onTestFinished(() => first.close());
    const second = change === "header" ? first : startLocalOtlpReceiver();
    const nextPort = second === first ? port : await second.listen();
    if (second !== first) {
      onTestFinished(() => second.close());
    }
    const next = createOtelContext("http://127.0.0.1:" + nextPort, { traces: true });
    next.config.diagnostics!.otel!.headers = { "x-one": change === "header" ? "b" : "a" };
    if (change === "environment") {
      next.config.diagnostics!.otel!.endpoint = "";
    } else if (change === "signal") {
      delete next.config.diagnostics!.otel!.endpoint;
      next.config.diagnostics!.otel!.tracesEndpoint = "";
    }
    releasePreloadedOtelGlobals();
    const { service } = await startOtelService({
      endpoint: "http://127.0.0.1:" + port,
      traces: true,
      configure: (ctx) => {
        ctx.config.diagnostics!.otel!.headers = { "x-one": "a" };
        if (change === "environment") {
          ctx.config.diagnostics!.otel!.endpoint = "";
          process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:" + port;
        } else if (change === "signal") {
          delete ctx.config.diagnostics!.otel!.endpoint;
          ctx.config.diagnostics!.otel!.tracesEndpoint = "";
          process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT =
            "http://127.0.0.1:" + port + "/v1/traces";
        }
      },
    });
    const remote = parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`);
    await runWithDiagnosticTraceContext(remote, () =>
      sendOtelChannelReply("telegram", "late", {
        when: "after",
        run: () => {
          if (change === "environment") {
            process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:" + nextPort;
          } else if (change === "signal") {
            process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT =
              "http://127.0.0.1:" + nextPort + "/v1/traces";
          }
          return service.start(next);
        },
      }),
    );
    await service.stop?.(next);
    expect(first.capturedSpans[0]).toMatchObject({
      name: "openclaw.message.processed",
      traceId: TRACE_ID,
      parentSpanId: SPAN_ID,
    });
    expect(
      second.capturedSpans.filter((span) => span.name === "openclaw.message.delivery"),
    ).toMatchObject([
      {
        name: "openclaw.message.delivery",
        parent: false,
        attributes: { "openclaw.parent_missing": true },
      },
    ]);
  },
);

test("exports the recorded processing result when the exporter reloads during settlement", async () => {
  const receiver = startLocalOtlpReceiver();
  const port = await receiver.listen();
  onTestFinished(() => receiver.close());
  releasePreloadedOtelGlobals();
  const { service, ctx } = await startOtelService({
    endpoint: "http://127.0.0.1:" + port,
    traces: true,
  });
  await sendOtelBufferedReply("telegram", false, {
    onSettled: async () => {
      await waitForDiagnosticEventsDrained();
      await service.start(ctx);
    },
  });
  expect(receiver.capturedSpans).toMatchObject([
    {
      name: "openclaw.message.processed",
      attributes: { "openclaw.channel": "telegram", "openclaw.outcome": "completed" },
    },
  ]);
  await service.stop?.(ctx);
  expect(receiver.capturedSpans).toHaveLength(1);
});

test("leaves scheduled Telegram videos unset and confirms positive message IDs", async () => {
  await startOtelService({ traces: true });
  for (const messageId of ["0", "42"]) {
    await expect(deliverTelegramTestVideo(messageId)).resolves.toMatchObject([{ messageId }]);
  }
  expect(
    sdk.exporter
      .getFinishedSpans()
      .filter((span) => span.name === "openclaw.message.delivery")
      .map((span) => span.status.code),
  ).toEqual([SpanStatusCode.UNSET, SpanStatusCode.OK]);
});

test("sets delivery status from the send and leaves an unknown result unset", async () => {
  await startOtelService({ traces: true });
  await sendOtelChannelReply("telegram", "early");
  await expect(sendOtelChannelReply("slack", "failed")).rejects.toThrow("send failed");
  await sendOtelChannelReply("discord", "unknown");
  await sendOtelChannelReply("imessage", "not-sent");
  await sendOtelChannelReply("signal", "mixed");
  await sendOtelChannelReply("matrix", "placeholder");
  await sendOtelChannelReply("whatsapp", "receipt-only");
  await sendOtelChannelReply("msteams", "partial-receipt");
  await sendOtelChannelReply("irc", "missing-source");
  await sendOtelChannelReply("mattermost", "missing-event");
  const spans = sdk.exporter.getFinishedSpans();
  for (const [channel, code] of [
    ["telegram", SpanStatusCode.OK],
    ["slack", SpanStatusCode.ERROR],
    ["discord", SpanStatusCode.UNSET],
    ["imessage", SpanStatusCode.UNSET],
    ["signal", SpanStatusCode.UNSET],
    ["matrix", SpanStatusCode.UNSET],
    ["whatsapp", SpanStatusCode.OK],
    ["msteams", SpanStatusCode.UNSET],
    ["irc", SpanStatusCode.UNSET],
    ["mattermost", SpanStatusCode.UNSET],
  ] as const) {
    const fromChannel = spans.filter((span) => span.attributes["openclaw.channel"] === channel);
    const turn = fromChannel.find((span) => span.name === "openclaw.message.processed");
    const deliveries = fromChannel.filter((span) => span.name === "openclaw.message.delivery");
    expect(turn, channel).toBeDefined();
    expect(deliveries, channel).toHaveLength(1);
    expect(deliveries[0]?.parentSpanContext?.spanId, channel).toBe(turn?.spanContext().spanId);
    expect.soft(deliveries[0]?.status, channel).toEqual({ code });
  }
});

test("delivers without exporting a turn when process diagnostics are off", async () => {
  await startOtelService({ traces: true });
  expect(await sendReplyWithDiagnosticsOff()).toMatchObject({
    dispatched: true,
    dispatchResult: { sent: [{ messageId: "msg-test" }] },
  });
  expect(sdk.exporter.getFinishedSpans()).toEqual([]);
});

test("keeps a propagated remote parent on delivery failure", async () => {
  const { service, ctx } = await startOtelService({ traces: true });
  const remote = parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`);
  await runWithDiagnosticTraceContext(remote, async () => {
    emit({
      type: "message.delivery.error",
      channel: "telegram",
      deliveryKind: "text",
      errorCategory: "timeout",
      durationMs: 1,
    });
    await waitForDiagnosticEventsDrained();
  });
  await service.stop?.(ctx);
  const spans = sdk.exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  expect(spans[0]?.parentSpanContext).toMatchObject({
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    isRemote: true,
  });
  expect(spans[0]?.attributes["openclaw.parent_missing"]).toBeUndefined();
});

test.each(["local", "remote"] as const)(
  "distinguishes an unexported local child from a propagated %s parent",
  async (origin) => {
    await startOtelService({ traces: true });
    const parent =
      origin === "local"
        ? createDiagnosticTraceContext()
        : parseDiagnosticTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)!;
    const child = createChildDiagnosticTraceContext(parent);
    await runWithDiagnosticTraceContext(child, async () => {
      emit({
        type: "message.delivery.error",
        channel: "telegram",
        deliveryKind: "text",
        errorCategory: "timeout",
        durationMs: 1,
      });
      await waitForDiagnosticEventsDrained();
    });
    const [span] = sdk.exporter.getFinishedSpans();
    expect(span?.parentSpanContext?.spanId).toBe(origin === "remote" ? SPAN_ID : undefined);
    expect(span?.attributes["openclaw.parent_missing"]).toBe(origin === "local" ? true : undefined);
  },
);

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

import { createServer, type IncomingMessage } from "node:http";
import { context, diag, metrics as otelMetrics, propagation, trace } from "@opentelemetry/api";
import { logs as otelLogs } from "@opentelemetry/api-logs";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticEventPayload,
  type DiagnosticTraceContext,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type { OpenClawPluginServiceContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  createExporterDiagnosticsForTest,
  registerDiagnosticTracePropagationBridge,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { onTestFinished, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type { OtelDiagnosticEventPrivateData } from "./service-events.js";
import type { ExporterHealthUpdate } from "./service-exporter-health.js";
import { createDiagnosticsOtelService } from "./service.js";

export const OTEL_TEST_ENDPOINT = "http://otel-collector:4318";
export const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
export const SPAN_ID = "00f067aa0ba902b7";
export const CHILD_SPAN_ID = "1111111111111111";
export const GRANDCHILD_SPAN_ID = "2222222222222222";
export const TOOL_SPAN_ID = "3333333333333333";
export const MODEL_CALL_SPAN_ID = "4444444444444444";
export const MODEL_USAGE_SPAN_ID = "5555555555555555";
export const MODEL_FIXTURE = { provider: "openai", model: "gpt-5.4" } as const;
export const RUN_FIXTURE = { runId: "run-1", ...MODEL_FIXTURE } as const;
export const MODEL_CALL_FIXTURE = { ...RUN_FIXTURE, callId: "call-1" } as const;

const emit = (event: Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[0]) =>
  emitTrustedDiagnosticEventWithPrivateData(event, {});

export function auditHealthSample(accepted: number) {
  return {
    type: "audit.health" as const,
    rows: {
      accepted,
      rejected_full: 2,
      rejected_stopped: 0,
      rejected_invalid: 1,
      acknowledged: accepted - 2,
      failed: 0,
      unconfirmed: 1,
      shutdown: 1,
    },
    retrySchedules: 3,
    unknownOutcomes: 3,
    maintenanceErrors: 1,
    writers: 1,
    pendingRequests: 1,
    pendingRows: 2,
    inFlightRows: 2,
    retryingWriters: 0,
    oldestPendingMs: 125,
    bufferedRunStarts: 4,
    pendingRunTerminals: 1,
    oldestBufferedStartMs: 250,
  };
}

export async function emitRealSdkSignals(generation = "1") {
  const traceContext = createDiagnosticTraceContext();
  const run = { ...RUN_FIXTURE, runId: `run-${generation}`, trace: traceContext };
  emit({ type: "run.started", ...run });
  const call = {
    ...run,
    callId: `call-${generation}`,
    trace: createChildDiagnosticTraceContext(traceContext),
  };
  emit({ type: "model.call.started", ...call });
  emit({
    type: "model.call.completed",
    ...call,
    durationMs: 10,
    usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, total: 8 },
  });
  emit({
    type: "log.record",
    level: "INFO",
    message: `OTLP routing test ${generation}`,
    trace: traceContext,
  });
  emit({ type: "run.completed", ...run, outcome: "completed", durationMs: 25 });
  await waitForDiagnosticEventsDrained();
  return traceContext;
}
type OtelConfig = NonNullable<
  NonNullable<OpenClawPluginServiceContext["config"]["diagnostics"]>["otel"]
>;
export type OtelContextFlags = Pick<
  OtelConfig,
  "traces" | "metrics" | "logs" | "protocol" | "logsExporter" | "captureContent" | "flushIntervalMs"
>;

type StartOtelServiceOptions = OtelContextFlags & {
  endpoint?: string;
  configure?: (ctx: OpenClawPluginServiceContext) => void;
};
export type ReportedExporterHealth = Omit<ExporterHealthUpdate, "exporter">;
type ModelUsageEventInput = Omit<
  Extract<DiagnosticEventPayload, { type: "model.usage" }>,
  "seq" | "ts"
>;

export type StartedService = {
  service: ReturnType<typeof createDiagnosticsOtelService>;
  ctx: OpenClawPluginServiceContext;
};

const startedServices = new Set<StartedService>();
const exporterHealthReports = new WeakMap<OpenClawPluginServiceContext, ReportedExporterHealth[]>();

export function createOtelContext(
  endpoint: string,
  flags: OtelContextFlags = {},
): OpenClawPluginServiceContext {
  const reports: ReportedExporterHealth[] = [];
  const { diagnostics, lease } = createExporterDiagnosticsForTest("diagnostics-otel");
  onTestFinished(() => lease.revoke());
  const internalDiagnostics = {
    emit: emitTrustedDiagnosticEventWithPrivateData,
    onEvent: diagnostics.onEvent,
    registerTracePropagationBridge: registerDiagnosticTracePropagationBridge,
    reportExporterHealth: (update: ReportedExporterHealth) => reports.push(update),
  };
  const otel: OtelConfig = {
    enabled: true,
    endpoint,
    ...flags,
    protocol: flags.protocol ?? "http/protobuf",
    traces: flags.traces ?? false,
    metrics: flags.metrics ?? false,
    logs: flags.logs ?? false,
  };
  const ctx: OpenClawPluginServiceContext = {
    config: { diagnostics: { enabled: true, otel } },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    stateDir: "/tmp/openclaw-diagnostics-otel-test",
    internalDiagnostics,
  };
  exporterHealthReports.set(ctx, reports);
  return ctx;
}

export function getReportedExporterHealth(
  ctx: OpenClawPluginServiceContext,
): ReportedExporterHealth[] {
  return exporterHealthReports.get(ctx) ?? [];
}

export async function startOtelService({
  endpoint = OTEL_TEST_ENDPOINT,
  configure,
  ...flags
}: StartOtelServiceOptions = {}): Promise<StartedService> {
  const service = createDiagnosticsOtelService();
  const ctx = createOtelContext(endpoint, flags);
  configure?.(ctx);
  await service.start(ctx);
  const started = { service, ctx };
  startedServices.add(started);
  return started;
}

export async function startOtelServiceWithHostUsage(
  configure?: StartOtelServiceOptions["configure"],
) {
  const onEvent =
    vi.fn<NonNullable<OpenClawPluginServiceContext["internalDiagnostics"]>["onEvent"]>();
  const started = await startOtelService({
    traces: true,
    configure: (ctx) => {
      configure?.(ctx);
      onEvent.mockImplementation(ctx.internalDiagnostics!.onEvent);
      ctx.internalDiagnostics!.onEvent = onEvent;
    },
  });
  const listener = onEvent.mock.calls[0]?.[0];
  if (!listener) {
    throw new Error("expected OTel service to register a diagnostics listener");
  }
  return {
    ...started,
    emitHostPostgres(
      this: void,
      event: Extract<
        Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[0],
        { type: "worker.request" | "diagnostic.phase.completed" }
      >,
      data: OtelDiagnosticEventPrivateData &
        Required<Pick<OtelDiagnosticEventPrivateData, "postgres">>,
    ) {
      listener({ ...event, seq: 1, ts: Date.now() }, { trusted: true }, data);
    },
    emitHostPluginUsage(event: ModelUsageEventInput, hostPluginId: string) {
      listener({ ...event, seq: 1, ts: Date.now() }, { trusted: true, internal: true }, {
        hostPluginId,
      } as Parameters<typeof listener>[2] & {
        hostPluginId: string;
      });
    },
  };
}

export async function stopStartedOtelServices() {
  const services = [...startedServices];
  startedServices.clear();
  await Promise.all(services.map(({ service, ctx }) => Promise.resolve(service.stop?.(ctx))));
}

export async function startOtlpReceiver(statusForRequest = (_count: number) => 200) {
  const requests: Array<
    Pick<IncomingMessage, "headers" | "method"> & {
      contentType: string | undefined;
      url: string;
    }
  > = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests.push({
        contentType: request.headers["content-type"],
        headers: request.headers,
        method: request.method,
        url: request.url ?? "",
      });
      const status = statusForRequest(requests.length);
      response.writeHead(status, {
        "content-type": "application/x-protobuf",
        ...(status === 503 ? { "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT" } : {}),
      });
      response.end();
    });
  });
  const port = await listenOnLoopback(server);
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      });
    },
  };
}

export function createTestTrace(spanId: string, parentSpanId?: string): DiagnosticTraceContext {
  return {
    traceId: TRACE_ID,
    spanId,
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    traceFlags: "01",
  };
}

type OtelGlobals = {
  context?: Parameters<typeof context.setGlobalContextManager>[0];
  diag?: Parameters<typeof diag.setLogger>[0];
  metrics?: Parameters<typeof otelMetrics.setGlobalMeterProvider>[0];
  propagation?: Parameters<typeof propagation.setGlobalPropagator>[0];
  trace?: Parameters<typeof trace.setGlobalTracerProvider>[0];
};

export const registeredOtelGlobals = (): OtelGlobals | undefined =>
  (globalThis as unknown as Record<symbol, OtelGlobals | undefined>)[
    Symbol.for("opentelemetry.js.api.1")
  ];

export const registeredOtelLogs = (): unknown =>
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("io.opentelemetry.js.api.logs")];

export function clearOtelGlobals() {
  context.disable();
  otelLogs.disable();
  otelMetrics.disable();
  propagation.disable();
  trace.disable();
}

export function snapshotOtelEnv(keys: readonly string[]) {
  const original = keys.map((key) => [key, process.env[key]] as const);
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

export type MetricArgs = [
  name: string,
  value: number,
  attributes: unknown,
  position?: "first" | "last",
  omittedText?: string[],
];
export type MetricExpectation = [kind: "counter" | "histogram", ...MetricArgs];
export const counter = (...args: MetricArgs): MetricExpectation => ["counter", ...args];
export const histogram = (...args: MetricArgs): MetricExpectation => ["histogram", ...args];

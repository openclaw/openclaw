import {
  createNoopMeter,
  diag,
  metrics,
  ROOT_CONTEXT,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import * as otelCore from "@opentelemetry/core";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import * as resources from "@opentelemetry/resources";
import type { LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_NAMESPACE,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import { asFiniteNumberInRange } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawPluginService, PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import { registerUnhandledRejectionHandler } from "openclaw/plugin-sdk/runtime-env";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { cronJobSpanAttributes } from "./service-attributes.js";
import { hasPreloadedOtelSdk } from "./service-content-normalization.js";
import type { ControlUiTelemetryRelay } from "./service-control-ui-relay.js";
import { createDiagnosticsEventHandler, type DiagnosticHandlers } from "./service-events.js";
import {
  createExporterHealthEventEmitter,
  createPublicExporterHealthEventEmitter,
  observeOtlpExporterHealth,
  type ExporterHealthUpdate,
  type PublicExporterHealthUpdate,
} from "./service-exporter-health.js";
import {
  errorCategory,
  findOtlpExporterError,
  formatError,
  readErrorCode,
  resolveOtelHttpAgentOptions,
  resolveSignalOtelUrl,
} from "./service-exporter.js";
import { createDiagnosticsLogExporter } from "./service-logs.js";
import { createDiagnosticsMetrics } from "./service-metrics.js";
import { registerOwnedSdkRuntime } from "./service-propagation.js";
import { createAuditHealthRecorder } from "./service-recorders-audit.js";
import { createHarnessRecorders } from "./service-recorders-harness.js";
import { createModelRecorders } from "./service-recorders-model.js";
import { createOperationsRecorders, prepareRpcDispatch } from "./service-recorders-operations.js";
import { createToolAndSystemRecorders } from "./service-recorders-tools.js";
import { createUsageRecorders } from "./service-recorders-usage.js";
import { createRpcDispatchSpans } from "./service-rpc-dispatch-spans.js";
import { contextForTraceContext } from "./service-trace-context.js";
import { resolveTraceOptions } from "./service-trace-options.js";
import { createDiagnosticsTraceRuntime } from "./service-traces.js";
import type { OtelLogsExporter, TelemetryExporterDiagnosticEvent } from "./service-types.js";

const mcpMethods = new Set([
  "initialize",
  "server/discover",
  "subscriptions/listen",
  "ping",
  "tools/list",
  "tools/call",
  "tasks/list",
  "tasks/get",
  "tasks/result",
  "tasks/cancel",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
]);

function mcpName(value: string) {
  return /^[a-zA-Z0-9_.-]{1,128}$/.test(value) ? value : "_OTHER";
}

const OTLP_HTTP_PROTOBUF_PROTOCOL = "http/protobuf";
const DEFAULT_SERVICE_NAME = "openclaw";
const OTEL_EXPORTER_OTLP_ENDPOINT_ENV = "OTEL_EXPORTER_OTLP_ENDPOINT";
const OTEL_EXPORTER_OTLP_PROTOCOL_ENV = "OTEL_EXPORTER_OTLP_PROTOCOL";
const RESOURCE_DETECTORS = [
  ["host", resources.hostDetector],
  ["os", resources.osDetector],
  ["serviceinstance", resources.serviceInstanceIdDetector],
  ["process", resources.processDetector],
  ["env", resources.envDetector],
] as const;
type ExporterRouteState = Pick<ExporterHealthUpdate, "signal" | "status" | "transport">;
type ExporterHealthReporter = {
  reportExporterHealth?: (update: Omit<ExporterHealthUpdate, "exporter">) => void;
};
type PublicExporterEvent = Omit<TelemetryExporterDiagnosticEvent, "type" | "seq" | "ts">;

function isOtelSdkDisabled(logger: { warn(message: string): void }): boolean {
  const value = process.env.OTEL_SDK_DISABLED?.trim().toLowerCase();
  if (!value || value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  logger.warn(
    "diagnostics-otel: invalid OTEL_SDK_DISABLED value; expected true or false, using false",
  );
  return false;
}

function readPositiveOtelNumber(name: string, fallback: number): number {
  const value = otelCore.getNumberFromEnv(name);
  if (value !== undefined && value <= 0) {
    diag.warn(`${name} (${value}) is invalid, expected number greater than 0, using default.`);
    return fallback;
  }
  return value ?? fallback;
}

function resolveResourceDetectors(): resources.ResourceDetector[] {
  const names = otelCore.getStringListFromEnv("OTEL_NODE_RESOURCE_DETECTORS");
  if (names === undefined) {
    return [resources.envDetector, resources.processDetector, resources.hostDetector];
  }
  if (names.includes("all")) {
    return RESOURCE_DETECTORS.map(([, detector]) => detector);
  }
  if (names.includes("none")) {
    return [];
  }
  return names.flatMap((name) => {
    const detector = RESOURCE_DETECTORS.find(([candidate]) => candidate === name)?.[1];
    if (!detector) {
      diag.warn(
        `Invalid resource detector "${name}" specified in the environment variable OTEL_NODE_RESOURCE_DETECTORS`,
      );
    }
    return detector ? [detector] : [];
  });
}

const CONTROL_UI_RESOURCE_KEYS = new Set([
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_VERSION,
  ATTR_SERVICE_NAMESPACE,
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  "host.name",
  "process.pid",
]);

function controlUiResource(traceResource: resources.Resource, serviceName: string) {
  const attributes: Record<string, string | number> = {
    [ATTR_SERVICE_NAME]: `${serviceName}-control-ui`,
  };
  for (const [key, value] of traceResource.getRawAttributes()) {
    if (
      CONTROL_UI_RESOURCE_KEYS.has(key) &&
      (typeof value === "string" || typeof value === "number")
    ) {
      attributes[key] ??= value;
    }
  }
  return resources.resourceFromAttributes(attributes);
}

function createStartupRollbackError(startupError: unknown, cleanupError: unknown) {
  return new AggregateError(
    [startupError, cleanupError],
    "diagnostics-otel startup failed and rollback cleanup failed",
    { cause: startupError },
  );
}

function publicExporterEventForHealth(event: PublicExporterHealthUpdate): PublicExporterEvent {
  const base = {
    exporter: event.exporter,
    signal: event.signal,
  };
  if (event.status === "started") {
    return { ...base, status: "started", reason: "configured" };
  }
  if (event.status === "dropped") {
    return { ...base, status: "dropped" };
  }
  const reason = event.reason === "export_failed" ? "emit_failed" : event.reason;
  return {
    ...base,
    status: "failure",
    ...(reason && reason !== "default_endpoint" ? { reason } : {}),
    ...(event.errorCategory ? { errorCategory: event.errorCategory } : {}),
  };
}

type DiagnosticsOtelState = {
  traceProvider?: TracerProvider;
  meterProvider?: MeterProvider;
  logProvider?: LoggerProvider | null;
  unsubscribe?: (() => void) | null;
  unregisterTracePropagationBridge?: (() => void) | null;
  stopActiveTrustedSpans?: (() => void) | null;
  unregisterOwnedSdkRuntime?: (() => void) | null;
  unregisterUnhandledRejectionHandler?: (() => void) | null;
  retireExporterRoutes?: (preserveFailures?: boolean) => void;
};

export function createDiagnosticsOtelService(
  controlUiRelay?: ControlUiTelemetryRelay,
  serviceVersion?: string,
): OpenClawPluginService {
  let state: DiagnosticsOtelState = {};
  let preserveExporterRoutesOnNextStop = false;

  const stopStarted = async (
    logger: Pick<PluginLogger, "warn">,
    options?: { preserveExporterRoutes?: boolean },
  ) => {
    const current = state;
    controlUiRelay?.bind(undefined);
    state = options?.preserveExporterRoutes
      ? { retireExporterRoutes: current.retireExporterRoutes }
      : {};

    const settle = async (...stops: Array<(() => void | Promise<void>) | null | undefined>) =>
      (
        await Promise.allSettled(stops.map((stop) => Promise.resolve().then(() => stop?.())))
      ).flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    const failures = await settle(
      current.unregisterTracePropagationBridge,
      current.unsubscribe,
      current.stopActiveTrustedSpans,
      current.unregisterOwnedSdkRuntime,
    );
    const shutdownMs = resolveTimeoutMs("plugin.diagnostics-otel.provider-shutdown", 3_000);
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(() => {
        logger.warn(
          `diagnostics-otel: stopped waiting for the collector after ${shutdownMs}ms; unsent telemetry may be lost`,
        );
        resolve();
      }, shutdownMs);
      deadlineTimer.unref?.();
    });
    const providerFailures = await settle(
      ...[current.logProvider, current.traceProvider, current.meterProvider].map(
        (provider) => provider && (() => Promise.race([provider.shutdown(), deadline])),
      ),
    );
    clearTimeout(deadlineTimer);
    failures.push(...providerFailures);
    if (!options?.preserveExporterRoutes) {
      current.retireExporterRoutes?.(providerFailures.length > 0);
    }
    if (providerFailures.length > 0) {
      state.retireExporterRoutes = current.retireExporterRoutes;
    }
    failures.push(...(await settle(current.unregisterUnhandledRejectionHandler)));

    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `diagnostics-otel shutdown failed: ${failures.join("; ")}`,
      );
    }
  };

  return {
    id: "diagnostics-otel",
    reload: { configPrefixes: ["diagnostics.otel", "diagnostics.enabled"] },
    async start(ctx) {
      preserveExporterRoutesOnNextStop = false;
      await stopStarted(ctx.logger);
      const active = state;

      const cfg = ctx.config.diagnostics;
      const otel = cfg?.otel;
      if (!cfg || cfg.enabled === false || !otel?.enabled) {
        return;
      }

      const sdkDisabled = isOtelSdkDisabled(ctx.logger);
      const sdkPreloaded = hasPreloadedOtelSdk();
      if (!sdkPreloaded) {
        active.unregisterOwnedSdkRuntime = registerOwnedSdkRuntime((message) =>
          ctx.logger.warn(message),
        );
      }
      if (!sdkPreloaded && sdkDisabled) {
        return;
      }
      const exporterRoutes = new Map<string, ExporterRouteState>();
      const internalDiagnostics = ctx.internalDiagnostics;
      const exporterHealthReporter = internalDiagnostics as unknown as
        | ExporterHealthReporter
        | undefined;
      const emitPublicExporterEvent = createPublicExporterHealthEventEmitter((event) => {
        const publicEvent = publicExporterEventForHealth(event);
        try {
          internalDiagnostics?.emit({
            type: "telemetry.exporter",
            ...publicEvent,
          });
        } catch {}
      });
      const emitExporterEvent = createExporterHealthEventEmitter((event) => {
        const key = `${event.signal}\u0000${event.transport}`;
        if (event.status === "dropped") {
          exporterRoutes.delete(key);
        } else {
          exporterRoutes.set(key, {
            signal: event.signal,
            status: event.status,
            transport: event.transport,
          });
        }
        try {
          const { exporter: _exporter, ...update } = event;
          exporterHealthReporter?.reportExporterHealth?.(update);
        } catch {}
        emitPublicExporterEvent(event);
      });
      const tracesEnabled = otel.traces !== false;
      const metricsEnabled = otel.metrics !== false;
      const logsEnabled = otel.logs === true && !sdkDisabled;
      const logsExporter: OtelLogsExporter = otel.logsExporter ?? "otlp";
      const logsToOtlpRequested =
        logsEnabled && (logsExporter === "otlp" || logsExporter === "both");
      const logsToStdout = logsEnabled && (logsExporter === "stdout" || logsExporter === "both");
      const configuredSignals: TelemetryExporterDiagnosticEvent["signal"][] = [
        ...(tracesEnabled ? (["traces"] as const) : []),
        ...(metricsEnabled ? (["metrics"] as const) : []),
        ...(logsEnabled ? (["logs"] as const) : []),
      ];
      if (configuredSignals.length === 0) {
        return;
      }
      const subscribe = ctx.internalDiagnostics?.onEvent;
      if (!subscribe) {
        ctx.logger.error("diagnostics-otel: internal diagnostics capability unavailable");
        return;
      }

      active.retireExporterRoutes = (preserveFailures = false) => {
        for (const route of exporterRoutes.values()) {
          if (preserveFailures && route.status === "failure") {
            continue;
          }
          emitExporterEvent({
            exporter: "diagnostics-otel",
            signal: route.signal,
            transport: route.transport,
            status: "dropped",
          });
        }
      };
      const ownedOtlpSignals: TelemetryExporterDiagnosticEvent["signal"][] = [
        ...(!sdkPreloaded && tracesEnabled ? (["traces"] as const) : []),
        ...(!sdkPreloaded && metricsEnabled ? (["metrics"] as const) : []),
        ...(logsToOtlpRequested ? (["logs"] as const) : []),
      ];
      const supportedOtlpSignals = new Set<TelemetryExporterDiagnosticEvent["signal"]>();
      for (const signal of ownedOtlpSignals) {
        const protocol =
          otel.protocol ??
          readNonBlankString(process.env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_PROTOCOL`]) ??
          readNonBlankString(process.env[OTEL_EXPORTER_OTLP_PROTOCOL_ENV]) ??
          OTLP_HTTP_PROTOBUF_PROTOCOL;
        if (protocol === OTLP_HTTP_PROTOBUF_PROTOCOL) {
          supportedOtlpSignals.add(signal);
          continue;
        }
        emitExporterEvent({
          signal,
          exporter: "diagnostics-otel",
          transport: "otlp-http-protobuf",
          status: "failure",
          reason: "unsupported_protocol",
        });
        ctx.logger.warn(
          `diagnostics-otel: unsupported ${signal} protocol ${protocol}; OTLP export disabled`,
        );
      }
      const tracesToOtlp = !sdkPreloaded && tracesEnabled && supportedOtlpSignals.has("traces");
      const metricsToOtlp = !sdkPreloaded && metricsEnabled && supportedOtlpSignals.has("metrics");
      const logsToOtlp = logsToOtlpRequested && supportedOtlpSignals.has("logs");
      const tracesActive = sdkPreloaded ? tracesEnabled : tracesToOtlp;
      const metricsActive = sdkPreloaded ? metricsEnabled : metricsToOtlp;
      const logsActive = logsToStdout || logsToOtlp;
      if (!tracesActive && !metricsActive && !logsActive) {
        return;
      }

      const hasOwnedOtlpSignal = ownedOtlpSignals.length > 0;
      const sharedEnvEndpoint = hasOwnedOtlpSignal
        ? process.env[OTEL_EXPORTER_OTLP_ENDPOINT_ENV]
        : undefined;
      const endpoint = hasOwnedOtlpSignal
        ? normalizeOptionalString(otel.endpoint ?? sharedEnvEndpoint)
        : undefined;
      const headers = otel.headers ?? undefined;
      const serviceName =
        otel.serviceName?.trim() || process.env.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME;
      const sampleRate = asFiniteNumberInRange(otel.sampleRate, { min: 0, max: 1 });
      const { rootRatio, ...traceOptions } = resolveTraceOptions(sampleRate);
      const captureContent = otel.captureContent === true;

      const resource = resources.resourceFromAttributes({
        [ATTR_SERVICE_NAME]: serviceName,
      });

      const resolveSignal = (
        signal: TelemetryExporterDiagnosticEvent["signal"],
        enabled: boolean,
      ) => {
        if (!enabled) {
          return {};
        }
        const signalIdentifier = ({ logs: "LOGS", traces: "TRACES", metrics: "METRICS" } as const)[
          signal
        ];
        const url = resolveSignalOtelUrl({
          signalEndpoint: otel[`${signal}Endpoint`],
          signalEnvEndpoint: process.env[`OTEL_EXPORTER_OTLP_${signalIdentifier}_ENDPOINT`],
          sharedEnvEndpoint,
          endpoint,
          path: `v1/${signal}`,
        });
        return {
          url,
          httpAgentOptions: resolveOtelHttpAgentOptions({ url, signalIdentifier }),
        };
      };
      const { url: logUrl, httpAgentOptions: logHttpAgentOptions } = resolveSignal(
        "logs",
        logsToOtlp,
      );
      const { url: traceUrl, httpAgentOptions: traceHttpAgentOptions } = resolveSignal(
        "traces",
        tracesToOtlp,
      );
      const { url: metricUrl, httpAgentOptions: metricHttpAgentOptions } = resolveSignal(
        "metrics",
        metricsToOtlp,
      );
      let spanProcessor: BatchSpanProcessor | undefined;
      let traceResource = resource;
      if (tracesToOtlp || metricsToOtlp) {
        try {
          const detectedResource = resources
            .detectResources({
              detectors: resolveResourceDetectors(),
            })
            .merge(resource);
          const sdkMetricsEnabled = otelCore.getBooleanFromEnv(
            "OTEL_NODE_EXPERIMENTAL_SDK_METRICS",
          );
          const metricExporter = metricsToOtlp
            ? observeOtlpExporterHealth(
                new OTLPMetricExporter({
                  ...(metricUrl ? { url: metricUrl } : {}),
                  ...(headers ? { headers } : {}),
                  ...(metricHttpAgentOptions ? { httpAgentOptions: metricHttpAgentOptions } : {}),
                }),
                { emitExporterEvent, signal: "metrics", logger: ctx.logger, url: metricUrl },
              )
            : undefined;
          const metricInterval =
            typeof otel.flushIntervalMs === "number"
              ? Math.max(1000, otel.flushIntervalMs)
              : readPositiveOtelNumber("OTEL_METRIC_EXPORT_INTERVAL", 60_000);
          let metricTimeout = readPositiveOtelNumber("OTEL_METRIC_EXPORT_TIMEOUT", 30_000);
          if (metricTimeout > metricInterval) {
            diag.warn(
              `OTEL_METRIC_EXPORT_TIMEOUT (${metricTimeout}) is greater than the active metric export interval (${metricInterval}). Clamping timeout to interval value.`,
            );
            metricTimeout = metricInterval;
          }
          const metricReader = metricExporter
            ? new PeriodicExportingMetricReader({
                exporter: metricExporter,
                exportIntervalMillis: metricInterval,
                exportTimeoutMillis: metricTimeout,
              })
            : undefined;
          if (metricReader) {
            active.meterProvider = new MeterProvider({
              resource: detectedResource,
              readers: [metricReader],
              sdkMetricsEnabled,
            });
          }
          const traceExporter = tracesToOtlp
            ? observeOtlpExporterHealth(
                new OTLPTraceExporter({
                  ...(traceUrl ? { url: traceUrl } : {}),
                  ...(headers ? { headers } : {}),
                  ...(traceHttpAgentOptions ? { httpAgentOptions: traceHttpAgentOptions } : {}),
                }),
                { emitExporterEvent, signal: "traces", logger: ctx.logger, url: traceUrl },
              )
            : undefined;
          if (traceExporter) {
            const identity = internalDiagnostics?.getRuntimeIdentity?.();
            traceResource = resources
              .resourceFromAttributes({
                [ATTR_SERVICE_INSTANCE_ID]: identity?.processInstanceId,
                [ATTR_SERVICE_VERSION]: serviceVersion,
              })
              .merge(detectedResource);
            const maxQueueSize = readPositiveOtelNumber("OTEL_BSP_MAX_QUEUE_SIZE", 2048);
            spanProcessor = new BatchSpanProcessor({
              exporter: traceExporter,
              maxQueueSize,
              maxExportBatchSize: Math.min(
                readPositiveOtelNumber("OTEL_BSP_MAX_EXPORT_BATCH_SIZE", 512),
                maxQueueSize,
              ),
              scheduledDelayMillis:
                typeof otel.flushIntervalMs === "number"
                  ? Math.max(1000, otel.flushIntervalMs)
                  : readPositiveOtelNumber("OTEL_BSP_SCHEDULE_DELAY", 5000),
              exportTimeoutMillis: readPositiveOtelNumber("OTEL_BSP_EXPORT_TIMEOUT", 30_000),
              ...(sdkMetricsEnabled && active.meterProvider
                ? { selfObsMeterProvider: active.meterProvider }
                : {}),
            });
            active.traceProvider = new TracerProvider({
              resource: traceResource,
              spanProcessors: [spanProcessor],
              ...traceOptions,
              ...(sdkMetricsEnabled && active.meterProvider
                ? { meterProvider: active.meterProvider }
                : {}),
            });
          }
        } catch (err) {
          for (const [signal, url] of [
            ...(tracesToOtlp ? ([["traces", traceUrl]] as const) : []),
            ...(metricsToOtlp ? ([["metrics", metricUrl]] as const) : []),
          ]) {
            emitExporterEvent({
              exporter: "diagnostics-otel",
              signal,
              transport: "otlp-http-protobuf",
              endpointMode: url ? "configured" : "default_endpoint",
              status: "failure",
              reason: "start_failed",
              errorCategory: errorCategory(err),
            });
          }
          ctx.logger.error(`diagnostics-otel: failed to start SDK: ${formatError(err)}`);
          preserveExporterRoutesOnNextStop = true;
          try {
            await stopStarted(ctx.logger, { preserveExporterRoutes: true });
          } catch (cleanupError) {
            ctx.logger.error(
              `diagnostics-otel: SDK startup rollback cleanup failed: ${formatError(cleanupError)}`,
            );
            throw createStartupRollbackError(err, cleanupError);
          }
          throw err;
        }
      } else if (sdkPreloaded && (tracesEnabled || metricsEnabled)) {
        ctx.logger.info("diagnostics-otel: using preloaded OpenTelemetry SDK");
      }

      const meter = !metricsActive
        ? createNoopMeter()
        : active.meterProvider
          ? active.meterProvider.getMeter("openclaw")
          : metrics.getMeter("openclaw");
      const tracer = active.traceProvider
        ? active.traceProvider.getTracer("openclaw")
        : trace.getTracer("openclaw");
      const dispatchSpans = createRpcDispatchSpans();
      const diagnosticsTrace = createDiagnosticsTraceRuntime(tracer, {
        dispatchSpans,
        captureContent,
        sdkPreloaded,
      });
      const mcpTaskParents = new WeakMap<object, SpanContext>();
      const diagnosticMetrics = createDiagnosticsMetrics(meter, otel.metricNamePrefix);

      const diagnosticsLogs = createDiagnosticsLogExporter({
        captureContent,
        emitExporterEvent,
        flushIntervalMs: otel.flushIntervalMs,
        headers,
        logger: ctx.logger,
        logsToOtlp,
        logsToStdout,
        logHttpAgentOptions,
        logUrl,
        resource,
        serviceName,
      });
      active.logProvider = diagnosticsLogs.logProvider;
      if (otel.controlUi === true && spanProcessor && rootRatio > 0) {
        // Browser spans reuse this exporter pipeline; an external preloaded SDK owns no processor here.
        // A sampler that starts no traces leaves the relay off, so browsers stop tracing too.
        const processor = spanProcessor;
        const controlUiLogger = diagnosticsLogs.logProvider?.getLogger("openclaw-control-ui");
        controlUiRelay?.bind({
          resource: controlUiResource(traceResource, serviceName),
          captureContent,
          exportSpan: (span) => processor.onEnd(span),
          ...(controlUiLogger ? { emitLog: (record) => controlUiLogger.emit(record) } : {}),
        });
      }

      const recorderRuntime = {
        ...diagnosticMetrics,
        ...diagnosticsTrace,
        captureContent,
        captureModelServerAddress: otel.captureModelServerAddress === true,
        tracesEnabled: tracesActive,
      };
      const recordLogEvent = diagnosticsLogs.recordLogEvent;
      active.stopActiveTrustedSpans = () => {
        dispatchSpans.endAll(Date.now());
        diagnosticsTrace.stopActiveTrustedSpans();
      };
      const recorders = {
        ...createUsageRecorders(recorderRuntime),
        ...createOperationsRecorders(
          recorderRuntime,
          dispatchSpans,
          Boolean(ctx.internalDiagnostics?.registerTracePropagationBridge),
        ),
        ...createHarnessRecorders(recorderRuntime),
        ...createModelRecorders(recorderRuntime),
        ...createToolAndSystemRecorders(recorderRuntime, dispatchSpans),
        "log.record": (evt, metadata) => recordLogEvent?.(evt, metadata),
        "security.event": (evt, metadata) => recordLogEvent?.(evt, metadata),
      } satisfies DiagnosticHandlers;

      active.unsubscribe = subscribe(
        createDiagnosticsEventHandler({
          logger: ctx.logger,
          recorders,
        }),
        metricsActive
          ? tracesActive
            ? {}
            : {
                exclude: ["diagnostic.phase.completed", "worker.request"],
                includePromptStats: false,
                includeOutputTiming: false,
              }
          : tracesActive
            ? {
                exclude: [
                  "gateway.event_loop.sample",
                  "diagnostic.gc",
                  "gateway.ws.event",
                  "gateway.ws.connections",
                  "sessions.list.retention",
                  "sessions.projection.retention",
                  "sessions.event.retention",
                  "sessions.event.rows.reset",
                ],
              }
            : { include: ["log.record", "security.event"] },
        metricsActive ? { onAuditHealth: createAuditHealthRecorder(recorderRuntime) } : undefined,
      );
      const registerBridge = ctx.internalDiagnostics?.registerTracePropagationBridge;
      if (tracesActive && registerBridge) {
        const startBackgroundCompletion: NonNullable<
          Parameters<typeof registerBridge>[0]["startBackgroundCompletion"]
        > = (context, purpose, dispatch) => {
          const { spanId } = context;
          if (!spanId) {
            return undefined;
          }
          const name = {
            "session-observer": "openclaw.session_observer.run",
            "session-activity-summary": "openclaw.session_observer.run",
            "conversation-label": "openclaw.conversation_label.run",
            "skill-diet": "openclaw.skill_diet.run",
            "skill-workshop-review": "openclaw.skill_workshop_review.run",
          }[purpose];
          const span = diagnosticsTrace.spanWithDuration(
            name,
            {
              "openclaw.purpose": purpose,
              ...(purpose === "skill-workshop-review" || purpose === "skill-diet"
                ? { "openclaw.trigger": purpose }
                : {}),
            },
            undefined,
            { parentContext: dispatchSpans.parentContext(dispatch) ?? ROOT_CONTEXT },
          );
          diagnosticsTrace.activeTrustedSpans.set(spanId, span);
          if (purpose === "skill-workshop-review") {
            diagnosticsTrace.trackReview(span, context);
          }
          return (failed) => {
            if (diagnosticsTrace.activeTrustedSpans.get(spanId) !== span) {
              return;
            }
            if (failed) {
              span.setStatus({ code: SpanStatusCode.ERROR });
            }
            diagnosticsTrace.completeTrackedLifecycleSpan(context, span, Date.now());
          };
        };
        active.unregisterTracePropagationBridge =
          registerBridge({
            resolveTurnContext: diagnosticsTrace.resolveTurnContext,
            startSessionObserver: startBackgroundCompletion,
            startBackgroundCompletion,
            postgresTraceComment: otel.postgresTraceComment === true,
            startCronRun(context, startedAtMs, job) {
              const { spanId } = context;
              if (!spanId) {
                return undefined;
              }
              const span = diagnosticsTrace.spanWithDuration(
                "openclaw.cron.run",
                cronJobSpanAttributes(job),
                undefined,
                { parentContext: ROOT_CONTEXT, startTimeMs: startedAtMs },
              );
              diagnosticsTrace.activeTrustedSpans.set(spanId, span);
              diagnosticsTrace.cronRunContexts.set(context, span.spanContext());
              return (outcome) => {
                if (diagnosticsTrace.activeTrustedSpans.get(spanId) !== span) {
                  return;
                }
                span.setAttribute("openclaw.outcome", outcome);
                if (outcome === "failed") {
                  span.setAttribute("error.type", "_OTHER");
                  span.setStatus({ code: SpanStatusCode.ERROR });
                }
                diagnosticsTrace.completeTrackedLifecycleSpan(context, span, Date.now());
              };
            },
            recordCronFailure(context, startedAtMs, durationMs, kind, jobId) {
              const span = diagnosticsTrace.spanWithDuration(
                kind === "check" ? "openclaw.cron.check" : "openclaw.cron.run",
                { ...cronJobSpanAttributes({ id: jobId }), "error.type": "_OTHER" },
                undefined,
                {
                  parentContext: context.parentSpanId
                    ? contextForTraceContext({ ...context, spanId: context.parentSpanId }, "local")
                    : ROOT_CONTEXT,
                  startTimeMs: startedAtMs,
                },
              );
              span.setStatus({ code: SpanStatusCode.ERROR });
              diagnosticsTrace.completeTrackedLifecycleSpan(
                context,
                span,
                startedAtMs + durationMs,
              );
            },
            startGatewayHttpSpan: diagnosticsTrace.startGatewayHttpSpan,
            shouldPrepareEvent(event) {
              return (
                event.type === "model.call.started" ||
                event.type === "tool.execution.started" ||
                (event.type === "gateway.rpc" && event.phase === "received")
              );
            },
            prepareEvent(event, metadata) {
              if (event.type === "gateway.rpc" && event.phase === "received") {
                prepareRpcDispatch(recorderRuntime, dispatchSpans, event, metadata);
              } else if (event.type === "model.call.started") {
                recorders["model.call.started"](event, metadata);
              } else if (event.type === "tool.execution.started") {
                recorders["tool.execution.started"](event, metadata);
              }
            },
            startMcpRequest(child, request, owner) {
              const id = child.spanId;
              const parent =
                mcpTaskParents.get(owner) ??
                diagnosticsTrace.exportedSpanContextForDiagnosticTraceContext(owner);
              if (!id || !parent) {
                return undefined;
              }
              if (request.method === "tools/call") {
                mcpTaskParents.set(owner, parent);
              }
              const method = mcpMethods.has(request.method) ? request.method : "_OTHER";
              const span = diagnosticsTrace.spanWithDuration(
                method,
                {
                  "mcp.method.name": method,
                  "openclaw.mcp.server": /^[\p{L}\p{N} _.-]{1,128}$/u.test(request.serverName)
                    ? request.serverName
                    : "_OTHER",
                  "openclaw.mcp.transport": request.transport,
                  "network.transport": request.transport === "stdio" ? "pipe" : "tcp",
                  ...(request.toolName
                    ? {
                        "gen_ai.operation.name": "execute_tool",
                        "gen_ai.tool.name": mcpName(request.toolName),
                      }
                    : {}),
                },
                undefined,
                {
                  kind: SpanKind.CLIENT,
                  parentContext: trace.setSpanContext(ROOT_CONTEXT, parent),
                },
              );
              diagnosticsTrace.activeTrustedSpans.set(id, span);
              return (failure) => {
                if (!diagnosticsTrace.activeTrustedSpans.delete(id)) {
                  return;
                }
                span.setAttributes({
                  "openclaw.outcome":
                    failure?.type === "cancelled" ? "cancelled" : failure ? "error" : "success",
                  ...(failure ? { "error.type": failure.type } : {}),
                  ...(failure?.rpcCode ? { "rpc.status_code": failure.rpcCode } : {}),
                });
                if (failure) {
                  span.setStatus({ code: SpanStatusCode.ERROR });
                }
                span.end();
              };
            },
            resolveTraceContext(traceContext, purpose) {
              const dispatch =
                purpose === "postgres" || purpose === "node"
                  ? dispatchSpans.liveContext(traceContext)
                  : undefined;
              const retained =
                purpose === "postgres" && !dispatch
                  ? dispatchSpans.parentContext(traceContext)
                  : undefined;
              const spanContext =
                (dispatch && trace.getSpanContext(dispatch)) ??
                diagnosticsTrace.exportedSpanContextForDiagnosticTraceContext(traceContext) ??
                (retained && trace.getSpanContext(retained)) ??
                (purpose === "postgres" && !traceContext.httpRequest && traceContext.parentSpanId
                  ? diagnosticsTrace.exportedSpanContextForDiagnosticTraceContext(
                      traceContext,
                      "parent",
                    )
                  : undefined);
              return spanContext
                ? {
                    traceId: spanContext.traceId,
                    spanId: spanContext.spanId,
                    traceFlags: spanContext.traceFlags.toString(16).padStart(2, "0"),
                    ...(purpose === "mcp"
                      ? { traceState: spanContext.traceState?.serialize() }
                      : {}),
                    exportEligible:
                      (spanProcessor !== undefined ||
                        (purpose === "restart" && sdkPreloaded && !sdkDisabled)) &&
                      traceContext.spanId !== undefined &&
                      diagnosticsTrace
                        .activeExportedSpan(traceContext.spanId, traceContext.httpRequest)
                        ?.isRecording() === true,
                  }
                : undefined;
            },
          }) ?? null;
      }

      if (hasOwnedOtlpSignal || (sdkPreloaded && !sdkDisabled)) {
        active.unregisterUnhandledRejectionHandler = registerUnhandledRejectionHandler((reason) => {
          const otlpError = findOtlpExporterError(reason);
          if (!otlpError) {
            return false;
          }
          const code = readErrorCode(otlpError) ?? "unknown";
          ctx.logger.warn(
            `diagnostics-otel: suppressed OTLP exporter unhandled rejection (code=${String(code)})`,
          );
          return true;
        });
      }

      const emitStarted = (
        signal: TelemetryExporterDiagnosticEvent["signal"],
        transport: ExporterHealthUpdate["transport"],
        endpointMode?: ExporterHealthUpdate["endpointMode"],
      ) => {
        emitExporterEvent({
          exporter: "diagnostics-otel",
          signal,
          transport,
          ...(endpointMode ? { endpointMode } : {}),
          status: "started",
          reason: endpointMode ?? "configured",
        });
      };
      if (sdkPreloaded && tracesEnabled) {
        emitStarted("traces", "external-sdk");
      } else if (tracesToOtlp) {
        emitStarted("traces", "otlp-http-protobuf", traceUrl ? "configured" : "default_endpoint");
      }
      if (sdkPreloaded && metricsEnabled) {
        emitStarted("metrics", "external-sdk");
      } else if (metricsToOtlp) {
        emitStarted("metrics", "otlp-http-protobuf", metricUrl ? "configured" : "default_endpoint");
      }
      if (logsToOtlp) {
        emitStarted("logs", "otlp-http-protobuf", logUrl ? "configured" : "default_endpoint");
      }
      if (logsToStdout) {
        emitStarted("logs", "stdout");
      }

      if (logsActive) {
        const label =
          logsToOtlp && logsToStdout
            ? "OTLP/Protobuf + stdout JSONL"
            : logsToStdout
              ? "stdout JSONL"
              : "OTLP/Protobuf";
        ctx.logger.info(`diagnostics-otel: logs exporter enabled (${label})`);
      }
    },
    async stop(ctx) {
      const preserveExporterRoutes = preserveExporterRoutesOnNextStop;
      preserveExporterRoutesOnNextStop = false;
      await stopStarted(
        ctx.logger,
        preserveExporterRoutes ? { preserveExporterRoutes: true } : undefined,
      );
    },
  } satisfies OpenClawPluginService;
}

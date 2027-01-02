import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { errorCategory, readErrorCode } from "./service-exporter.js";

const EXPORT_FAILURE_SUMMARY_INTERVAL_MS = 5 * 60_000;
export const OTLP_HEALTH_LOG_PREFIX = "diagnostics-otel: OTLP ";

export type ExportHealthLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

function summarizeExportError(err: unknown): string {
  const code = readErrorCode(err);
  if (typeof code === "number" || (typeof code === "string" && /^E[A-Z0-9_]{1,31}$/u.test(code))) {
    return `code=${code}`;
  }
  return errorCategory(err);
}

function formatExportTarget(url: string | undefined): string {
  if (!url) {
    return "the default OTLP endpoint";
  }
  const parsed = URL.parse(url);
  return parsed?.protocol === "http:" || parsed?.protocol === "https:"
    ? parsed.origin
    : "the configured OTLP endpoint";
}

type ObservableOtlpExporter = {
  export(items: unknown, resultCallback: (result: ExportResult) => void): void;
  shutdown(): Promise<void>;
};

type ExporterHealthReason =
  | "configured"
  | "default_endpoint"
  | "emit_failed"
  | "export_failed"
  | "handler_failed"
  | "queue_full"
  | "shutdown_failed"
  | "start_failed"
  | "unsupported_protocol";

export type ExporterHealthUpdate = {
  exporter: string;
  signal: "traces" | "metrics" | "logs";
  transport: "otlp-http-protobuf" | "stdout" | "external-sdk";
  endpointMode?: "configured" | "default_endpoint";
  status: "started" | "failure" | "recovered" | "dropped";
  reason?: ExporterHealthReason;
  errorCategory?: string;
};

type FailureReason = ExporterHealthReason | "unspecified";
export type PublicExporterHealthUpdate = Omit<ExporterHealthUpdate, "status"> & {
  status: Exclude<ExporterHealthUpdate["status"], "recovered">;
};
type PublicSignalState = {
  routes: Set<ExporterHealthUpdate["transport"]>;
  started: boolean;
  routeFailures: Map<ExporterHealthUpdate["transport"], string>;
};

function publicFailureKey(event: ExporterHealthUpdate): string {
  return `${event.reason ?? "unspecified"}\u0000${event.errorCategory ?? "unknown"}`;
}

export function createExporterHealthEventEmitter(publish: (event: ExporterHealthUpdate) => void) {
  const failures = new Map<string, Map<FailureReason, ExporterHealthUpdate>>();
  return (event: ExporterHealthUpdate) => {
    const key = `${event.exporter}\u0000${event.signal}\u0000${event.transport}`;
    if (event.status === "started" || event.status === "dropped") {
      failures.delete(key);
      publish(event);
      return;
    }
    const reason = event.reason ?? "unspecified";
    if (event.status === "failure") {
      const active = failures.get(key) ?? new Map<FailureReason, ExporterHealthUpdate>();
      if (active.has(reason)) {
        return;
      }
      active.set(reason, event);
      failures.set(key, active);
      if (active.size === 1) {
        publish(event);
      }
      return;
    }
    const active = failures.get(key);
    const reported = active?.keys().next().value;
    if (!active?.delete(reason) || reported !== reason) {
      return;
    }
    const next = active.values().next().value;
    if (next) {
      publish(next);
      return;
    }
    failures.delete(key);
    publish(event);
  };
}

export function createPublicExporterHealthEventEmitter(
  publish: (event: PublicExporterHealthUpdate) => void,
) {
  const signals = new Map<string, PublicSignalState>();
  return (event: ExporterHealthUpdate) => {
    const signalKey = `${event.exporter}\u0000${event.signal}`;
    let state = signals.get(signalKey);
    if (!state) {
      if (event.status === "dropped") {
        return;
      }
      state = {
        routes: new Set(),
        started: false,
        routeFailures: new Map(),
      };
      signals.set(signalKey, state);
    }

    const routeKey = event.transport;
    if (event.status === "dropped") {
      const removed = state.routes.delete(routeKey);
      state.routeFailures.delete(routeKey);
      if (!removed || state.routes.size > 0) {
        return;
      }
      signals.delete(signalKey);
      publish({ ...event, status: "dropped" });
      return;
    }

    state.routes.add(routeKey);
    if (event.status === "started") {
      state.routeFailures.delete(routeKey);
      if (state.started) {
        return;
      }
      state.started = true;
      publish({ ...event, status: "started" });
      return;
    }
    if (event.status === "recovered") {
      state.routeFailures.delete(routeKey);
      return;
    }

    const failureKey = publicFailureKey(event);
    if (state.routeFailures.get(routeKey) === failureKey) {
      return;
    }
    const duplicate = [...state.routeFailures.entries()].some(
      ([transport, activeFailure]) => transport !== routeKey && activeFailure === failureKey,
    );
    state.routeFailures.set(routeKey, failureKey);
    if (!duplicate) {
      publish({ ...event, status: "failure" });
    }
  };
}

export function observeOtlpExporterHealth<TExporter extends ObservableOtlpExporter>(
  exporter: TExporter,
  params: {
    emitExporterEvent: (event: ExporterHealthUpdate) => void;
    signal: ExporterHealthUpdate["signal"];
    logger?: ExportHealthLogger;
    url?: string;
    now?: () => number;
  },
): TExporter {
  const exportItems = exporter.export.bind(exporter);
  const shutdown = exporter.shutdown.bind(exporter);
  const { logger } = params;
  const now = params.now ?? Date.now;
  const label = `${OTLP_HEALTH_LOG_PREFIX}${params.signal} export to ${formatExportTarget(params.url)}`;
  const summaryMinutes = Math.round(EXPORT_FAILURE_SUMMARY_INTERVAL_MS / 60_000);
  let succeededOnce = false;
  let failing = false;
  let failuresInOutage = 0;
  let failuresSinceSummary = 0;
  let lastSummaryAt = 0;

  const logOutcome = (succeeded: boolean, error?: unknown) => {
    if (!logger) {
      return;
    }
    try {
      if (succeeded) {
        const message = failing
          ? `${label} recovered after ${failuresInOutage} failed batch(es)`
          : !succeededOnce
            ? `${label} succeeded`
            : undefined;
        succeededOnce = true;
        failing = false;
        failuresInOutage = 0;
        failuresSinceSummary = 0;
        if (message) {
          logger.info(message);
        }
        return;
      }
      failuresInOutage += 1;
      const at = now();
      if (!failing) {
        failing = true;
        lastSummaryAt = at;
        failuresSinceSummary = 0;
        logger.warn(
          `${label} failed: ${summarizeExportError(error)}. ` +
            `Further failures are summarized every ${summaryMinutes}m until an export succeeds.`,
        );
        return;
      }
      failuresSinceSummary += 1;
      if (at - lastSummaryAt >= EXPORT_FAILURE_SUMMARY_INTERVAL_MS) {
        const failures = failuresSinceSummary;
        const seconds = Math.round((at - lastSummaryAt) / 1000);
        lastSummaryAt = at;
        failuresSinceSummary = 0;
        logger.warn(
          `${label} still failing: ` +
            `${failures} batch(es) failed in the last ${seconds}s, ` +
            `${failuresInOutage} since the first failure (last error: ${summarizeExportError(error)})`,
        );
      }
    } catch {}
  };

  const emit = (
    status: ExporterHealthUpdate["status"],
    reason: "export_failed" | "shutdown_failed",
    error?: unknown,
  ) => {
    params.emitExporterEvent({
      exporter: "diagnostics-otel",
      signal: params.signal,
      transport: "otlp-http-protobuf",
      status,
      reason,
      ...(error ? { errorCategory: errorCategory(error) } : {}),
    });
  };

  exporter.export = (items, resultCallback) => {
    let dependencyCallbackInvoked = false;
    try {
      exportItems(items, (result) => {
        dependencyCallbackInvoked = true;
        if (result.code === ExportResultCode.FAILED) {
          emit("failure", "export_failed", result.error);
          logOutcome(false, result.error);
        } else if (result.code === ExportResultCode.SUCCESS) {
          emit("recovered", "export_failed");
          logOutcome(true);
        }
        resultCallback(result);
      });
    } catch (error) {
      if (!dependencyCallbackInvoked) {
        emit("failure", "export_failed", error);
        logOutcome(false, error);
      }
      throw error;
    }
  };

  exporter.shutdown = async () => {
    try {
      await shutdown();
    } catch (error) {
      emit("failure", "shutdown_failed", error);
      throw error;
    }
  };

  return exporter;
}

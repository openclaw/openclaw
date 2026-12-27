import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../shared/async-work-scope.js";
import { getBoundLegacyPluginSdkResourceHost } from "./legacy-sdk-resource-host.js";

const log = createSubsystemLogger("plugins");

const ONE_SHOT_DIAGNOSTICS_SERVICE_IDS = new Set(["diagnostics-otel"]);
const ONE_SHOT_DIAGNOSTICS_DRAIN_TIMEOUT_MS = 5_000;
const ONE_SHOT_DIAGNOSTICS_FLUSH_TIMEOUT_MS = 10_000;

export type OneShotDiagnosticsHandle = {
  stop: () => Promise<void>;
};

function suppressOtelStdoutLogSink(config: OpenClawConfig): OpenClawConfig {
  const diagnostics = config.diagnostics;
  const otel = diagnostics?.otel;
  if (otel?.logs !== true || (otel.logsExporter !== "stdout" && otel.logsExporter !== "both")) {
    return config;
  }
  return {
    ...config,
    diagnostics: {
      ...diagnostics,
      otel: {
        ...otel,
        logs: otel.logsExporter === "both",
        logsExporter: "otlp",
      },
    },
  };
}

function isOtelExportConfigured(config: OpenClawConfig): boolean {
  const diagnostics = config.diagnostics;
  return Boolean(diagnostics && diagnostics.enabled !== false && diagnostics.otel?.enabled);
}

export async function startOneShotDiagnosticsExporters(params: {
  config: OpenClawConfig;
  suppressStdoutDiagnosticLogs?: boolean;
}): Promise<OneShotDiagnosticsHandle | null> {
  const config =
    params.suppressStdoutDiagnosticLogs === true
      ? suppressOtelStdoutLogSink(params.config)
      : params.config;
  if (!isOtelExportConfigured(config)) {
    return null;
  }
  const host = getBoundLegacyPluginSdkResourceHost();
  if (!host) {
    throw new Error("One-shot diagnostics requires a bound SDK host scheduler");
  }
  const scheduler = host.scheduler;
  const [{ acquirePluginRegistryForInspection }, { startPluginServices }] = await Promise.all([
    import("./loader.js"),
    import("./services.js"),
  ]);
  const acquired = await acquirePluginRegistryForInspection({
    config,
    onlyPluginIds: [...ONE_SHOT_DIAGNOSTICS_SERVICE_IDS],
    preferBuiltPluginArtifacts: true,
  });
  const work = new AsyncWorkScope();
  let servicesHandle: Awaited<ReturnType<typeof startPluginServices>> | undefined;
  let shutdown: { stopping: Promise<void>; released: Promise<void> } | undefined;
  const reportShutdownFailure = (error: unknown) => {
    for (const failure of error instanceof AggregateError ? error.errors : [error]) {
      log.warn(`one-shot diagnostics shutdown failed: ${String(failure)}`);
    }
  };
  const release = async () => {
    await work.drain();
    await acquired.release();
  };
  const stop = () => {
    const trackCaller = captureAsyncWorkTracker();
    if (!shutdown) {
      const stopping = work.track(async () => {
        try {
          const result = await servicesHandle?.stop();
          for (const failure of result?.errors ?? []) {
            reportShutdownFailure(failure);
          }
        } catch (error) {
          reportShutdownFailure(error);
        }
      });
      const released = stopping.then(release, release).catch(reportShutdownFailure);
      shutdown = { stopping, released };
    }
    const { stopping, released } = shutdown;
    void trackCaller(() => released).catch(reportShutdownFailure);
    return stopping;
  };
  try {
    const services = acquired.registry.services.filter((entry) =>
      ONE_SHOT_DIAGNOSTICS_SERVICE_IDS.has(entry.id),
    );
    if (services.length === 0) {
      log.warn(
        "diagnostics.otel is enabled but the diagnostics-otel plugin is not installed or not enabled; this run exports no telemetry.",
      );
      await release().catch(reportShutdownFailure);
      return null;
    }
    servicesHandle = await work.track(() =>
      startPluginServices({
        scheduler,
        registry: { ...acquired.registry, services },
        config,
        oneShotStopTimeouts: {
          eventDrainMs: resolveTimeoutMs(
            "plugins.one-shot-diagnostics-drain",
            ONE_SHOT_DIAGNOSTICS_DRAIN_TIMEOUT_MS,
          ),
          serviceStopMs: resolveTimeoutMs(
            "plugins.one-shot-diagnostics-flush",
            ONE_SHOT_DIAGNOSTICS_FLUSH_TIMEOUT_MS,
          ),
        },
        onHandle: (handle) => {
          servicesHandle = handle;
        },
      }),
    );
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

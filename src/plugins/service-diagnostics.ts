import { getGatewayProcessInstanceId } from "../gateway/process-instance.js";
import { collectAgentCleanupMetrics } from "../infra/agent-cleanup-metrics.js";
import { collectAgentRunRegistryMetrics } from "../infra/agent-run-registry-state.js";
import {
  emitTrustedDiagnosticEventWithPrivateData,
  registerDiagnosticExporterListener,
} from "../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../infra/diagnostic-otel-listener-provenance.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { onGatewayWorkMetrics } from "../infra/gateway-work-metrics.js";
import { onGatewayWsMetrics } from "../infra/gateway-ws-metrics.js";
import {
  getOutboundHttpBodyMetrics,
  observeOutboundHttpBodies,
} from "../infra/net/outbound-http-body-metrics.js";
import { readTurnObjectCensus } from "../infra/turn-object-census.js";
import { onWorkerRequestMetrics } from "../infra/worker-request-diagnostics.js";
import {
  recordDiagnosticExporterHealth,
  type DiagnosticExporterHealthUpdate,
} from "../logging/diagnostic-stability.js";
import { resolveRuntimeServiceBuildId } from "../version.js";
import type { PluginRuntimeCapabilityLease } from "./capability-lease.js";
import { onPluginMetrics } from "./plugin-metrics.js";
import type { OpenClawPluginServiceContext } from "./plugin-registration.types.js";
import type { PluginServiceRegistration } from "./registry-types.js";

type TrustedExporterInternalDiagnostics = NonNullable<
  OpenClawPluginServiceContext["internalDiagnostics"]
> & {
  reportExporterHealth: (update: DiagnosticExporterHealthUpdate) => void;
};

export function createPluginServiceDiagnostics(
  entry: PluginServiceRegistration,
  lease: PluginRuntimeCapabilityLease,
): TrustedExporterInternalDiagnostics | undefined {
  const isDiagnosticsExporter =
    entry.pluginId === entry.id &&
    (entry.id === "diagnostics-otel" || entry.id === "diagnostics-prometheus");
  if (
    !isDiagnosticsExporter ||
    (entry.origin !== "bundled" && entry.trustedOfficialInstall !== true)
  ) {
    return undefined;
  }
  const isOtelExporter = entry.id === "diagnostics-otel";
  return {
    ...(!isOtelExporter && {
      collectAgentCleanupMetrics: () => {
        lease.assertActive("agent cleanup metrics");
        const { read, stop } = collectAgentCleanupMetrics();
        return { read, stop: lease.retain(stop) };
      },
      collectAgentRunRegistryMetrics: () => {
        lease.assertActive("agent run registry metrics");
        const { read, stop } = collectAgentRunRegistryMetrics();
        return { read, stop: lease.retain(stop) };
      },
      readTurnObjectCensus: () => {
        lease.assertActive("turn object census");
        return readTurnObjectCensus();
      },
      collectOutboundHttpBodyMetrics: () => {
        lease.assertActive("outbound HTTP body metrics");
        const stop = lease.retain(observeOutboundHttpBodies());
        return { read: getOutboundHttpBodyMetrics, stop };
      },
    }),
    getRuntimeIdentity: () => {
      lease.assertActive("runtime diagnostic identity");
      const buildId = resolveRuntimeServiceBuildId();
      return {
        processInstanceId: getGatewayProcessInstanceId(),
        ...(buildId ? { buildId } : {}),
      };
    },
    emit: (event, privateData) => {
      lease.assertActive("internal diagnostic emitter");
      emitTrustedDiagnosticEventWithPrivateData(event, privateData);
    },
    onGatewayWorkMetrics: (listener) => {
      lease.assertActive("gateway work metrics listener");
      return lease.retain(onGatewayWorkMetrics(listener));
    },
    onGatewayWsMetrics: (listener) => {
      lease.assertActive("gateway WebSocket metrics listener");
      return lease.retain(onGatewayWsMetrics(listener));
    },
    onWorkerRequestMetrics: (listener) => {
      lease.assertActive("worker request metrics listener");
      return lease.retain(onWorkerRequestMetrics(listener));
    },
    onPluginMetrics: (listener) => {
      lease.assertActive("plugin metrics listener");
      return lease.retain(onPluginMetrics(listener));
    },
    onEvent: (listener, filter, options) => {
      lease.assertActive("internal diagnostic listener");
      const trustedListener = isOtelExporter
        ? markTrustedOtelDiagnosticListener(listener)
        : listener;
      return lease.retain(registerDiagnosticExporterListener(trustedListener, filter, options));
    },
    registerTracePropagationBridge: (bridge) => {
      lease.assertActive("diagnostic trace propagation bridge");
      return lease.retain(registerDiagnosticTracePropagationBridge(bridge));
    },
    reportExporterHealth: (update) => {
      if (lease.isActive()) {
        recordDiagnosticExporterHealth(entry.id, update);
      }
    },
  };
}

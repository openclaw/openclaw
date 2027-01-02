import type { Result } from "@openclaw/normalization-core/result";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatGatewayServiceInstallationDrift } from "../cli/daemon-cli/shared.js";
import type { OpenClawConfig } from "../config/types.js";
import { resolveNodeService } from "../daemon/node-service.js";
import { OPENCLAW_WRAPPER_ENV_KEY } from "../daemon/program-args.js";
import { formatServiceLabel } from "../daemon/runtime-format.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import {
  inspectGatewayServiceInstallationDrift,
  resolveGatewayServicePackage,
  summarizeGatewayServiceLayout,
  type GatewayServiceLayoutSummary,
} from "../daemon/service-layout.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import type { GatewayServiceLoadState, SystemdServiceReadTarget } from "../daemon/service-types.js";
import { readGatewayServiceState, resolveGatewayService } from "../daemon/service.js";
import type { CallGatewayOptions } from "../gateway/call.js";
import { ReaderAdmissionError } from "../infra/database-engine/postgres-reader.js";
import type { HeartbeatEventPayload } from "../infra/heartbeat-events.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { resolveCommandProcessSignal, withCommandProcessScope } from "../process/exec-spawn.js";
import type { RuntimeEnv } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import type { HealthSummary } from "./health.js";
import type { StatusUsageSummaryOptions } from "./status-usage.runtime.js";
import { formatDaemonRuntimeShort } from "./status.format.js";
import {
  resolveStatusGatewayProbeTimeoutMs,
  type StatusGatewayProbeBudget,
} from "./status.gateway-probe-budget.js";

export async function resolveStatusSecurityAudit(params: {
  config: OpenClawConfig;
  sourceConfig: OpenClawConfig;
  timeoutMs?: number;
}) {
  const { runSecurityAudit } = await import("../security/audit.runtime.js");
  return await runSecurityAudit({
    config: params.config,
    sourceConfig: params.sourceConfig,
    deep: false,
    ...(params.timeoutMs !== undefined ? { deepTimeoutMs: params.timeoutMs } : {}),
    includeFilesystem: true,
    loadPluginSecurityCollectors: false,
  });
}

export async function resolveStatusUsageSummary(params: StatusUsageSummaryOptions) {
  return (await import("./status-usage.runtime.js")).resolveStatusUsageSummary(params);
}

type StatusGatewayQuery = {
  config: OpenClawConfig;
  timeoutMs?: number;
  gatewayProbeDeadlineMs: number;
  callOverrides?: { url: string; token?: string; password?: string };
};
type StatusGatewayFailure = { kind: "budget" } | { kind: "request"; cause: unknown };

async function queryStatusGateway<T>(
  params: StatusGatewayQuery,
  buildRequest: () => Pick<CallGatewayOptions, "method" | "params">,
): Promise<Result<T, StatusGatewayFailure>> {
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  const { callGateway } = await import("../gateway/call.js");
  const timeoutMs = resolveStatusGatewayProbeTimeoutMs(params);
  if (timeoutMs === 0) {
    return { ok: false, error: { kind: "budget" } };
  }
  return await callGateway<T>({
    ...buildRequest(),
    timeoutMs,
    config: params.config,
    ...params.callOverrides,
    signal,
  }).then<Result<T, StatusGatewayFailure>, Result<T, StatusGatewayFailure>>(
    (value) => {
      signal?.throwIfAborted();
      return { ok: true, value };
    },
    (cause: unknown) => {
      signal?.throwIfAborted();
      return { ok: false, error: { kind: "request", cause } };
    },
  );
}

function formatStatusGatewayFailure(error: StatusGatewayFailure, operation: string): string {
  return error.kind === "budget"
    ? `Gateway check budget exhausted before ${operation}.`
    : String(error.cause);
}

export async function resolveStatusGatewayHealth(
  params: Omit<StatusGatewayQuery, "callOverrides">,
) {
  const result = await queryStatusGateway<HealthSummary>(params, () => ({
    method: "health",
    params: { probe: true },
  }));
  if (!result.ok) {
    throw result.error.kind === "request"
      ? result.error.cause
      : new Error(formatStatusGatewayFailure(result.error, "health check"));
  }
  return result.value;
}

export async function resolveStatusGatewayHealthSafe(
  params: StatusGatewayQuery & { gatewayReachable: boolean; gatewayProbeError?: string | null },
) {
  if (!params.gatewayReachable) {
    return { error: params.gatewayProbeError ?? "gateway unreachable" };
  }
  const result = await queryStatusGateway<HealthSummary>(params, () => ({
    method: "health",
    params: { probe: true },
  }));
  return result.ok
    ? result.value
    : { error: formatStatusGatewayFailure(result.error, "health check") };
}

export type StatusGatewayDiagnosticsResult = Result<unknown, string>;

export async function resolveStatusGatewayDiagnosticsSafe(
  params: StatusGatewayQuery & { gatewayReachable: boolean; type?: string },
): Promise<StatusGatewayDiagnosticsResult> {
  if (!params.gatewayReachable) {
    return { ok: false, error: "gateway unreachable" };
  }
  const result = await queryStatusGateway<unknown>(params, () => ({
    method: "diagnostics.stability",
    params: { limit: 1000, ...(params.type ? { type: params.type } : {}) },
  }));
  return result.ok
    ? result
    : { ok: false, error: formatStatusGatewayFailure(result.error, "diagnostics") };
}

async function resolveStatusLastHeartbeat(
  params: Omit<StatusGatewayQuery, "callOverrides"> & { gatewayReachable: boolean },
) {
  if (!params.gatewayReachable) {
    return null;
  }
  const result = await queryStatusGateway<HeartbeatEventPayload | null>(params, () => ({
    method: "last-heartbeat",
    params: {},
  }));
  return result.ok ? result.value : null;
}

const DEFAULT_SERVICE_PROBE_TIMEOUT_MS = 5000;

type ServiceStatusSummary = {
  label: string;
  installed: boolean | null;
  loadState: GatewayServiceLoadState;
  managedByOpenClaw: boolean;
  externallyManaged: boolean;
  loadedText: string;
  runtime: GatewayServiceRuntime | undefined;
  layout?: GatewayServiceLayoutSummary;
  wrapperPath?: string;
  installationDrift?: string;
};

async function buildDaemonStatusSummary(serviceLabel: "gateway" | "node", timeoutMs?: number) {
  const service = serviceLabel === "gateway" ? resolveGatewayService() : resolveNodeService();
  const fallbackLabel = serviceLabel === "gateway" ? "Daemon" : "Node";
  const activePackageRoot =
    serviceLabel === "gateway"
      ? await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url, argv1: process.argv[1] })
      : null;
  let summary: ServiceStatusSummary;
  try {
    const state = await readGatewayServiceState(service, { env: process.env, timeoutMs });
    const layout = await summarizeGatewayServiceLayout(state.command).catch(() => undefined);
    const installationDrift = activePackageRoot
      ? await inspectGatewayServiceInstallationDrift(layout, activePackageRoot).catch(
          () => undefined,
        )
      : undefined;
    const wrapperPath = state.command?.environment?.[OPENCLAW_WRAPPER_ENV_KEY]?.trim();
    const managedByOpenClaw = state.installed;
    const externallyManaged = !managedByOpenClaw && state.running;
    const installed = managedByOpenClaw || externallyManaged;
    const loadedText = externallyManaged
      ? "running (externally managed)"
      : state.loadState.status === "loaded"
        ? service.loadedText
        : state.loadState.status === "not-loaded"
          ? service.notLoadedText
          : "unknown";
    summary = {
      label: formatServiceLabel(service.label, state.runtime),
      installed,
      loadState: state.loadState,
      managedByOpenClaw,
      externallyManaged,
      loadedText,
      runtime: state.runtime,
      ...(layout ? { layout } : {}),
      ...(wrapperPath ? { wrapperPath } : {}),
      ...(installationDrift
        ? {
            installationDrift: formatGatewayServiceInstallationDrift(installationDrift, state.env, {
              command: state.command,
            }),
          }
        : {}),
    };
  } catch (error) {
    summary = {
      label: fallbackLabel,
      installed: null,
      loadState: { status: "unknown", detail: String(error) },
      managedByOpenClaw: false,
      externallyManaged: false,
      loadedText: "unknown",
      runtime: undefined,
    };
  }
  const runtime = summary.runtime?.inspectionFailure
    ? { ...summary.runtime, detail: `${summary.runtime.detail}; retry with openclaw status --deep` }
    : summary.runtime;
  const loaded =
    summary.loadState.status === "unknown" ? null : summary.loadState.status === "loaded";
  return {
    ...summary,
    loaded,
    runtime,
    runtimeShort: formatDaemonRuntimeShort(runtime),
  };
}

export async function reportStatusScanFailureUnlessInterrupted(
  error: unknown,
  runtime: RuntimeEnv,
  budget: StatusGatewayProbeBudget,
): Promise<undefined> {
  const signal = getAsyncWorkSignal();
  if (signal?.aborted && error === signal.reason) {
    return undefined;
  }
  const deadline = budget.gatewayProbeDeadlineMs;
  const checkDeadline = (limit = deadline) => {
    const remaining = limit - performance.now();
    if (remaining <= 0) {
      throw error;
    }
    return remaining;
  };
  const inspectInstallation = async () => {
    const activeRoot = await resolveOpenClawPackageRoot({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      signal: resolveCommandProcessSignal(),
      checkDeadline,
    });
    if (!activeRoot) {
      return undefined;
    }
    const timeoutMs = Math.min(
      budget.timeoutMs ?? DEFAULT_SERVICE_PROBE_TIMEOUT_MS,
      checkDeadline(),
    );
    const serviceDeadline = Math.min(deadline, performance.now() + timeoutMs);
    let target: SystemdServiceReadTarget | undefined;
    const command = await resolveGatewayService().readCommand(process.env, {
      timeoutMs,
      checkDeadline: () => checkDeadline(serviceDeadline),
      onCommandInspection: (inspection) => {
        if (inspection.kind === "present") {
          target = inspection.systemdReadTarget;
        }
      },
      ...(process.platform === "win32" ? { requireLoaded: true, deadline: serviceDeadline } : {}),
    });
    if (!command) {
      return undefined;
    }
    checkDeadline(serviceDeadline);
    const layout = await resolveGatewayServicePackage(command, checkDeadline);
    checkDeadline();
    const drift = await inspectGatewayServiceInstallationDrift(layout, activeRoot, checkDeadline);
    return drift && { command, drift, target };
  };
  try {
    const result = await withCommandProcessScope(
      () => awaitWithinDeadline(inspectInstallation, deadline, () => performance.now()),
      signal,
    );
    if (result && result !== ABSOLUTE_DEADLINE_EXPIRED) {
      const env = mergeGatewayServiceEnv(process.env, result.command, result.target);
      checkDeadline();
      const warning = formatGatewayServiceInstallationDrift(result.drift, env, {
        command: result.command,
        checkDeadline,
      });
      checkDeadline();
      const message = sanitizeTerminalText(warning);
      checkDeadline();
      runtime.error(message);
    }
  } catch {}
  throw error;
}

export async function resolveStatusServiceSummaries(timeoutMs?: number) {
  const probeTimeoutMs = timeoutMs ?? DEFAULT_SERVICE_PROBE_TIMEOUT_MS;
  return await Promise.all([
    buildDaemonStatusSummary("gateway", probeTimeoutMs),
    buildDaemonStatusSummary("node", probeTimeoutMs),
  ]);
}

type StatusUsageSummary = Awaited<ReturnType<typeof resolveStatusUsageSummary>>;
type StatusGatewayHealth = Awaited<ReturnType<typeof resolveStatusGatewayHealth>>;
type StatusSecurityAudit = Awaited<ReturnType<typeof resolveStatusSecurityAudit>>;

export async function resolveStatusRuntimeSnapshot(params: {
  config: OpenClawConfig;
  sourceConfig: OpenClawConfig;
  timeoutMs?: number;
  gatewayProbeDeadlineMs: number;
  agentId?: string;
  usage?: boolean;
  deep?: boolean;
  gatewayReachable: boolean;
  gatewayStartupPhase?: string;
  gatewayProbeError?: string | null;
  includeSecurityAudit?: boolean;
  suppressHealthErrors?: boolean;
  allowUnavailableReader?: boolean;
  resolveSecurityAudit?: (input: {
    config: OpenClawConfig;
    sourceConfig: OpenClawConfig;
    timeoutMs?: number;
  }) => Promise<StatusSecurityAudit>;
  resolveUsage?: (input: StatusUsageSummaryOptions) => Promise<StatusUsageSummary>;
  resolveHealth?: (input: {
    config: OpenClawConfig;
    timeoutMs?: number;
    gatewayProbeDeadlineMs: number;
  }) => Promise<StatusGatewayHealth>;
}) {
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  const readerFailure = (error: unknown): undefined => {
    signal?.throwIfAborted();
    if (
      params.allowUnavailableReader &&
      (error instanceof ReaderAdmissionError ||
        (error instanceof Error && error.message.startsWith("PostgreSQL reader blocked:")))
    ) {
      return undefined;
    }
    throw error;
  };
  const securityAudit = params.includeSecurityAudit
    ? await (params.resolveSecurityAudit ?? resolveStatusSecurityAudit)({
        config: params.config,
        sourceConfig: params.sourceConfig,
        timeoutMs: params.timeoutMs,
      }).catch(readerFailure)
    : undefined;
  const resolveUsageSummary = params.resolveUsage ?? resolveStatusUsageSummary;
  const resolveGatewayHealthSummary = params.resolveHealth ?? resolveStatusGatewayHealth;
  const usage = params.usage
    ? await resolveUsageSummary({
        timeoutMs: resolveStatusGatewayProbeTimeoutMs(params),
        gatewayProbeDeadlineMs: params.gatewayProbeDeadlineMs,
        config: params.config,
        ...(params.agentId ? { agentId: params.agentId } : {}),
      }).catch(readerFailure)
    : undefined;
  const health =
    params.deep && !params.gatewayStartupPhase
      ? !params.gatewayReachable
        ? { error: params.gatewayProbeError ?? "Gateway is unreachable" }
        : await resolveGatewayHealthSummary({
            config: params.config,
            timeoutMs: params.timeoutMs,
            gatewayProbeDeadlineMs: params.gatewayProbeDeadlineMs,
          }).catch(
            params.suppressHealthErrors
              ? (error: unknown) => {
                  signal?.throwIfAborted();
                  return { error: String(error) };
                }
              : undefined,
          )
      : undefined;
  const lastHeartbeat =
    params.deep && !params.gatewayStartupPhase
      ? await resolveStatusLastHeartbeat({
          config: params.config,
          timeoutMs: params.timeoutMs,
          gatewayProbeDeadlineMs: params.gatewayProbeDeadlineMs,
          gatewayReachable: params.gatewayReachable,
        })
      : null;
  const [gatewayService, nodeService] = await resolveStatusServiceSummaries(params.timeoutMs);
  signal?.throwIfAborted();
  return {
    securityAudit,
    usage,
    health,
    lastHeartbeat,
    gatewayService,
    nodeService,
  };
}

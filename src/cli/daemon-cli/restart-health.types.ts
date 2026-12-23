import type { GatewayServiceRuntime } from "../../daemon/service-runtime.js";
import type { PluginHealthErrorSummary } from "../../gateway/health/types.js";
import type { GatewayStaleConnectionReason } from "../../gateway/stale-install.js";
import type { PortUsage } from "../../infra/ports.js";

export const GATEWAY_RESTART_WAIT_OUTCOMES = [
  "healthy",
  "auth-rejected",
  "connected-no-operator-scope",
  "channel-errors",
  "version-mismatch",
  "build-id-mismatch",
  "stale-pids",
  "stopped-free",
  "port-held",
  "service-definition-refused",
  "timeout",
  "still-starting",
  "generation-changed",
] as const;

export type GatewayRestartWaitOutcome = (typeof GATEWAY_RESTART_WAIT_OUTCOMES)[number];

export type GatewayRestartResult = GatewayRestartSnapshot & {
  outcome: "ready" | "starting" | "failed";
};

export type UnavailablePluginHealthSummary = {
  id: string;
  reason: string;
  detail: string;
};

export type GatewayRestartSnapshot = {
  runtime: GatewayServiceRuntime;
  portUsage: PortUsage;
  healthy: boolean;
  healthRpcVerified?: true;
  staleGatewayPids: number[];
  gatewayVersion?: string | null;
  gatewayBootId?: string;
  gatewayBuildId?: string | null;
  probeError?: string;
  authenticationError?: string;
  operatorScopeWarning?: string;
  protocolMismatch?: string;
  staleConnection?: GatewayStaleConnectionReason;
  activatedPluginErrors?: PluginHealthErrorSummary[];
  unavailablePlugins?: UnavailablePluginHealthSummary[];
  channelProbeErrors?: Array<{ id: string; error: string }>;
  channelProbeTimeouts?: Array<{ id: string; error: string }>;
  channelRuntimeWarnings?: Array<{ id: string; error: string }>;
  expectedVersion?: string;
  versionMismatch?: {
    expected: string;
    actual: string | null;
  };
  buildIdMismatch?: {
    expected: string;
    actual: string | null;
  };
  waitOutcome?: GatewayRestartWaitOutcome;
  elapsedMs?: number;
  startupPhase?: string;
};

export type GatewayPortHealthSnapshot = {
  portUsage: PortUsage;
  healthy: boolean;
  sharedAuthRejected?: true;
  probeError?: string;
};

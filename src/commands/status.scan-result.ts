import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import type { PluginCompatibilityNotice } from "../plugins/status.js";
import type { MemoryPluginStatus } from "../status/memory-plugin.js";
import type { StatusSummary } from "../status/summary.js";
import type { AgentLocalStatusesResult } from "./status.agent-local.js";
import type { StatusScanOverviewResult } from "./status.scan-overview.ts";
import type { MemoryStatusSnapshot } from "./status.scan.shared.js";

type StatusScanGatewayResult = Omit<
  StatusScanOverviewResult["gatewaySnapshot"],
  "gatewayCallOverrides"
>;

type StatusJsonAgentStatuses = Omit<
  AgentLocalStatusesResult,
  "ownership" | "selectionRequired" | "bootstrapPendingCount" | "totalSessions"
> & {
  totalSessions: number | null;
  ownership: AgentLocalStatusesResult["ownership"] | null;
  selectionRequired: boolean | null;
  bootstrapPendingCount: number | null;
};

export type StatusScanResult<
  AgentStatus extends StatusJsonAgentStatuses = AgentLocalStatusesResult,
> = Omit<
  StatusScanOverviewResult,
  | "skipColdStartNetworkChecks"
  | "gatewaySnapshot"
  | "channelsStatus"
  | "runtimeDegradation"
  | "sessionStores"
  | "agentStatus"
> &
  StatusScanGatewayResult & {
    publish?: () => { summary: StatusSummary; agentStatus: AgentStatus };
    summary: StatusSummary;
    memory: MemoryStatusSnapshot | null;
    memoryPlugin: MemoryPluginStatus;
    pluginCompatibility: PluginCompatibilityNotice[] | null;
    agentStatus: AgentStatus;
    collection?: {
      source: "gateway";
      notCollected: Array<{ fields: string[]; reason: string }>;
    };
  };

export type StatusJsonScanResult = StatusScanResult<StatusJsonAgentStatuses>;

export async function isLocalStatusHistoryBlocked(
  scan: Pick<StatusJsonScanResult, "cfg" | "summary" | "gatewayMode">,
) {
  if (
    scan.gatewayMode !== "local" ||
    scan.summary.databaseReader?.routing !== "blocked" ||
    !scan.summary.unavailable?.length ||
    !scan.cfg.database?.postgres?.readConnection ||
    resolveDatabaseFamilyEngines(scan.cfg).state !== "postgres"
  ) {
    return false;
  }
  const { isImplicitLocalGatewayTarget } = await import("../gateway/call.js");
  return isImplicitLocalGatewayTarget({ config: scan.cfg });
}

export function buildStatusScanResult<
  AgentStatus extends StatusJsonAgentStatuses = AgentLocalStatusesResult,
>(
  params: Omit<StatusScanResult<AgentStatus>, keyof StatusScanGatewayResult> & {
    gatewaySnapshot: StatusScanOverviewResult["gatewaySnapshot"];
  },
): StatusScanResult<AgentStatus> {
  const { gatewaySnapshot, advertisedControlUiLinks, ...result } = params;
  const { gatewayCallOverrides: _gatewayCallOverrides, ...gateway } = gatewaySnapshot;
  return {
    ...result,
    ...(advertisedControlUiLinks ? { advertisedControlUiLinks } : {}),
    ...gateway,
    gatewayProbeAuthWarning: gatewaySnapshot.gatewayProbeAuthWarning,
    localGatewayHealthy: gatewaySnapshot.localGatewayHealthy,
  };
}

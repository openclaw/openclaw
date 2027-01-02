import { withProgress } from "../cli/progress.js";
import type { StatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";
import { executeStatusScanFromOverview } from "./status.scan-execute.ts";
import { collectStatusScanOverview } from "./status.scan-overview.ts";
import type { StatusScanResult } from "./status.scan-result.ts";
import type { GatewayProbeSnapshot } from "./status.scan.shared.js";

export async function scanStatus(
  opts: StatusGatewayProbeBudget & {
    deep?: boolean;
  },
  gatewaySnapshot?: GatewayProbeSnapshot,
): Promise<StatusScanResult> {
  return await withProgress(
    {
      label: "Scanning status…",
      total: 9,
      enabled: true,
    },
    async (progress) => {
      const isDetailedScan = opts.deep === true;
      const overview = await collectStatusScanOverview({
        env: process.env,
        commandName: "status",
        opts,
        showSecrets: process.env.OPENCLAW_SHOW_SECRETS?.trim() !== "0",
        includeLiveChannelStatus: isDetailedScan,
        includeChannelSetupRuntimeFallback: isDetailedScan,
        fetchGitUpdate: isDetailedScan,
        includeRegistryUpdate: isDetailedScan,
        textOverview: true,
        gatewaySnapshot,
        progress,
        labels: {
          loadingConfig: "Loading config…",
          checkingTailscale: "Checking Tailscale…",
          checkingForUpdates: "Checking for updates…",
          resolvingAgents: "Resolving agents…",
          probingGateway: "Checking gateway…",
          queryingChannelStatus: "Querying channel status…",
          summarizingChannels: "Summarizing channels…",
        },
      });

      progress.setLabel("Checking memory and sessions…");
      const result = await executeStatusScanFromOverview({
        overview,
        pluginCompatibility: null,
      });
      progress.tick();

      progress.setLabel("Rendering…");
      progress.tick();

      return result;
    },
  );
}

import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDefaultClawHubBaseUrl } from "../infra/clawhub-client.js";
import { scanInstalledApps } from "../infra/installed-apps.js";
import { encodePluginDiscoveryId } from "../plugins/catalog-discovery.js";
import { resolveInstalledPluginIndexInstallOwner } from "../plugins/installed-plugin-index-install-owner.js";
import { createInstalledPluginOwnershipResolver } from "../plugins/installed-plugin-package-ownership.js";
import { resolveManagedPluginMetadata } from "../plugins/management-service.js";
import { resolveTrustedOfficialClawHubPackageName } from "../plugins/official-external-install-records.js";
import {
  getFeedEntryInstallCandidateRecords,
  parseOfficialExternalPluginCatalogEntries,
} from "../plugins/official-external-plugin-catalog-source.js";
import {
  getOfficialExternalPluginCatalogManifest,
  loadConfiguredHostedOfficialExternalPluginCatalogEntries,
} from "../plugins/official-external-plugin-catalog.js";
import type { ClawHubRecommendation } from "../shared/clawhub-recommendations.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const reviewedApps = [
  { bundleId: "com.granola.app", packageName: "@openclaw/granola", name: "Granola" },
  { bundleId: "notion.id", packageName: "@openclaw/notion", name: "Notion" },
  { bundleId: "com.linear", packageName: "@openclaw/linear", name: "Linear" },
] as const;

export async function buildWelcomePluginRecommendations(params: {
  config: OpenClawConfig;
  client: GatewayClient | null;
  localMacCards?: boolean;
}): Promise<ClawHubRecommendation[]> {
  const { client } = params;
  if (
    params.localMacCards !== true ||
    process.platform !== "darwin" ||
    client?.internal?.isLocalClient !== true ||
    client.internal.authenticatedOperator !== true ||
    client.connect.client.id !== GATEWAY_CLIENT_IDS.MACOS_APP ||
    client.connect.client.mode !== GATEWAY_CLIENT_MODES.UI ||
    !isDefaultClawHubBaseUrl()
  ) {
    return [];
  }
  try {
    const found = await raceWithTimeout(
      Promise.all([
        scanInstalledApps(),
        loadConfiguredHostedOfficialExternalPluginCatalogEntries(),
      ]),
      2500,
      () => undefined,
    );
    if (!found) {
      return [];
    }
    const [inventory, catalog] = found;
    if (inventory.status !== "ok" || catalog.source !== "hosted") {
      return [];
    }
    const bundleIds = new Set(inventory.apps.map((app) => app.bundleId));
    const entries = parseOfficialExternalPluginCatalogEntries(catalog.feed);
    const matches = reviewedApps.flatMap(({ bundleId, packageName, name }) => {
      if (!bundleIds.has(bundleId)) {
        return [];
      }
      const claims = entries.filter(
        (entry) =>
          entry.id === packageName ||
          getFeedEntryInstallCandidateRecords(entry).some(
            (candidate) => candidate.package === packageName,
          ),
      );
      const entry = claims[0];
      if (
        !entry ||
        claims.length !== 1 ||
        entry.type !== "plugin" ||
        entry.id !== packageName ||
        entry.state !== "available" ||
        entry.publisher?.id !== "openclaw" ||
        entry.publisher.trust !== "official"
      ) {
        return [];
      }
      const candidates = getFeedEntryInstallCandidateRecords(entry);
      const manifest = getOfficialExternalPluginCatalogManifest(entry);
      if (
        (entry.kind !== undefined && entry.kind !== "plugin") ||
        manifest?.channel ||
        Object.keys(manifest?.channelConfigs ?? {}).length ||
        candidates.length !== 1 ||
        candidates[0]?.sourceRef !== "public-clawhub" ||
        candidates[0].package !== packageName
      ) {
        return [];
      }
      return [{ packageName, name, description: entry.description }];
    });
    if (!matches.length) {
      return [];
    }
    const { index } = resolveManagedPluginMetadata(params.config, process.env);
    const ownership = createInstalledPluginOwnershipResolver(index);
    return matches.flatMap(({ packageName, name, description }): ClawHubRecommendation[] => {
      const localRows = index.plugins.filter((row) => {
        const owner = resolveInstalledPluginIndexInstallOwner(row);
        return (
          row.packageName === packageName ||
          (owner && index.installRecords[owner]?.clawhubPackage === packageName)
        );
      });
      const local = localRows[0];
      if (local) {
        const owner = ownership.resolvePackage(local.pluginId);
        if (
          localRows.length !== 1 ||
          !owner.ok ||
          resolveTrustedOfficialClawHubPackageName(owner.value.installRecord) !== packageName ||
          (local.packageName && local.packageName !== packageName)
        ) {
          return [];
        }
      }
      return [
        {
          type: "clawhub",
          kind: "plugin",
          id: encodePluginDiscoveryId(packageName),
          name,
          ...(description ? { description: truncateUtf16Safe(description, 240) } : {}),
          official: true,
          installed: Boolean(local),
          ...(local ? { pluginId: local.pluginId } : {}),
          loadOn: "interaction",
        },
      ];
    });
  } catch {
    return [];
  }
}

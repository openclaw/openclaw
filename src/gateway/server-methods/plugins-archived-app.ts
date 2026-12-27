import type {
  PluginsCatalogBrowseParams,
  PluginsCatalogBrowseResult,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  fetchClawHubPluginCatalog,
  fetchClawHubPluginDetail,
} from "../../infra/clawhub-plugin-catalog.js";
import { pluginCatalogId } from "../../plugins/catalog-discovery.js";
import {
  registerClawHubCatalogIconUrls,
  resolveClawHubCatalogIconUrl,
} from "../../plugins/catalog-icon-registry.js";
import { resolvePluginControlPlaneWorkspace } from "../../plugins/control-plane-workspace.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { hasIncompletePluginDiscovery } from "../../plugins/discovery-availability.js";
import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import type { PluginDiagnostic } from "../../plugins/manifest-types.js";

export async function readArchivedApp(
  config: OpenClawConfig,
  { pluginId, slug }: NonNullable<PluginsCatalogBrowseParams["archivedApp"]>,
  showReinstallTarget: boolean,
  requestSignal?: AbortSignal,
): Promise<PluginsCatalogBrowseResult["archivedApp"]> {
  const metadata = resolveManagedPluginMetadata(config, process.env);
  if (metadata.index.plugins.some((record) => record.pluginId === pluginId)) {
    const pluginName = metadata.byPluginId.get(pluginId)?.name;
    return { installed: true, ...(pluginName ? { pluginName } : {}) };
  }
  const incomplete = (entries: readonly PluginDiagnostic[]) => {
    const relevant = entries.filter((entry) => !entry.pluginId || entry.pluginId === pluginId);
    return (
      relevant.some((entry) => entry.code === "workspace-scope-omitted") ||
      hasIncompletePluginDiscovery(relevant)
    );
  };
  if (
    (metadata.pluginIds && !metadata.pluginIds.includes(pluginId)) ||
    Object.hasOwn(metadata.index.installRecords, pluginId) ||
    incomplete(metadata.index.diagnostics) ||
    incomplete(metadata.diagnostics) ||
    (!getProcessGatewayPluginMetadataSnapshot() &&
      resolvePluginControlPlaneWorkspace({ config }).workspaceScope === "omitted")
  ) {
    return undefined;
  }

  const deadline = AbortSignal.timeout(resolveTimeoutMs("gateway.plugins-archived-app", 5_000));
  const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
  const catalog = await fetchClawHubPluginCatalog({
    signal,
    query: slug,
    intent: "official",
    limit: 1,
  }).catch(() => undefined);
  const connection = catalog?.connectionsIncomplete ? undefined : catalog?.connections?.[0];
  const matches = connection?.connectors.filter(
    (entry) => entry.id === pluginId && entry.appId === slug,
  );
  const connector = matches?.length === 1 ? matches[0] : undefined;
  if (!connection || !connector) {
    return { installed: false };
  }
  const detail = await fetchClawHubPluginDetail({
    packageName: connector.packageName,
    signal,
  }).catch(() => undefined);
  if (!detail?.isOfficial || detail.runtimeId !== pluginId) {
    return { installed: false };
  }
  const { app } = connection;
  registerClawHubCatalogIconUrls([app.iconUrl, detail.iconUrl]);
  const iconUrl = app.iconUrl && resolveClawHubCatalogIconUrl(app.iconUrl);
  const pluginIconUrl = detail.iconUrl && resolveClawHubCatalogIconUrl(detail.iconUrl);
  return {
    installed: false,
    pluginName: connector.name,
    ...(showReinstallTarget &&
      detail.downloadability.status !== "unavailable" && {
        catalogId: pluginCatalogId({ id: pluginId, clawhubPackage: detail.packageName }),
        packageName: detail.packageName,
      }),
    ...(iconUrl ? { iconUrl } : {}),
    ...(pluginIconUrl ? { pluginIconUrl } : {}),
  };
}

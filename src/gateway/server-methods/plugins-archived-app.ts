import type {
  PluginsCatalogBrowseParams,
  PluginsCatalogBrowseResult,
} from "../../../packages/gateway-protocol/src/schema/plugins.js";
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

/** A narrow read for a historical card, not a catalog search or an install authorization. */
export async function readArchivedApp(
  config: OpenClawConfig,
  { pluginId, slug }: NonNullable<PluginsCatalogBrowseParams["archivedApp"]>,
  showReinstallTarget: boolean,
  requestSignal?: AbortSignal,
): Promise<PluginsCatalogBrowseResult["archivedApp"]> {
  // Read the managed installed index, not a viewer-filtered UI registry or an enriched catalog.
  // Even the cached catalog presenter can start unrelated hosted-feed/publisher requests.
  const metadata = resolveManagedPluginMetadata(config, process.env);
  if (metadata.index.plugins.some((record) => record.pluginId === pluginId)) {
    const pluginName = metadata.byPluginId.get(pluginId)?.name;
    return { installed: true, ...(pluginName ? { pluginName } : {}) };
  }
  // Missing from partial discovery (e.g. an inaccessible sideload path) isn't uninstall proof.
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

  // Registry outages cannot undo an authoritative local absence, only withhold the action.
  // Bound the two optional reads together: registry retries can outlast the browse RPC.
  const deadline = AbortSignal.timeout(5_000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
  const catalog = await fetchClawHubPluginCatalog({
    signal,
    query: slug,
    intent: "official",
    limit: 1,
  }).catch(() => undefined);
  // The directory can translate the connector-native appId to a different canonical app slug.
  // Fuzzy app or plugin results, including package namesakes, are never reinstall identities.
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
  // The detail reader already verifies the exact requested package and installable family.
  if (!detail?.isOfficial || detail.runtimeId !== pluginId) {
    return { installed: false };
  }
  // These exact registry-provided keys are resolved only through the authenticated icon endpoint.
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

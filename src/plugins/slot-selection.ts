import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveSelectedContextEnginePluginId,
  type ContextEngineOwnerMetadata,
} from "./config-state.js";
import { isBundledManifestOwner } from "./manifest-owner-policy.js";
import {
  loadPluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "./plugin-metadata-snapshot.js";
import { applyExclusiveSlotSelection } from "./slots.js";

export async function applySlotSelectionForPlugin(
  config: OpenClawConfig,
  pluginId: string,
  preparedMetadata?: PluginMetadataSnapshot,
  beforeRuntimeInspection?: () => void,
  warn?: (message: string) => void,
  ownershipRecords?: readonly ContextEngineOwnerMetadata[],
): Promise<OpenClawConfig> {
  const metadataSnapshot =
    preparedMetadata ??
    loadPluginMetadataSnapshot({
      allowCurrent: false,
      config,
      env: process.env,
    });
  const plugin = metadataSnapshot.plugins.find((entry) => entry.id === pluginId);
  if (!plugin) {
    return config;
  }
  const legacyContextEngineOwnerId = resolveSelectedContextEnginePluginId(
    config,
    (ownershipRecords ?? metadataSnapshot.plugins).map((entry) =>
      entry.id === plugin.id ? { id: entry.id } : entry,
    ),
  );
  let selectedKind = plugin.kind;
  if (!selectedKind && !isBundledManifestOwner(plugin)) {
    const { withPluginDiagnosticsReport } = await import("./status.js");
    beforeRuntimeInspection?.();
    selectedKind = await withPluginDiagnosticsReport(
      {
        config,
        onlyPluginIds: [plugin.id],
        metadataSnapshot,
        loadMode: "validate",
      },
      (runtimeReport) => {
        const runtimePlugin = runtimeReport.plugins.find((entry) => entry.id === plugin.id);
        return runtimePlugin?.kind ?? plugin.kind;
      },
    );
  }

  return applyExclusiveSlotSelection({
    config,
    selectedId: plugin.id,
    selectedKind,
    contextEngineIds: plugin.contextEngineIds,
    legacyContextEngineOwnerId,
    warn,
  });
}

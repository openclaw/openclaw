import type { OpenClawConfig } from "../config/types.openclaw.js";
import { collectPluginConfigContractMatches } from "../plugins/config-contract-matches.js";
import type { PluginConfigContractMetadata } from "../plugins/config-contracts.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { isRecord } from "../utils.js";
import { collectEnabledInsecureOrDangerousFlagsFromContracts } from "./dangerous-config-flags-core.js";

export function collectEnabledInsecureOrDangerousFlagsFromCurrentSnapshot(
  cfg: OpenClawConfig,
): string[] | undefined {
  const pluginEntries = cfg.plugins?.entries;
  if (!isRecord(pluginEntries)) {
    return collectEnabledInsecureOrDangerousFlagsFromContracts(cfg);
  }
  const snapshot = getCurrentPluginMetadataSnapshot({
    config: cfg,
    env: process.env,
    allowWorkspaceScopedSnapshot: true,
  });
  if (!snapshot) {
    return undefined;
  }

  const contractsById = new Map<string, PluginConfigContractMetadata>();
  for (const pluginId of Object.keys(pluginEntries)) {
    const normalizedPluginId = snapshot.normalizePluginId(pluginId);
    const plugin = snapshot.byPluginId.get(pluginId) ?? snapshot.byPluginId.get(normalizedPluginId);
    if (!plugin) {
      return undefined;
    }
    if (!plugin.configContracts) {
      continue;
    }
    contractsById.set(pluginId, {
      origin: plugin.origin,
      configContracts: plugin.configContracts,
    });
  }
  return collectEnabledInsecureOrDangerousFlagsFromContracts(cfg, {
    collectPluginConfigContractMatches,
    configContractsById: contractsById,
  });
}

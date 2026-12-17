import { applyMergePatch } from "../config/merge-patch.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "../plugins/plugin-cache.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import {
  clearPreparedEmbeddedAgentSettings,
  prepareAgentSettingsSnapshot,
} from "./agent-project-settings-prepared.js";
import {
  buildEmbeddedAgentSettingsSnapshot,
  resolveEmbeddedAgentProjectSettingsPolicy,
  type AgentSettingsSnapshot,
} from "./agent-project-settings-snapshot.js";
import { applyAgentCompactionSettingsFromConfig } from "./agent-settings.js";
import { loadEmbeddedAgentMcpConfig } from "./embedded-agent-mcp.js";
import { requireSupportedSettings, SettingsManager } from "./sessions/settings-manager.js";

export { clearPreparedEmbeddedAgentSettings } from "./agent-project-settings-prepared.js";
const log = createSubsystemLogger("embedded-agent-settings");

export function createPreparedEmbeddedAgentSettingsManager(params: {
  sessionId: string;
  cwd: string;
  agentDir: string;
  cfg?: OpenClawConfig;
  agentId?: string;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  contextTokenBudget?: number;
}): SettingsManager {
  const prepared = prepareAgentSettingsSnapshot(params);
  try {
    requireSupportedSettings(prepared.globalSettings, "global");
    requireSupportedSettings(prepared.projectSettings, "project");
    if (!prepared.embeddedSnapshot) {
      let pluginSettings = prepared.pluginSettings;
      if (params.cwd.trim() && prepared.metadata.manifestRegistry.plugins.length > 0) {
        const mcp = withPluginCache(getPluginMetadataSnapshotCache(prepared.metadata), () =>
          loadEmbeddedAgentMcpConfig({
            workspaceDir: params.cwd.trim(),
            cfg: params.cfg ?? {},
            manifestRegistry: prepared.metadata.manifestRegistry,
          }),
        );
        for (const diagnostic of mcp.diagnostics) {
          log.warn(`bundle MCP skipped for ${diagnostic.pluginId}: ${diagnostic.message}`);
        }
        if (Object.keys(mcp.mcpServers).length > 0) {
          const merged = applyMergePatch(pluginSettings, {
            mcpServers: mcp.mcpServers,
          });
          // SAFETY: The object patch only merges typed MCP servers into the settings record.
          pluginSettings = merged as AgentSettingsSnapshot;
        }
      }
      prepared.embeddedSnapshot = freezeJsonSnapshot(
        buildEmbeddedAgentSettingsSnapshot({
          globalSettings: prepared.globalSettings,
          pluginSettings,
          projectSettings: prepared.projectSettings,
          policy: resolveEmbeddedAgentProjectSettingsPolicy(params.cfg),
        }),
      );
    }
  } catch (error) {
    clearPreparedEmbeddedAgentSettings([params.sessionId]);
    throw error;
  }
  const settingsManager = SettingsManager.inMemory(prepared.embeddedSnapshot);
  applyAgentCompactionSettingsFromConfig({
    settingsManager,
    cfg: params.cfg,
    agentId: params.agentId,
    contextTokenBudget: params.contextTokenBudget,
  });
  settingsManager.setRetryEnabled(false);
  return settingsManager;
}

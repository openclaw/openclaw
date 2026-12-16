import { join } from "node:path";
import { resolveRuntimeConfigCacheKey } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "../plugins/plugin-metadata-lifecycle.js";
import {
  loadPluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "../plugins/plugin-metadata-snapshot.js";
import {
  buildEmbeddedAgentSettingsSnapshot,
  loadEnabledBundleAgentSettingsSnapshot,
  resolveEmbeddedAgentProjectSettingsPolicy,
  type AgentSettingsSnapshot,
} from "./agent-project-settings-snapshot.js";
import { CONFIG_DIR_NAME } from "./package-metadata.js";
import { readSettingsScope } from "./sessions/settings-storage.js";

type PreparedSettingsParams = {
  sessionId: string;
  cwd: string;
  agentDir: string;
  cfg?: OpenClawConfig;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
};

type PreparedSettings = {
  cwd: string;
  agentDir: string;
  configKey: string | undefined;
  pluginMetadataSnapshot: PluginMetadataSnapshot | undefined;
  metadata: PluginMetadataSnapshot;
  globalSettings: AgentSettingsSnapshot;
  projectSettings: AgentSettingsSnapshot;
  pluginSettings: AgentSettingsSnapshot;
  providerRetryCount: number | undefined;
  embeddedSnapshot?: AgentSettingsSnapshot;
};

const preparedSessionSettings = new Map<string, PreparedSettings>();
const MAX_PREPARED_SESSION_SETTINGS = 64;
registerPluginMetadataProcessMemoLifecycleClear(() => preparedSessionSettings.clear());

export function clearPreparedEmbeddedAgentSettings(sessionIds: Iterable<string | undefined>): void {
  for (const sessionId of sessionIds) {
    if (sessionId) {
      preparedSessionSettings.delete(sessionId);
    }
  }
}

function readSettingsLayers(params: Omit<PreparedSettingsParams, "sessionId">) {
  const globalSettings = readSettingsScope(join(params.agentDir, "settings.json"));
  const projectSettings = readSettingsScope(join(params.cwd, CONFIG_DIR_NAME, "settings.json"));
  const metadata =
    params.pluginMetadataSnapshot ??
    loadPluginMetadataSnapshot({ workspaceDir: params.cwd, config: params.cfg ?? {} });
  const pluginSettings = loadEnabledBundleAgentSettingsSnapshot({
    ...params,
    pluginMetadataSnapshot: metadata,
  });
  const settings = buildEmbeddedAgentSettingsSnapshot({
    globalSettings,
    pluginSettings,
    projectSettings,
    policy: resolveEmbeddedAgentProjectSettingsPolicy(params.cfg),
  });
  return { globalSettings, projectSettings, metadata, pluginSettings, settings };
}

type SettingsSelection = Omit<PreparedSettingsParams, "sessionId"> & { sessionId?: string };

function currentSettings(params: SettingsSelection, configKey: string | undefined) {
  const prepared = params.sessionId ? preparedSessionSettings.get(params.sessionId) : undefined;
  return prepared &&
    prepared.cwd === params.cwd &&
    prepared.agentDir === params.agentDir &&
    prepared.configKey === configKey
    ? prepared
    : undefined;
}

export function readAgentSettingsSnapshot(params: SettingsSelection) {
  const prepared = currentSettings(
    params,
    params.cfg ? resolveRuntimeConfigCacheKey(params.cfg) : undefined,
  );
  if (!prepared) {
    return readSettingsLayers(params).settings;
  }
  return (
    prepared.embeddedSnapshot ??
    buildEmbeddedAgentSettingsSnapshot({
      globalSettings: prepared.globalSettings,
      projectSettings: prepared.projectSettings,
      pluginSettings: prepared.pluginSettings,
      policy: resolveEmbeddedAgentProjectSettingsPolicy(params.cfg),
    })
  );
}

export function prepareAgentSettingsSnapshot(params: PreparedSettingsParams): PreparedSettings {
  const configKey = params.cfg ? resolveRuntimeConfigCacheKey(params.cfg) : undefined;
  let prepared = currentSettings(params, configKey);
  if (!prepared || prepared.pluginMetadataSnapshot !== params.pluginMetadataSnapshot) {
    const { settings, ...layers } = readSettingsLayers(params);
    prepared = {
      ...layers,
      cwd: params.cwd,
      agentDir: params.agentDir,
      configKey,
      pluginMetadataSnapshot: params.pluginMetadataSnapshot,
      providerRetryCount: settings.retry?.provider?.maxRetries,
    };
  }
  preparedSessionSettings.delete(params.sessionId);
  preparedSessionSettings.set(params.sessionId, prepared);
  pruneMapToMaxSize(preparedSessionSettings, MAX_PREPARED_SESSION_SETTINGS);
  return prepared;
}

export function prepareAgentProviderRetryCount(params: PreparedSettingsParams): number | undefined {
  return prepareAgentSettingsSnapshot(params).providerRetryCount;
}

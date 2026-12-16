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
import { resolveSupportedTransport } from "./model-extra-params.js";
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

export function loadAgentSettings(params: Omit<PreparedSettingsParams, "sessionId">) {
  const globalSettings = readSettingsScope(join(params.agentDir, "settings.json"));
  const projectSettings = readSettingsScope(join(params.cwd, CONFIG_DIR_NAME, "settings.json"));
  const metadata =
    params.pluginMetadataSnapshot ??
    loadPluginMetadataSnapshot({ workspaceDir: params.cwd, config: params.cfg ?? {} });
  const pluginSettings = loadEnabledBundleAgentSettingsSnapshot({
    ...params,
    pluginMetadataSnapshot: metadata,
  });
  const effective = buildEmbeddedAgentSettingsSnapshot({
    globalSettings,
    pluginSettings,
    projectSettings,
    policy: resolveEmbeddedAgentProjectSettingsPolicy(params.cfg),
  });
  return {
    cwd: params.cwd,
    agentDir: params.agentDir,
    pluginMetadataSnapshot: params.pluginMetadataSnapshot,
    metadata,
    globalSettings,
    projectSettings,
    pluginSettings,
    providerRetryCount: effective.retry?.provider?.maxRetries,
    settingsTransport: resolveSupportedTransport(effective.transport),
  };
}

export function prepareAgentSettingsSnapshot(params: PreparedSettingsParams): PreparedSettings {
  const configKey = params.cfg ? resolveRuntimeConfigCacheKey(params.cfg) : undefined;
  let prepared = preparedSessionSettings.get(params.sessionId);
  if (
    !prepared ||
    prepared.cwd !== params.cwd ||
    prepared.agentDir !== params.agentDir ||
    prepared.configKey !== configKey ||
    prepared.pluginMetadataSnapshot !== params.pluginMetadataSnapshot
  ) {
    prepared = { ...loadAgentSettings(params), configKey };
  }
  preparedSessionSettings.delete(params.sessionId);
  preparedSessionSettings.set(params.sessionId, prepared);
  pruneMapToMaxSize(preparedSessionSettings, MAX_PREPARED_SESSION_SETTINGS);
  return prepared;
}

export function prepareAgentProviderRetryCount(params: PreparedSettingsParams): number | undefined {
  return prepareAgentSettingsSnapshot(params).providerRetryCount;
}

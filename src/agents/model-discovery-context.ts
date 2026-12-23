import { readRuntimeConfig as getRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getCurrentPluginMetadataSnapshot,
  isCurrentPluginMetadataSnapshotRuntimeGeneration,
} from "../plugins/current-plugin-metadata-snapshot.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "./agent-scope.js";
import type { PluginModelCatalogMetadataSnapshot } from "./plugin-model-catalog.js";

export function resolveModelWorkspaceDir(
  cfg: OpenClawConfig | undefined,
  explicitWorkspaceDir: string | undefined,
  agentId?: string,
): string | undefined {
  if (explicitWorkspaceDir !== undefined || !cfg) {
    return explicitWorkspaceDir;
  }
  return resolveAgentWorkspaceDir(cfg, agentId ?? resolveDefaultAgentId(cfg));
}

export function resolveModelPluginMetadataSnapshot(params: {
  allowWorkspaceScopedCurrent?: boolean;
  config?: OpenClawConfig;
  pluginMetadataSnapshot?: PluginModelCatalogMetadataSnapshot;
  workspaceDir?: string;
}): PluginModelCatalogMetadataSnapshot | undefined {
  if (params.pluginMetadataSnapshot) {
    return params.pluginMetadataSnapshot;
  }
  const env = process.env;
  try {
    if (!params.config) {
      const current = getCurrentPluginMetadataSnapshot({
        allowWorkspaceScopedSnapshot: true,
        allowSynchronousPolicyRead: false,
        env,
        ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
      });
      if (current && isCurrentPluginMetadataSnapshotRuntimeGeneration(current)) {
        return current;
      }
    }
    const config = params.config ?? getRuntimeConfig();
    return (
      getCurrentPluginMetadataSnapshot({
        allowWorkspaceScopedSnapshot: true,
        env,
        config,
        ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
      }) ??
      resolvePluginMetadataSnapshot({
        config,
        env,
        ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
        ...(params.allowWorkspaceScopedCurrent !== undefined
          ? { allowWorkspaceScopedCurrent: params.allowWorkspaceScopedCurrent }
          : {}),
      })
    );
  } catch {
    return undefined;
  }
}

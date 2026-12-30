import type { OpenClawConfig } from "../config/types.js";
import {
  normalizePluginId,
  normalizePluginsConfig,
  resolveEnableState,
  resolveSelectedContextEnginePluginIdFromConfig,
} from "../plugins/config-state.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getSelectedContextEngineOwner } from "../plugins/runtime/load-context-state.js";
import { defaultSlotIdForKey } from "../plugins/slots.js";
import { pluginIdFromContextEngineOwner } from "./registry-adoption.js";

export function resolveEffectiveContextEngineId(
  config: OpenClawConfig | undefined,
  registry: PluginRegistry,
): string {
  const plugins = normalizePluginsConfig(config?.plugins);
  const engineId = plugins.slots.contextEngine;
  const defaultEngineId = defaultSlotIdForKey("contextEngine");
  if (!engineId || engineId === defaultEngineId) {
    return defaultEngineId;
  }
  if (getSelectedContextEngineOwner(registry, engineId) === null) {
    return defaultEngineId;
  }
  const entry = registry.contextEngines.get(engineId);
  const pluginId = entry && pluginIdFromContextEngineOwner(entry.owner);
  if (pluginId) {
    return resolveSelectedContextEnginePluginIdFromConfig(plugins, engineId, [
      { id: pluginId, contextEngineIds: [engineId] },
    ])
      ? engineId
      : defaultEngineId;
  }
  const candidateId = normalizePluginId(engineId);
  return resolveEnableState(candidateId, "config", {
    ...plugins,
    contextEngineOwnerId: candidateId,
  }).enabled
    ? engineId
    : defaultEngineId;
}

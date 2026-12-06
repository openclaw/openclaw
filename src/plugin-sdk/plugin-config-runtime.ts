// Compatibility exports for plugins that still import the broad config runtime.
import type { OpenClawConfig } from "../config/types.js";
import { resolvePluginConfigObject } from "../plugins/config-snapshot-reader.js";

export {
  createNormalizedPluginsConfig as normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "../plugins/config-state.js";
export { mergeDeep } from "../infra/deep-merge.js";

export {
  createPluginConfigParser,
  resolvePluginConfigObject,
} from "../plugins/config-snapshot-reader.js";

/** Requires an already-resolved runtime config at plugin runtime boundaries. */
export function requireRuntimeConfig(config: OpenClawConfig, context: string): OpenClawConfig {
  if (config) {
    return config;
  }
  throw new Error(
    `${context} requires a resolved runtime config. Load and resolve config at the command or gateway boundary, then pass cfg through the runtime path.`,
  );
}

/** Resolves live plugin config through a loader, falling back to startup config when unavailable. */
export function resolveLivePluginConfigObject(
  runtimeConfigLoader: (() => OpenClawConfig | undefined) | undefined,
  pluginId: string,
  startupPluginConfig?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (typeof runtimeConfigLoader !== "function") {
    return startupPluginConfig;
  }
  return resolvePluginConfigObject(runtimeConfigLoader(), pluginId);
}

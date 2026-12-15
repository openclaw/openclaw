import { loadOpenClawPlugins } from "./loader-runtime-load.js";
import type { PluginLoadOptions } from "./loader-types.js";
export { resolveCompatibleRuntimePluginRegistry } from "./active-runtime-registry.js";
export {
  clearPluginRegistryLoadCache,
  isPluginRegistryLoadInFlight,
  resolvePluginRegistryLoadCacheKey,
} from "./loader-cache.js";
export {
  resolveRuntimePluginRegistry,
  isAsyncPluginRegistryLoadBlocked,
  acquirePluginRegistryForInspection,
  loadAndActivateRootPluginRegistry,
  loadOpenClawPluginsAsync,
} from "./loader-runtime-load.js";

export function loadPluginRegistryHandle(options: PluginLoadOptions = {}) {
  return loadOpenClawPlugins({ ...options, activate: false });
}

export async function loadOpenClawPluginCliRegistry(options: PluginLoadOptions = {}) {
  return loadOpenClawPlugins({
    ...options,
    mode: "cli-metadata",
    activate: false,
  });
}

export { loadOpenClawPlugins };
export type { PluginLoadOptions };

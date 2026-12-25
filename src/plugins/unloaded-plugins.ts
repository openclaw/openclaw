import {
  createPluginActivationSource,
  resolveEffectivePluginActivationState,
} from "./config-state.js";
import { getActivePluginRegistry } from "./runtime.js";
import { getPluginRuntimeLoadContext } from "./runtime/load-context.js";

/** Enabled plugins that are not serving, including those refused before registration. */
export function listEnabledPluginsNotLoaded(): string[] {
  const registry = getActivePluginRegistry();
  if (!registry) {
    return [];
  }
  const context = getPluginRuntimeLoadContext(registry);
  const manifests = context?.manifestRegistry;
  const known = new Set(
    [...registry.plugins, ...(manifests?.plugins ?? [])].map((plugin) => plugin.id),
  );
  const activationSource =
    context && createPluginActivationSource({ config: context.activationSourceConfig });
  const refused = [...registry.diagnostics, ...(manifests?.diagnostics ?? [])].flatMap(
    ({ pluginId: id, rejectedOrigin: origin }) =>
      id &&
      origin &&
      !known.has(id) &&
      resolveEffectivePluginActivationState({
        id,
        origin,
        rootConfig: context?.config,
        activationSource,
        autoEnabledReason: context?.autoEnabledReasons[id]?.[0],
      }).enabled
        ? [id]
        : [],
  );
  const failed = registry.plugins.flatMap((plugin) =>
    plugin.status === "error" && plugin.enabled ? [plugin.id] : [],
  );
  return [...new Set([...failed, ...refused])];
}

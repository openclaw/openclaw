import type { ProviderPlugin } from "./types.js";

const projections = new WeakMap<ProviderPlugin, ProviderPlugin>();

export function projectRegisteredProvider(
  provider: ProviderPlugin,
  pluginId: string,
): ProviderPlugin {
  let projected = projections.get(provider);
  if (projected?.pluginId !== pluginId) {
    projected = Object.freeze(Object.assign({}, provider, { pluginId }));
    projections.set(provider, projected);
  }
  return projected;
}

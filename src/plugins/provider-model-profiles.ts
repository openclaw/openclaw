import type { ProviderModelProfilePolicy } from "../agents/model-profile.types.js";
import type { ProviderRuntimePluginHandle } from "./provider-hook-runtime.js";
import { resolveDirectBundledProviderPolicySurface } from "./provider-policy-surface.js";

export function resolveProviderModelProfilePolicy(params: {
  provider: string;
  runtimeHandle?: ProviderRuntimePluginHandle;
}): ProviderModelProfilePolicy | undefined {
  const plugin = params.runtimeHandle?.plugin;
  if (plugin?.resolveModelProfileClasses || plugin?.prepareModelProfileExtraParams) {
    return plugin;
  }
  const owner =
    plugin?.pluginId ?? plugin?.id ?? params.runtimeHandle?.providerOwner ?? params.provider;
  return resolveDirectBundledProviderPolicySurface(owner) ?? undefined;
}

import type { ProviderRuntimePluginHandle } from "./provider-hook-runtime.js";
import { resolveDirectBundledProviderPolicySurface } from "./provider-policy-surface.js";
import type { ProviderPolicySurface } from "./provider-policy-surface.types.js";

export type ProviderModelProfilePolicy = Pick<
  ProviderPolicySurface,
  "resolveModelProfileClasses" | "prepareModelProfileExtraParams"
>;

/** Bind the selected owner's pure policy once; callers carry it through preparation. */
export function resolveProviderModelProfilePolicy(params: {
  provider: string;
  runtimeHandle?: ProviderRuntimePluginHandle;
}): ProviderModelProfilePolicy | undefined {
  const plugin = params.runtimeHandle?.plugin;
  if (plugin?.resolveModelProfileClasses || plugin?.prepareModelProfileExtraParams) {
    return plugin;
  }
  // A missing runtime hook can still use the selected bundled owner's public
  // artifact. Do not scan manifests or activate providers from this path.
  const owner =
    plugin?.pluginId ?? plugin?.id ?? params.runtimeHandle?.providerOwner ?? params.provider;
  return resolveDirectBundledProviderPolicySurface(owner) ?? undefined;
}

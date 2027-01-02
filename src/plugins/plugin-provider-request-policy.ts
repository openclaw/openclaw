import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import type { PluginManifestProviderRequestProvider } from "./manifest-types.js";

export function normalizeManifestProviderRequestProvider(
  value: unknown,
): PluginManifestProviderRequestProvider | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const family = normalizeOptionalString(value.family);
  const compatibilityFamily =
    normalizeOptionalString(value.compatibilityFamily) === "moonshot" ? "moonshot" : undefined;
  const completions = isRecord(value.openAICompletions) ? value.openAICompletions : {};
  const { supportsStreamingUsage, honorConfiguredStreamingUsage } = completions;
  const openAICompletions = {
    ...(typeof supportsStreamingUsage === "boolean" ? { supportsStreamingUsage } : {}),
    ...(typeof honorConfiguredStreamingUsage === "boolean"
      ? { honorConfiguredStreamingUsage }
      : {}),
  };
  const providerRequest = {
    ...(family ? { family } : {}),
    ...(value.appliesToUsage === true ? { appliesToUsage: true } : {}),
    ...(compatibilityFamily ? { compatibilityFamily } : {}),
    ...(isRecord(value.modelParamsSchema) ? { modelParamsSchema: value.modelParamsSchema } : {}),
    ...(Object.keys(openAICompletions).length > 0 ? { openAICompletions } : {}),
  } satisfies PluginManifestProviderRequestProvider;
  return Object.keys(providerRequest).length > 0 ? providerRequest : undefined;
}

export function collectPluginProviderRequestOwners(plugins: readonly PluginManifestRecord[]) {
  const owners = new Map<
    string,
    { plugin: PluginManifestRecord; policy: PluginManifestProviderRequestProvider }
  >();
  for (const plugin of plugins) {
    for (const [provider, policy] of Object.entries(plugin.providerRequest?.providers ?? {})) {
      owners.set(provider, { plugin, policy });
    }
  }
  return owners;
}

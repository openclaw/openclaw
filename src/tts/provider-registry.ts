import type { OpenClawConfig } from "../config/types.js";
import { getActiveRuntimePluginRegistry } from "../plugins/active-runtime-registry.js";
import {
  resolvePluginCapabilityProvider,
  resolvePluginCapabilityProviders,
} from "../plugins/capability-provider-runtime.js";
import { buildCapabilityProviderIndex } from "../plugins/provider-registry-shared.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { createSpeechProviderRegistry } from "./provider-registry-core.js";
export { normalizeSpeechProviderId } from "./provider-registry-core.js";

const defaultSpeechProviderRegistry = createSpeechProviderRegistry({
  getProvider: (providerId, cfg) =>
    resolvePluginCapabilityProvider({
      key: "speechProviders",
      providerId,
      cfg,
    }),
  listProviders: (cfg) => resolvePluginCapabilityProviders({ key: "speechProviders", cfg }),
});

export const listSpeechProviders = defaultSpeechProviderRegistry.listSpeechProviders;
export function listLoadedSpeechProviders(_cfg?: OpenClawConfig): SpeechProviderPlugin[] {
  const providers = (getActiveRuntimePluginRegistry()?.speechProviders ?? []).map(
    (entry) => entry.provider,
  );
  return [...buildCapabilityProviderIndex(providers, "canonical").values()];
}
export const getSpeechProvider = defaultSpeechProviderRegistry.getSpeechProvider;
export const canonicalizeSpeechProviderId =
  defaultSpeechProviderRegistry.canonicalizeSpeechProviderId;

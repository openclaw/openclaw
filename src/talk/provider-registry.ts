import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolvePluginCapabilityProvider,
  resolvePluginCapabilityProviders,
} from "../plugins/capability-provider-runtime.js";
import {
  buildCapabilityProviderIndex,
  normalizeCapabilityProviderId as normalizeRealtimeVoiceProviderId,
} from "../plugins/provider-registry-shared.js";
import type { RealtimeVoiceProviderPlugin } from "../plugins/types.js";
import type { RealtimeVoiceProviderId } from "./provider-types.js";

type ProviderConfigs = Record<string, Record<string, unknown> | undefined>;
const VLLM_OMNI_DUPLEX = "vllm-omni-duplex";

export function resolveNamedRealtimeVoiceProvider(
  id: string,
  providerConfigs: ProviderConfigs | undefined,
  getRegistered: (id: string) => RealtimeVoiceProviderPlugin | undefined,
): RealtimeVoiceProviderPlugin | undefined {
  // Config entries explicitly opt into this wire adapter. Registered names and
  // aliases are resolved first, and instance credentials are never merged with it.
  const config = providerConfigs?.[id];
  if (config?.protocol !== VLLM_OMNI_DUPLEX) {
    return undefined;
  }
  const adapter = getRegistered(VLLM_OMNI_DUPLEX);
  if (!adapter) {
    return undefined;
  }
  return {
    ...adapter,
    id,
    label: id,
    defaultModel: normalizeOptionalString(config.model),
    aliases: undefined,
    autoSelectOrder: undefined,
  };
}

/**
 * Lists registered providers and explicitly configured endpoint instances.
 */
export function listRealtimeVoiceProviders(
  cfg?: OpenClawConfig,
  additionalProviderIds?: readonly string[],
  providerConfigs: ProviderConfigs | undefined = cfg?.talk?.realtime?.providers,
): RealtimeVoiceProviderPlugin[] {
  const providers = resolvePluginCapabilityProviders({
    key: "realtimeVoiceProviders",
    cfg,
    additionalProviderIds: Object.values(providerConfigs ?? {}).some(
      (config) => config?.protocol === VLLM_OMNI_DUPLEX,
    )
      ? [...(additionalProviderIds ?? []), VLLM_OMNI_DUPLEX]
      : additionalProviderIds,
  });
  const canonical = buildCapabilityProviderIndex(providers, "canonical");
  const names = buildCapabilityProviderIndex(providers, "aliases");
  return [
    ...canonical.values(),
    ...Object.keys(providerConfigs ?? {}).flatMap((id) => {
      if (id !== normalizeRealtimeVoiceProviderId(id) || names.has(id)) {
        return [];
      }
      const instance = resolveNamedRealtimeVoiceProvider(id, providerConfigs, (key) =>
        canonical.get(key),
      );
      return instance ? [instance] : [];
    }),
  ];
}

export function getRealtimeVoiceProvider(
  providerId: string | undefined,
  cfg?: OpenClawConfig,
  providerConfigs: ProviderConfigs | undefined = cfg?.talk?.realtime?.providers,
): RealtimeVoiceProviderPlugin | undefined {
  const normalized = normalizeRealtimeVoiceProviderId(providerId);
  if (!normalized) {
    return undefined;
  }
  const getRegistered = (id: string) =>
    resolvePluginCapabilityProvider({ key: "realtimeVoiceProviders", providerId: id, cfg });
  return (
    getRegistered(normalized) ??
    resolveNamedRealtimeVoiceProvider(normalized, providerConfigs, getRegistered)
  );
}

export function canonicalizeRealtimeVoiceProviderId(
  providerId: string | undefined,
  cfg?: OpenClawConfig,
): RealtimeVoiceProviderId | undefined {
  const normalized = normalizeRealtimeVoiceProviderId(providerId);
  if (!normalized) {
    return undefined;
  }
  // Unknown ids stay normalized so validation can report the same operator-facing value.
  return getRealtimeVoiceProvider(normalized, cfg)?.id ?? normalized;
}

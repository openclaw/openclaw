import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  resolveManifestDeclaredProviderAuthChoices,
  resolveManifestProviderAuthChoices,
} from "../../plugins/provider-auth-choices.js";
import { listProviderLoginOptions } from "../../plugins/provider-login-options.js";
import { groupPluginRecords } from "../../plugins/record-groups.js";
import {
  supportsSetupManualSecret,
  supportsSetupTextInference,
} from "../../system-agent/setup-inference-auth-options.js";
import type { ModelProviderCapability } from "./models-auth-status.types.js";

export function resolveModelProviderCapabilities(params: {
  config: OpenClawConfig;
  metadataSnapshot: PluginMetadataSnapshot;
  workspaceDir: string;
}): {
  capabilities: ModelProviderCapability[];
  resolveProvider: (provider: string) => string;
} {
  const lookup = {
    ...params,
    env: process.env,
    includeUntrustedWorkspacePlugins: false,
  };
  const resolveProvider = (provider: string) => resolveProviderIdForAuth(provider, lookup);
  const { providers, modelCatalogProviders } = params.metadataSnapshot.owners;
  const modelProviders = new Set(
    [...providers.keys(), ...modelCatalogProviders.keys()].map(resolveProvider),
  );
  const capabilities = new Map<string, ModelProviderCapability>();
  const loginChoices = resolveManifestDeclaredProviderAuthChoices({
    ...lookup,
    includeWorkspacePlugins: false,
  });
  const loginOptions = groupPluginRecords(listProviderLoginOptions(loginChoices), (option) =>
    resolveProvider(option.brandId),
  );
  for (const choice of resolveManifestProviderAuthChoices(lookup)) {
    const provider = resolveProvider(choice.providerId);
    if (!modelProviders.has(provider) || !supportsSetupTextInference(choice.onboardingScopes)) {
      continue;
    }
    const current = capabilities.get(provider);
    const apiKeySupported = choice.methodId === "api-key";
    const declared = loginOptions.get(provider) ?? [];
    const freeStart = declared.find((option) => option.free);
    const options = declared.filter((option) => !option.free);
    const hasKeyChoices = options.some(
      (option) => option.kind === "secret" && option.requiresSetup,
    );
    const configured =
      hasKeyChoices &&
      findNormalizedProviderValue(params.config.models?.providers, provider)?.baseUrl;
    const quickApiKeySetup =
      apiKeySupported &&
      supportsSetupManualSecret(choice) &&
      (!hasKeyChoices || Boolean(configured));
    const quickApiKeyGroupLabel =
      current?.quickApiKeyGroupLabel ?? (quickApiKeySetup ? choice.groupLabel : undefined);
    const quickApiKeyLabel =
      current?.quickApiKeyLabel ??
      (quickApiKeySetup && !hasKeyChoices ? choice.choiceLabel : undefined);
    const groupId = current?.groupId ?? choice.groupId?.trim();
    const providerLoginOptions = configured
      ? options.filter((option) => option.kind !== "secret" || !option.requiresSetup)
      : options;
    capabilities.set(provider, {
      provider,
      apiKeySupported: current?.apiKeySupported === true || apiKeySupported,
      quickApiKeySetup: current?.quickApiKeySetup === true || quickApiKeySetup,
      ...(quickApiKeyGroupLabel ? { quickApiKeyGroupLabel } : {}),
      ...(quickApiKeyLabel ? { quickApiKeyLabel } : {}),
      ...(groupId ? { groupId } : {}),
      ...(current?.featured || choice.onboardingFeatured === true ? { featured: true } : {}),
      ...(providerLoginOptions.length > 0 ? { loginOptions: providerLoginOptions } : {}),
      ...(freeStart ? { freeStart } : {}),
    });
  }
  return {
    capabilities: [...capabilities.values()].toSorted((a, b) =>
      a.provider.localeCompare(b.provider),
    ),
    resolveProvider,
  };
}

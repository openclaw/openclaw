import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  resolveManifestDeclaredProviderAuthChoices,
  resolveManifestProviderAuthChoices,
} from "../../plugins/provider-auth-choices.js";
import { listProviderLoginOptions } from "../../plugins/provider-login-options.js";
import { getProviderEnvVarsCore } from "../../secrets/provider-env-vars.js";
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
  const loginOptions = listProviderLoginOptions(loginChoices);
  for (const choice of resolveManifestProviderAuthChoices(lookup)) {
    const provider = resolveProvider(choice.providerId);
    // Setup descriptors also include tools and media-only services, not just model accounts.
    if (!modelProviders.has(provider) || !supportsSetupTextInference(choice.onboardingScopes)) {
      continue;
    }
    const current = capabilities.get(provider);
    const apiKeySupported = choice.methodId === "api-key";
    const quickApiKeySetup = apiKeySupported && supportsSetupManualSecret(choice);
    const quickApiKeyGroupLabel =
      current?.quickApiKeyGroupLabel ?? (quickApiKeySetup ? choice.groupLabel : undefined);
    const quickApiKeyLabel =
      current?.quickApiKeyLabel ?? (quickApiKeySetup ? choice.choiceLabel : undefined);
    const groupId = current?.groupId ?? choice.groupId?.trim();
    const secretNames =
      current?.secretNames ??
      (quickApiKeySetup ? [...(getProviderEnvVarsCore(provider, lookup) ?? [])] : []);
    const providerLoginOptions = loginOptions.filter(
      (option) => resolveProvider(option.brandId) === provider,
    );
    capabilities.set(provider, {
      provider,
      apiKeySupported: current?.apiKeySupported === true || apiKeySupported,
      quickApiKeySetup: current?.quickApiKeySetup === true || quickApiKeySetup,
      ...(secretNames.length > 0 ? { secretNames } : {}),
      ...(quickApiKeyGroupLabel ? { quickApiKeyGroupLabel } : {}),
      ...(quickApiKeyLabel ? { quickApiKeyLabel } : {}),
      ...(groupId ? { groupId } : {}),
      ...(current?.featured || choice.onboardingFeatured === true ? { featured: true } : {}),
      ...(providerLoginOptions.length > 0 ? { loginOptions: providerLoginOptions } : {}),
    });
  }
  return {
    capabilities: [...capabilities.values()].toSorted((a, b) =>
      a.provider.localeCompare(b.provider),
    ),
    resolveProvider,
  };
}

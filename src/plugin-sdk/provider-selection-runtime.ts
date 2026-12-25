import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";

export type AutoSelectableProvider = {
  id: string;
  aliases?: readonly string[];
  autoSelectOrder?: number;
};

export type ProviderSelection<TProvider> = {
  configuredProviderId?: string;
  missingConfiguredProvider: boolean;
  provider: TProvider | undefined;
};

export type ResolvedConfiguredProvider<TProvider, TConfig> =
  | {
      ok: true;
      configuredProviderId?: string;
      provider: TProvider;
      providerConfig: TConfig;
    }
  | {
      ok: false;
      code:
        | "missing-configured-provider"
        | "no-registered-provider"
        | "provider-not-configured"
        | "provider-unavailable";
      configuredProviderId?: string;
      provider?: TProvider;
    };

export function selectConfiguredOrAutoProvider<TProvider extends AutoSelectableProvider>(params: {
  configuredProviderId?: string;
  getConfiguredProvider: (providerId: string | undefined) => TProvider | undefined;
  listProviders: () => Iterable<TProvider>;
}): ProviderSelection<TProvider> {
  const configuredProviderId = normalizeOptionalString(params.configuredProviderId);
  const configuredProvider = configuredProviderId
    ? params.getConfiguredProvider(configuredProviderId)
    : undefined;

  if (configuredProviderId && !configuredProvider) {
    return {
      configuredProviderId,
      missingConfiguredProvider: true,
      provider: undefined,
    };
  }

  return {
    configuredProviderId,
    missingConfiguredProvider: false,
    provider: configuredProvider ?? selectFirstAutoProvider(params.listProviders()),
  };
}

export function resolveProviderRawConfig(params: {
  providerId: string;
  providerAliases?: readonly string[];
  configuredProviderId?: string;
  providerConfigs?: Record<string, Record<string, unknown> | undefined>;
}): Record<string, unknown> {
  const providerIds = params.configuredProviderId
    ? [params.providerId, params.configuredProviderId]
    : [...(params.providerAliases ?? []).toReversed(), params.providerId];
  return Object.fromEntries(
    providerIds.flatMap((providerId) => {
      const config = providerId ? params.providerConfigs?.[providerId] : undefined;
      return config && typeof config === "object" ? Object.entries(config) : [];
    }),
  );
}

type CapabilityProviderSelectionParams<TFullConfig, TProvider extends AutoSelectableProvider> = {
  configuredProviderId?: string;
  providerConfigs?: Record<string, Record<string, unknown> | undefined>;
  cfg: TFullConfig | undefined;
  cfgForResolve: TFullConfig;
  getConfiguredProvider: (providerId: string | undefined) => TProvider | undefined;
  listProviders: () => Iterable<TProvider>;
  isProviderAvailable?: (params: { provider: TProvider }) => boolean;
};

type ProviderConfigContext<TProvider, TFullConfig> = {
  provider: TProvider;
  cfg: TFullConfig;
  rawConfig: Record<string, unknown>;
};

type ProviderConfiguredContext<TProvider, TFullConfig, TConfig> = {
  provider: TProvider;
  cfg: TFullConfig | undefined;
  providerConfig: TConfig;
  selectedExplicitly: boolean;
};

function prepareProviderCandidates<TFullConfig, TProvider extends AutoSelectableProvider>(
  params: CapabilityProviderSelectionParams<TFullConfig, TProvider>,
) {
  const configuredProviderId = normalizeOptionalString(params.configuredProviderId);
  const provider = configuredProviderId
    ? params.getConfiguredProvider(configuredProviderId)
    : undefined;
  return {
    configuredProviderId,
    providers: configuredProviderId
      ? provider
        ? [provider]
        : []
      : [...params.listProviders()].toSorted(compareProviderAutoSelectOrder),
  };
}

function providerConfigContext<TFullConfig, TProvider extends AutoSelectableProvider>(
  params: CapabilityProviderSelectionParams<TFullConfig, TProvider>,
  provider: TProvider,
  configuredProviderId: string | undefined,
): ProviderConfigContext<TProvider, TFullConfig> {
  return {
    provider,
    cfg: params.cfgForResolve,
    rawConfig: resolveProviderRawConfig({
      providerId: provider.id,
      providerAliases: provider.aliases,
      configuredProviderId,
      providerConfigs: params.providerConfigs,
    }),
  };
}

/** @deprecated Use resolveConfiguredCapabilityProviderAsync when providers resolve stored credentials. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function resolveConfiguredCapabilityProvider<
  TConfig,
  TFullConfig,
  TProvider extends AutoSelectableProvider,
>(
  params: CapabilityProviderSelectionParams<TFullConfig, TProvider> & {
    resolveProviderConfig: (params: ProviderConfigContext<TProvider, TFullConfig>) => TConfig;
    isProviderConfigured: (
      params: ProviderConfiguredContext<TProvider, TFullConfig, TConfig>,
    ) => boolean;
  },
): ResolvedConfiguredProvider<TProvider, TConfig> {
  warnPluginSdkDeprecation({
    family: "provider-selection",
    method: "resolveConfiguredCapabilityProvider",
    replacement: "await resolveConfiguredCapabilityProviderAsync()",
  });
  const { configuredProviderId, providers } = prepareProviderCandidates(params);
  const selectedExplicitly = configuredProviderId !== undefined;
  if (providers.length === 0) {
    return {
      ok: false,
      code: configuredProviderId ? "missing-configured-provider" : "no-registered-provider",
      ...(configuredProviderId ? { configuredProviderId } : {}),
    };
  }

  let firstUnavailable: TProvider | undefined;
  let firstUnconfigured: TProvider | undefined;
  for (const provider of providers) {
    if (
      !configuredProviderId &&
      params.isProviderAvailable &&
      !params.isProviderAvailable({ provider })
    ) {
      firstUnavailable ??= provider;
      continue;
    }
    const providerConfig = params.resolveProviderConfig(
      providerConfigContext(params, provider, configuredProviderId),
    );
    if (
      params.isProviderConfigured({ provider, cfg: params.cfg, providerConfig, selectedExplicitly })
    ) {
      return { ok: true, configuredProviderId, provider, providerConfig };
    }
    if (configuredProviderId) {
      return { ok: false, code: "provider-not-configured", configuredProviderId, provider };
    }
    firstUnconfigured ??= provider;
  }

  return {
    ok: false,
    code:
      !firstUnconfigured && firstUnavailable ? "provider-unavailable" : "provider-not-configured",
    provider: firstUnconfigured ?? firstUnavailable,
  };
}

export async function resolveConfiguredCapabilityProviderAsync<
  TConfig,
  TFullConfig,
  TProvider extends AutoSelectableProvider,
>(
  params: CapabilityProviderSelectionParams<TFullConfig, TProvider> & {
    resolveProviderConfig: (
      params: ProviderConfigContext<TProvider, TFullConfig>,
    ) => TConfig | Promise<TConfig>;
    isProviderConfigured: (
      params: ProviderConfiguredContext<TProvider, TFullConfig, TConfig>,
    ) => boolean | Promise<boolean>;
  },
): Promise<ResolvedConfiguredProvider<TProvider, TConfig>> {
  const { configuredProviderId, providers } = prepareProviderCandidates(params);
  const selectedExplicitly = configuredProviderId !== undefined;
  if (providers.length === 0) {
    return {
      ok: false,
      code: configuredProviderId ? "missing-configured-provider" : "no-registered-provider",
      ...(configuredProviderId ? { configuredProviderId } : {}),
    };
  }

  let firstUnavailable: TProvider | undefined;
  let firstUnconfigured: TProvider | undefined;
  for (const provider of providers) {
    if (
      !configuredProviderId &&
      params.isProviderAvailable &&
      !params.isProviderAvailable({ provider })
    ) {
      firstUnavailable ??= provider;
      continue;
    }
    const providerConfig = await params.resolveProviderConfig(
      providerConfigContext(params, provider, configuredProviderId),
    );
    if (
      await params.isProviderConfigured({
        provider,
        cfg: params.cfg,
        providerConfig,
        selectedExplicitly,
      })
    ) {
      return { ok: true, configuredProviderId, provider, providerConfig };
    }
    if (configuredProviderId) {
      return { ok: false, code: "provider-not-configured", configuredProviderId, provider };
    }
    firstUnconfigured ??= provider;
  }

  return {
    ok: false,
    code:
      !firstUnconfigured && firstUnavailable ? "provider-unavailable" : "provider-not-configured",
    provider: firstUnconfigured ?? firstUnavailable,
  };
}

function compareProviderAutoSelectOrder<TProvider extends AutoSelectableProvider>(
  left: TProvider,
  right: TProvider,
): number {
  return (
    (left.autoSelectOrder ?? Number.MAX_SAFE_INTEGER) -
    (right.autoSelectOrder ?? Number.MAX_SAFE_INTEGER)
  );
}

function selectFirstAutoProvider<TProvider extends AutoSelectableProvider>(
  providers: Iterable<TProvider>,
): TProvider | undefined {
  let selected: TProvider | undefined;
  for (const provider of providers) {
    if (!selected || compareProviderAutoSelectOrder(provider, selected) < 0) {
      selected = provider;
    }
  }
  return selected;
}

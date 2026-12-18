import { isIPv4 } from "node:net";
import type {
  ProviderCatalogContext,
  ProviderCatalogResult,
} from "openclaw/plugin-sdk/plugin-entry";
import { runLiveProviderCatalog } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type {
  ModelProviderConfig,
  ProviderPlugin,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  coerceSecretRef,
  normalizeResolvedSecretInputString,
} from "openclaw/plugin-sdk/secret-input";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isHostedOllamaCloud,
  OLLAMA_DEFAULT_API_KEY,
  OLLAMA_DEFAULT_BASE_URL,
} from "./defaults.js";
import { findAvailableOllamaModelName, normalizeOllamaWireModelId } from "./model-id.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import { type OllamaListingObserver, resolveOllamaApiBase } from "./provider-models.js";

export const OLLAMA_PROVIDER_ID = "ollama";
export { OLLAMA_DEFAULT_API_KEY } from "./defaults.js";

export type OllamaPluginConfig = {
  discovery?: {
    enabled?: boolean;
  };
  nodeInference?: {
    enabled?: boolean;
  };
};

type OllamaDiscoveryContext = {
  providerIds?: readonly string[];
  config: {
    models?: {
      providers?: Record<string, Partial<ModelProviderConfig> | undefined>;
    };
  };
  env: NodeJS.ProcessEnv;
  resolveProviderApiKey: (
    providerId: string,
    options?: Parameters<ProviderCatalogContext["resolveProviderApiKey"]>[1],
  ) => {
    apiKey?: unknown;
    discoveryApiKey?: unknown;
    profileId?: string;
  };
};

export const getUnlistedOllamaConfiguredModelIds: NonNullable<
  NonNullable<ProviderPlugin["catalog"]>["getUnlistedConfiguredModelIds"]
> = (catalog, configuredModels) =>
  configuredModels
    .filter(
      (model) =>
        model.provider === OLLAMA_PROVIDER_ID &&
        (!model.baseUrl ||
          resolveOllamaApiBase(model.baseUrl) === resolveOllamaApiBase(catalog.baseUrl)) &&
        !findAvailableOllamaModelName(model.modelId, catalog.modelIds) &&
        !findAvailableOllamaModelName(normalizeOllamaWireModelId(model.modelId), catalog.modelIds),
    )
    .map((model) => model.modelId);

export function readOllamaStringValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return normalizeOptionalString(value);
  }
  if (value && typeof value === "object" && "value" in value) {
    return normalizeOptionalString((value as { value?: unknown }).value);
  }
  return undefined;
}

export function isOllamaApiKeyMarker(value: string | undefined): boolean {
  return value === "OLLAMA_API_KEY" || value === OLLAMA_DEFAULT_API_KEY;
}

export function resolveOllamaRuntimeBaseUrl(params: {
  api?: ModelProviderConfig["api"];
  configuredBaseUrl?: string;
  discoveredBaseUrl: string;
}): string {
  if (params.configuredBaseUrl && params.api && params.api !== "ollama") {
    return params.configuredBaseUrl;
  }
  return params.discoveredBaseUrl;
}

const LOCAL_OLLAMA_HOSTNAMES = new Set([
  "localhost",
  "0.0.0.0",
  "::1",
  "::",
  "docker.orb.internal",
  "host.docker.internal",
  "host.orb.internal",
]);
const LOOPBACK_OLLAMA_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "::"]);

function isIpv4PrivateRange(host: string): boolean {
  const [firstOctet, secondOctet] = host.split(".");
  return (
    isIPv4(host) &&
    (firstOctet === "10" ||
      (firstOctet === "172" && Number(secondOctet) >= 16 && Number(secondOctet) <= 31) ||
      (firstOctet === "192" && secondOctet === "168"))
  );
}

function isIpv6LocalRange(host: string): boolean {
  const lower = host.toLowerCase();
  return /^fe[89ab][0-9a-f]:/.test(lower) || /^f[cd][0-9a-f]{2}:/.test(lower);
}

export function isLocalOllamaBaseUrl(baseUrl: string | undefined | null): boolean {
  if (!baseUrl) {
    return true;
  }
  const host = readOllamaHostname(baseUrl);
  if (host === undefined) {
    return false;
  }
  return (
    LOCAL_OLLAMA_HOSTNAMES.has(host) ||
    isLoopbackHost(host) ||
    host.endsWith(".local") ||
    isIpv4PrivateRange(host) ||
    isIpv6LocalRange(host) ||
    (!host.includes(".") && !host.includes(":"))
  );
}

function isLoopbackOllamaBaseUrl(baseUrl: string | undefined | null): boolean {
  if (!baseUrl) {
    return true;
  }
  const host = readOllamaHostname(baseUrl);
  return host !== undefined && (LOOPBACK_OLLAMA_HOSTNAMES.has(host) || isLoopbackHost(host));
}

function readOllamaHostname(baseUrl: string): string | undefined {
  const host = URL.parse(baseUrl)?.hostname.toLowerCase();
  return host?.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function hasExplicitRemoteOllamaApiProvider(
  providers: Record<string, Partial<ModelProviderConfig> | undefined> | undefined,
): boolean {
  if (!providers) {
    return false;
  }
  for (const [providerId, provider] of Object.entries(providers)) {
    if (providerId === OLLAMA_PROVIDER_ID || !provider) {
      continue;
    }
    if (normalizeOptionalString(provider.api)?.toLowerCase() !== "ollama") {
      continue;
    }
    const baseUrl = readProviderBaseUrl(provider);
    if (baseUrl && !isLoopbackOllamaBaseUrl(baseUrl)) {
      return true;
    }
  }
  return false;
}

export function shouldUseSyntheticOllamaAuth(
  providerConfig: Partial<ModelProviderConfig> | undefined,
): boolean {
  const apiKey = readOllamaStringValue(providerConfig?.apiKey);
  if (
    coerceSecretRef(providerConfig?.apiKey) ||
    (apiKey && !isOllamaApiKeyMarker(apiKey)) ||
    !hasMeaningfulExplicitOllamaConfig(providerConfig)
  ) {
    return false;
  }
  return isLocalOllamaBaseUrl(readProviderBaseUrl(providerConfig));
}

function hasMeaningfulExplicitOllamaConfig(
  providerConfig: Partial<ModelProviderConfig> | undefined,
): boolean {
  if (!providerConfig) {
    return false;
  }
  if (providerConfig.models?.length) {
    return true;
  }
  const baseUrl = readProviderBaseUrl(providerConfig);
  if (baseUrl) {
    return resolveOllamaApiBase(baseUrl) !== OLLAMA_DEFAULT_BASE_URL;
  }
  return Boolean(
    readOllamaStringValue(providerConfig.apiKey) ||
    providerConfig.auth ||
    providerConfig.authHeader !== undefined ||
    (providerConfig.headers && Object.keys(providerConfig.headers).length > 0) ||
    providerConfig.request ||
    providerConfig.injectNumCtxForOpenAICompat !== undefined,
  );
}

export async function resolveOllamaDiscoveryResult(params: {
  ctx: OllamaDiscoveryContext;
  pluginConfig: OllamaPluginConfig;
  buildProvider: (
    configuredBaseUrl?: string,
    opts?: {
      apiKey?: string;
      headers?: Record<string, string>;
      discoveryMode?: "strict";
      onListedModels?: OllamaListingObserver;
    },
  ) => Promise<ModelProviderConfig>;
}): Promise<ProviderCatalogResult> {
  if (params.ctx.providerIds && !params.ctx.providerIds.includes(OLLAMA_PROVIDER_ID)) {
    return null;
  }
  const explicit = params.ctx.config.models?.providers?.ollama;
  const hasExplicitModels = Boolean(explicit?.models?.length);
  const hasMeaningfulExplicitConfig = hasMeaningfulExplicitOllamaConfig(explicit);
  const hasRemoteOllamaApiProvider = hasExplicitRemoteOllamaApiProvider(
    params.ctx.config.models?.providers,
  );
  const configuredBaseUrl = readProviderBaseUrl(explicit);
  const skipDiscovery =
    params.pluginConfig.discovery?.enabled === false ||
    Boolean(configuredBaseUrl && isHostedOllamaCloud(configuredBaseUrl));
  if (skipDiscovery && !hasExplicitModels) {
    return null;
  }
  const resolvedOllamaAuth = params.ctx.resolveProviderApiKey(OLLAMA_PROVIDER_ID, {
    baseUrl: resolveOllamaApiBase(configuredBaseUrl),
  });
  const ollamaKey = resolvedOllamaAuth.apiKey;
  const hasOllamaDiscoveryOptIn = typeof ollamaKey === "string" && ollamaKey.trim().length > 0;
  const env = params.ctx.env;
  const configuredApiKey = explicit?.apiKey;
  const resolveOllamaDiscoveryAuth = (): {
    apiKey?: ModelProviderConfig["apiKey"];
    discoveryApiKey?: string;
  } | null => {
    const envValue = normalizeOptionalString(env.OLLAMA_API_KEY);
    const resolvedApiKey = normalizeOptionalString(resolvedOllamaAuth.apiKey);
    const resolvedDiscoveryApiKey = normalizeOptionalString(resolvedOllamaAuth.discoveryApiKey);
    const explicitRef = coerceSecretRef(configuredApiKey);
    const explicitApiKey = explicitRef
      ? resolvedDiscoveryApiKey
      : readOllamaStringValue(configuredApiKey);
    if (explicitRef && !explicitApiKey) {
      return null;
    }
    if (explicitApiKey && (explicitRef || !isOllamaApiKeyMarker(explicitApiKey))) {
      return { apiKey: explicitRef ?? explicitApiKey, discoveryApiKey: explicitApiKey };
    }
    if (!isLocalOllamaBaseUrl(configuredBaseUrl)) {
      if (resolvedDiscoveryApiKey) {
        return { apiKey: resolvedApiKey, discoveryApiKey: resolvedDiscoveryApiKey };
      }
      if (resolvedApiKey && !isOllamaApiKeyMarker(resolvedApiKey)) {
        return { apiKey: resolvedApiKey, discoveryApiKey: resolvedApiKey };
      }
      return envValue && envValue !== OLLAMA_DEFAULT_API_KEY
        ? { apiKey: "OLLAMA_API_KEY", discoveryApiKey: envValue }
        : {};
    }
    if (resolvedApiKey && resolvedApiKey !== envValue && !isOllamaApiKeyMarker(resolvedApiKey)) {
      return { apiKey: resolvedApiKey, discoveryApiKey: resolvedDiscoveryApiKey ?? resolvedApiKey };
    }
    return { apiKey: OLLAMA_DEFAULT_API_KEY };
  };
  const auth = resolveOllamaDiscoveryAuth();
  if (!auth) {
    return null;
  }
  const { apiKey, discoveryApiKey } = auth;
  if (skipDiscovery && explicit) {
    const discoveredBaseUrl = resolveOllamaApiBase(configuredBaseUrl);
    const api = explicit.api ?? "ollama";
    return {
      provider: {
        ...explicit,
        models: explicit.models ?? [],
        baseUrl: resolveOllamaRuntimeBaseUrl({ api, configuredBaseUrl, discoveredBaseUrl }),
        api,
        ...(apiKey ? { apiKey } : {}),
      },
    };
  }
  if (!hasMeaningfulExplicitConfig && hasRemoteOllamaApiProvider) {
    return null;
  }
  if (!hasOllamaDiscoveryOptIn && !hasMeaningfulExplicitConfig) {
    return null;
  }
  return await runLiveProviderCatalog({
    providerId: OLLAMA_PROVIDER_ID,
    profileId: resolvedOllamaAuth.profileId,
    run: async () => {
      let modelIdCatalog: Parameters<OllamaListingObserver>[0] | undefined;
      const provider = await params.buildProvider(configuredBaseUrl, {
        onListedModels: (listing) => {
          modelIdCatalog = listing;
        },
        discoveryMode: "strict",
        ...(explicit?.headers
          ? {
              headers: Object.fromEntries(
                Object.entries(explicit.headers).flatMap(([name, value]) => {
                  const header = normalizeResolvedSecretInputString({
                    value,
                    path: `models.providers.ollama.headers[${JSON.stringify(name)}]`,
                  });
                  return header === undefined ? [] : [[name, header]];
                }),
              ),
            }
          : {}),
        ...(discoveryApiKey ? { apiKey: discoveryApiKey } : {}),
      });
      const api = explicit?.api ?? provider.api;
      const configuredModels = new Map(explicit?.models?.map((model) => [model.id, model]));
      const modelContextDefaults = new Map<
        string,
        { contextWindow?: number; contextTokens?: number }
      >();
      return {
        ...(modelIdCatalog
          ? {
              outcomes: [
                {
                  provider: OLLAMA_PROVIDER_ID,
                  profileId: resolvedOllamaAuth.profileId,
                  status: "ready" as const,
                  modelIdCatalog,
                },
              ],
            }
          : {}),
        provider: {
          ...provider,
          models: provider.models.flatMap((model) => {
            const configured = configuredModels.get(model.id);
            if (configured) {
              const sameEndpoint =
                !configured.baseUrl ||
                resolveOllamaApiBase(configured.baseUrl) === resolveOllamaApiBase(provider.baseUrl);
              if (!sameEndpoint) {
                return [];
              }
              const usesNativeApi = (configured.api ?? api) === "ollama";
              if (
                usesNativeApi &&
                (configured.contextWindow !== undefined || configured.contextTokens !== undefined)
              ) {
                modelContextDefaults.set(model.id, {
                  contextWindow: model.contextWindow,
                  contextTokens: model.contextTokens,
                });
              }
              const thinkingLevelMap =
                usesNativeApi && configured.thinkingLevelMap === undefined
                  ? model.thinkingLevelMap
                  : undefined;
              const contextWindow =
                usesNativeApi && configured.contextWindow === undefined
                  ? model.contextWindow
                  : undefined;
              const contextTokens =
                usesNativeApi &&
                configured.contextTokens === undefined &&
                model.contextTokens !== undefined
                  ? Math.min(model.contextTokens, configured.contextWindow ?? model.contextTokens)
                  : undefined;
              return thinkingLevelMap ||
                model.parameterCount !== undefined ||
                contextWindow !== undefined ||
                contextTokens !== undefined
                ? [
                    {
                      ...configured,
                      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
                      ...(contextWindow !== undefined ? { contextWindow } : {}),
                      ...(contextTokens !== undefined ? { contextTokens } : {}),
                      ...(model.parameterCount !== undefined
                        ? { parameterCount: model.parameterCount }
                        : {}),
                    },
                  ]
                : [];
            }
            return [
              api !== "ollama" && model.thinkingLevelMap
                ? Object.assign({}, model, { thinkingLevelMap: undefined })
                : model,
            ];
          }),
          baseUrl:
            configuredBaseUrl && resolveOllamaApiBase(configuredBaseUrl) === provider.baseUrl
              ? configuredBaseUrl
              : resolveOllamaRuntimeBaseUrl({
                  api,
                  configuredBaseUrl,
                  discoveredBaseUrl: provider.baseUrl,
                }),
          api,
          ...(apiKey ? { apiKey } : {}),
        },
        ...(modelContextDefaults.size ? { modelContextDefaults } : {}),
      };
    },
  });
}

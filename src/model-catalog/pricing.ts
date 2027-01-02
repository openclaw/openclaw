import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { MODEL_PRICING_SOURCES } from "@openclaw/model-catalog-core/model-catalog-pricing";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ModelCatalogCost } from "@openclaw/model-catalog-core/model-catalog-types";
import { findInlineModelMatch } from "../agents/embedded-agent-runner/model.configured-overrides.js";
import { normalizeProviderId } from "../agents/model-ref-shared.js";
import { createStaticProviderModelIdNormalizer } from "../agents/model-selection-normalize.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createInstalledPluginEnabledPredicate } from "../plugins/installed-plugin-index.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { getPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import {
  resolvePluginMetadataSnapshotAsync,
  type PluginMetadataSnapshot,
} from "../plugins/plugin-metadata-snapshot.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "../state/openclaw-state-db-async-lifecycle.js";
import { planEffectiveModelCatalogRows } from "./index.js";
import type { RemoteModelCatalogPrice, RemoteModelCatalogUpstreamPrice } from "./remote-bundle.js";
import { isRemoteModelCatalogRefreshEnabled } from "./remote-config.js";
import {
  getActiveRemoteModelCatalog,
  prepareRemoteModelCatalogStartupSnapshot,
  type ActiveRemoteModelCatalog,
} from "./remote-overlay.js";

type PricingValue = ModelCatalogCost;
type ExternalPricingPolicy = {
  external: boolean;
  authoritative: boolean;
  passthroughSources: readonly string[];
  priceAs?: string;
};
export type PricingContext = {
  config: OpenClawConfig;
  normalizeKey: (provider: string, model: string) => string;
  catalog: ReadonlyMap<string, PricingValue>;
  hosted: Readonly<Record<string, RemoteModelCatalogPrice>>;
  upstream: Readonly<Record<string, RemoteModelCatalogUpstreamPrice>>;
  normalizedHosted: ReadonlyMap<string, RemoteModelCatalogPrice>;
  policies: ReadonlyMap<string, ExternalPricingPolicy>;
  vendorKeys: ReadonlyMap<string, string | null>;
  fingerprint: string;
};

const EMPTY_CONFIG: OpenClawConfig = {};
const pricingContextByConfig = new WeakMap<
  OpenClawConfig,
  { absent?: PricingContext; catalogs: WeakMap<ActiveRemoteModelCatalog, PricingContext> }
>();

function readPricingContext(
  config: OpenClawConfig,
  catalog: ActiveRemoteModelCatalog | undefined,
): PricingContext | undefined {
  const contexts = pricingContextByConfig.get(config);
  return catalog ? contexts?.catalogs.get(catalog) : contexts?.absent;
}

function retainPricingContext(
  config: OpenClawConfig,
  catalog: ActiveRemoteModelCatalog | undefined,
  context: PricingContext,
): void {
  let contexts = pricingContextByConfig.get(config);
  if (!contexts) {
    contexts = { catalogs: new WeakMap() };
    pricingContextByConfig.set(config, contexts);
  }
  if (catalog) {
    contexts.catalogs.set(catalog, context);
  } else {
    contexts.absent = context;
  }
}

function activeManifestRegistry(
  snapshot: PluginMetadataSnapshot,
  config: OpenClawConfig,
): PluginManifestRegistry {
  if (config.plugins?.enabled === false) {
    return { plugins: [], diagnostics: [] };
  }
  const isEnabled = createInstalledPluginEnabledPredicate(snapshot.index.plugins, config);
  return {
    diagnostics: snapshot.manifestRegistry.diagnostics,
    plugins: snapshot.manifestRegistry.plugins.filter((plugin) => isEnabled(plugin.id)),
  };
}

function normalizedHostedKey(
  key: string,
  normalizeKey: PricingContext["normalizeKey"],
): string | undefined {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) {
    return undefined;
  }
  return normalizeKey(key.slice(0, slash), key.slice(slash + 1));
}

function buildPricingContext(
  config: OpenClawConfig,
  snapshot: PluginMetadataSnapshot | undefined,
): PricingContext {
  const registry = snapshot
    ? activeManifestRegistry(snapshot, config)
    : ({ plugins: [], diagnostics: [] } satisfies PluginManifestRegistry);
  const normalizeModel = createStaticProviderModelIdNormalizer({
    manifestPlugins: snapshot ?? [],
  });
  const normalizeKey = (provider: string, model: string) => {
    const providerId = normalizeProviderId(provider);
    return buildModelCatalogRef(providerId, normalizeModel(providerId, model.trim()));
  };
  const catalog = new Map<string, PricingValue>();
  const rowKeys = new Set<string>();
  for (const row of planEffectiveModelCatalogRows({ registry, config }).rows) {
    const ref = buildModelCatalogRef(row.provider, row.id);
    rowKeys.add(ref);
    if (row.cost) {
      catalog.set(ref, row.cost);
    }
  }
  const policies = new Map<string, ExternalPricingPolicy>();
  for (const plugin of registry.plugins) {
    for (const [provider, policy] of Object.entries(plugin.modelPricing?.providers ?? {})) {
      policies.set(provider, {
        external: policy.external !== false,
        authoritative: MODEL_PRICING_SOURCES.some(
          ({ id, authoritative }) => authoritative && Boolean(policy[id]),
        ),
        passthroughSources: MODEL_PRICING_SOURCES.flatMap(({ id }) => {
          const source = policy[id];
          return source && source.passthroughProviderModel ? [id] : [];
        }),
        ...(policy.priceAs ? { priceAs: policy.priceAs } : {}),
      });
    }
  }
  const vendors = new Set(
    registry.plugins.flatMap((plugin) =>
      Object.entries(plugin.modelCatalog?.providers ?? {}).flatMap(([provider, owned]) =>
        owned.family && normalizeProviderId(owned.family) === normalizeProviderId(provider)
          ? [normalizeProviderId(provider)]
          : [],
      ),
    ),
  );
  const vendorKeys = new Map<string, string | null>();
  for (const key of [...rowKeys].toSorted()) {
    const slash = key.indexOf("/");
    if (vendors.has(key.slice(0, slash))) {
      const id = key.slice(slash + 1);
      vendorKeys.set(id, vendorKeys.has(id) ? null : key);
    }
  }
  const remoteCatalog = snapshot ? getActiveRemoteModelCatalog(config) : undefined;
  const plannedProviders = new Set([...rowKeys].map((key) => key.slice(0, key.indexOf("/"))));
  const hosted = Object.fromEntries(
    Object.entries(remoteCatalog?.pricing ?? {}).map(([key, price]) =>
      price.explicit && !plannedProviders.has(key.slice(0, key.indexOf("/")))
        ? [key, { ...price, explicit: false }]
        : [key, price],
    ),
  );
  const upstream = remoteCatalog?.upstreamPricing ?? {};
  const policyFree: Array<[string, RemoteModelCatalogPrice]> = [
    ...Object.entries(hosted),
    ...Object.entries(upstream).flatMap(([key, { rates, passthroughOnly }]) =>
      passthroughOnly || !rates[0]
        ? []
        : [
            [key, { cost: rates[0].cost, explicit: false }] satisfies [
              string,
              RemoteModelCatalogPrice,
            ],
          ],
    ),
  ];
  const normalizedHosted = new Map<string, RemoteModelCatalogPrice>();
  for (const [key, pricing] of policyFree.toSorted(([a], [b]) => a.localeCompare(b))) {
    const normalized = normalizedHostedKey(key, normalizeKey);
    if (normalized && normalized !== key && rowKeys.has(normalized)) {
      continue;
    }
    if (normalized && !normalizedHosted.has(normalized)) {
      normalizedHosted.set(normalized, pricing);
    }
  }
  const fingerprint = JSON.stringify({
    catalog: [...catalog.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
    hosted: Object.entries(hosted).toSorted(([a], [b]) => a.localeCompare(b)),
    upstream: Object.entries(upstream).toSorted(([a], [b]) => a.localeCompare(b)),
    normalizedHosted: [...normalizedHosted.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
    policies: [...policies.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
    vendorKeys: [...vendorKeys.entries()],
    normalization: [...(snapshot?.owners.modelIdNormalizationPolicies ?? [])].toSorted(([a], [b]) =>
      a.localeCompare(b),
    ),
  });
  return {
    config,
    normalizeKey,
    catalog,
    hosted,
    upstream,
    normalizedHosted,
    policies,
    vendorKeys,
    fingerprint: createHash("sha256").update(fingerprint).digest("hex"),
  };
}

export async function prepareModelPricingContext(
  config: OpenClawConfig = EMPTY_CONFIG,
): Promise<PricingContext> {
  const existing = readPricingContext(config, getActiveRemoteModelCatalog(config));
  if (existing) {
    return existing;
  }
  const env = cloneEnvWithPlatformSemantics(process.env);
  const cache = getPluginCache();
  return withPluginCache(cache, async () => {
    let snapshot: PluginMetadataSnapshot | undefined;
    try {
      snapshot = await resolvePluginMetadataSnapshotAsync({
        config,
        env,
        allowWorkspaceScopedCurrent: true,
      });
    } catch (error) {
      if (isStateDatabaseReadAdmissionInvalidatedError(error)) {
        throw error;
      }
      snapshot = undefined;
    }
    if (snapshot && isRemoteModelCatalogRefreshEnabled(config)) {
      await prepareRemoteModelCatalogStartupSnapshot({ env });
    }
    const catalog = getActiveRemoteModelCatalog(config);
    let context = readPricingContext(config, catalog);
    if (!context) {
      context = buildPricingContext(config, snapshot);
      retainPricingContext(config, catalog, context);
    }
    return context;
  });
}

export function hasKnownPricing(pricing: PricingValue): boolean {
  return (
    Boolean(
      pricing.tieredPricing?.some(
        (tier) => tier.input > 0 || tier.output > 0 || tier.cacheRead > 0 || tier.cacheWrite > 0,
      ),
    ) ||
    (pricing.input ?? 0) > 0 ||
    (pricing.output ?? 0) > 0 ||
    (pricing.cacheRead ?? 0) > 0 ||
    (pricing.cacheWrite ?? 0) > 0
  );
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    return true;
  }
  const addressFamily = isIP(host);
  if (addressFamily === 6) {
    return (
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd")
    );
  }
  if (addressFamily === 4) {
    return (
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./u.test(host)
    );
  }
  return false;
}

function isPrivateOrLoopbackUrl(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  try {
    return isPrivateOrLoopbackHost(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function resolveModelPricing(
  context: PricingContext,
  key: string,
): PricingValue | undefined {
  const provider = key.slice(0, key.indexOf("/"));
  const modelId = key.slice(provider.length + 1);
  const providers = context.config.models?.providers;
  const model = providers && findInlineModelMatch({ providers, provider, modelId });
  if (isPrivateOrLoopbackUrl(model?.baseUrl) || hasPrivatePricingEndpoint(context, provider, key)) {
    return undefined;
  }
  const own = resolveProviderModelPricing(context, provider, key);
  if (own) {
    return own;
  }
  const policy = context.policies.get(provider);
  if (policy?.external === false) {
    return undefined;
  }
  const target = policy?.priceAs ?? context.vendorKeys.get(modelId)?.split("/", 1)[0];
  if (!target || target === provider) {
    return undefined;
  }
  const targetKey = context.normalizeKey(target, modelId);
  return hasPrivatePricingEndpoint(context, target, targetKey)
    ? undefined
    : resolveProviderModelPricing(context, target, targetKey);
}

function hasPrivatePricingEndpoint(
  context: PricingContext,
  provider: string,
  key: string,
): boolean {
  const providerConfig = context.config.models?.providers?.[provider];
  const configuredModel = providerConfig?.models?.find(
    (entry) => context.normalizeKey(provider, entry.id) === key,
  );
  return (
    isPrivateOrLoopbackUrl(configuredModel?.baseUrl) ||
    isPrivateOrLoopbackUrl(providerConfig?.baseUrl)
  );
}

function resolveProviderModelPricing(
  context: PricingContext,
  provider: string,
  key: string,
): PricingValue | undefined {
  const baseModel = /^openrouter\/([^:]+):(?:nitro|floor)$/u.exec(key)?.[1];
  const pricingKeys = baseModel ? [key, `openrouter/${baseModel}`] : [key];
  const policy = context.policies.get(provider);
  for (const pricingKey of pricingKeys) {
    const catalog = context.catalog.get(pricingKey);
    if (catalog && hasKnownPricing(catalog)) {
      return catalog;
    }
    if (policy?.external === false) {
      return undefined;
    }
    const vendorKey = policy?.passthroughSources.length
      ? pricingKey.slice(provider.length + 1)
      : undefined;
    const vendorRow = vendorKey ? context.catalog.get(vendorKey) : undefined;
    const passthrough =
      vendorRow && hasKnownPricing(vendorRow)
        ? vendorRow
        : vendorKey
          ? context.upstream[vendorKey]?.rates.find(({ source }) =>
              policy?.passthroughSources.includes(source),
            )?.cost
          : undefined;
    const hosted =
      context.hosted[pricingKey] ??
      (policy
        ? passthrough && { cost: passthrough, explicit: false }
        : context.normalizedHosted.get(pricingKey));
    if (
      hosted &&
      (!hosted.explicit || catalog) &&
      (hasKnownPricing(hosted.cost) || hosted.explicit || policy?.authoritative)
    ) {
      return hosted.cost;
    }
  }
  return undefined;
}

export function modelCatalogPricingFingerprint(context: PricingContext): string {
  const resolvedConfig = context.config;
  const configuredEndpoints = Object.entries(resolvedConfig.models?.providers ?? {})
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([provider, providerConfig]) => ({
      provider,
      baseUrl: providerConfig.baseUrl,
      models: (providerConfig.models ?? [])
        .map((model) => ({ id: model.id, baseUrl: model.baseUrl }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    }));
  const order = Object.keys(resolvedConfig.models?.providers ?? {});
  const pricing = context.fingerprint;
  return JSON.stringify({ policyVersion: 4, pricing, configuredEndpoints, order });
}

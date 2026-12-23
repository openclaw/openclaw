import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { hasMaterialPluginEntryConfig } from "../../../config/plugin-auto-enable.materialize.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
} from "../../../plugins/config-state.js";
import {
  resolveOfficialExternalProviderContractPluginIds,
  resolveOfficialExternalProviderPluginIds,
  resolveOfficialExternalProviderPluginIdsForEnv,
  resolveOfficialExternalWebProviderContractPluginIdsForEnv,
} from "../../../plugins/official-external-plugin-catalog.js";
import { findPluginConfigEntry } from "../../../plugins/plugin-config-trust.js";
import {
  resolveWebSearchInstallCatalogEntriesForEnv,
  resolveWebSearchInstallCatalogEntry,
} from "../../../plugins/web-search-install-catalog.js";
import {
  collectConfiguredMediaProviderSelectionIds,
  collectConfiguredModelProviderSelectionIds,
} from "./configured-provider-selection-ids.js";

function filterMoonshotEnvDiscovery(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  pluginIds: string[],
  selectedProviderIds?: ReadonlySet<string>,
): string[] {
  if (
    !env.KIMI_API_KEY?.trim() ||
    env.MOONSHOT_API_KEY?.trim() ||
    !pluginIds.includes("moonshot")
  ) {
    return pluginIds;
  }
  const plugins = normalizePluginsConfig(cfg.plugins);
  const kimi = resolveEffectivePluginActivationState({
    id: "kimi",
    origin: "global",
    config: plugins,
  });
  if (!kimi.enabled || plugins.allow.includes("moonshot")) {
    return pluginIds;
  }
  const providerIds = selectedProviderIds ?? collectConfiguredModelProviderSelectionIds(cfg);
  const selected = ["kimi", "kimi-code", "kimi-coding"].filter((id) => providerIds.has(id));
  const endpoints = selected
    .map((id) => findNormalizedProviderValue(cfg.models?.providers, id)?.baseUrl?.trim())
    .filter((value): value is string => Boolean(value));
  const kimiConfigured =
    endpoints.length === 0
      ? selected.length > 0 ||
        kimi.explicitlyEnabled ||
        hasMaterialPluginEntryConfig(findPluginConfigEntry(cfg.plugins?.entries, "kimi"))
      : endpoints.some((baseUrl) => {
          const url = URL.parse(baseUrl);
          return (
            (url?.origin === "https://api.kimi.com" || url?.origin === "https://api.kimi.ai") &&
            /^\/coding(?:\/v1)?\/?$/.test(url.pathname)
          );
        });
  return kimiConfigured ? pluginIds.filter((id) => id !== "moonshot") : pluginIds;
}

export function collectConfiguredOfficialProviderPluginIds(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const configuredProviderIds = collectConfiguredModelProviderSelectionIds(params.cfg);
  const configuredMediaProviderIds = collectConfiguredMediaProviderSelectionIds(params.cfg);
  const env = params.env ?? process.env;
  const pluginIds = new Set([
    ...resolveOfficialExternalProviderPluginIds({ providerIds: configuredProviderIds }),
    ...filterMoonshotEnvDiscovery(
      params.cfg,
      env,
      resolveOfficialExternalProviderPluginIdsForEnv(env),
      configuredProviderIds,
    ),
    ...resolveOfficialExternalProviderContractPluginIds({
      contract: "mediaUnderstandingProviders",
      providerIds: configuredMediaProviderIds,
    }),
    ...resolveOfficialExternalProviderContractPluginIds({
      contract: "speechProviders",
      providerIds: configuredProviderIds,
    }),
  ]);
  return [...pluginIds].toSorted((left, right) => left.localeCompare(right));
}

export function collectConfiguredWebSearchPluginIds(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  mode: "backfill" | "selected",
): string[] {
  const search = cfg.tools?.web?.search;
  if (search?.enabled === false) {
    return [];
  }
  const providerId =
    mode === "backfill"
      ? typeof search?.provider === "string"
        ? search.provider
        : undefined
      : normalizeOptionalLowercaseString(search?.provider);
  const entry =
    providerId !== undefined ? resolveWebSearchInstallCatalogEntry({ providerId }) : undefined;
  return [
    ...(entry?.pluginId ? [entry.pluginId] : []),
    ...(mode === "backfill" || !providerId
      ? filterMoonshotEnvDiscovery(
          cfg,
          env,
          resolveWebSearchInstallCatalogEntriesForEnv(env).map((candidate) => candidate.pluginId),
        )
      : []),
  ];
}

export function collectConfiguredWebFetchPluginIds(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): string[] {
  const webFetch = cfg.tools?.web?.fetch;
  if (webFetch?.enabled === false) {
    return [];
  }
  const providerId = normalizeOptionalLowercaseString(webFetch?.provider);
  return [
    ...(providerId
      ? resolveOfficialExternalProviderContractPluginIds({
          contract: "webFetchProviders",
          providerIds: new Set([providerId]),
        })
      : []),
    ...resolveOfficialExternalWebProviderContractPluginIdsForEnv({
      env,
    }),
  ];
}

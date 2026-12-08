import { normalizeModelCatalogProviderRows } from "@openclaw/model-catalog-core/model-catalog-normalize";
import {
  buildModelCatalogMergeKey,
  normalizeModelCatalogProviderId,
} from "@openclaw/model-catalog-core/model-catalog-refs";
import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import type {
  ModelCatalog,
  ModelCatalogDiscovery,
  ModelCatalogModel,
  ModelCatalogProvider,
  NormalizedModelCatalogRow,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeLowercaseStringOrEmpty } from "../../packages/normalization-core/src/string-coerce.js";
import { uniqueStrings } from "../../packages/normalization-core/src/string-normalization.js";
import { modelTransportRoutesMatch } from "../agents/model-compat-catalog.js";
import {
  copyProfileDefaultOrigins,
  mergeProfileDefaultOrigin,
} from "../plugins/provider-manifest-defaults.js";

function normalizeManifestProviderRows(
  params: Parameters<typeof normalizeModelCatalogProviderRows>[0],
) {
  return copyProfileDefaultOrigins(
    normalizeModelCatalogProviderRows(params),
    params.providerCatalog.models,
  );
}

type ManifestModelCatalogPlugin = {
  providerEndpoints?: readonly import("../plugins/manifest-types.js").PluginManifestProviderEndpoint[];
  id: string;
  providers?: readonly string[];
  contracts?: { readonly decisionProviders?: readonly string[] };
  modelCatalog?: Pick<
    ModelCatalog,
    "providers" | "aliases" | "suppressions" | "discovery" | "runtimeAugment"
  >;
};

type ManifestModelCatalogRegistry = {
  plugins: readonly ManifestModelCatalogPlugin[];
};

type ManifestModelCatalogPlanEntry = {
  provider: string;
  discovery?: ModelCatalogDiscovery;
  rows: readonly NormalizedModelCatalogRow[];
};

type ManifestModelCatalogConflict = {
  provider: string;
  modelId: string;
};

type ManifestModelCatalogPlan = {
  rows: readonly NormalizedModelCatalogRow[];
  entries: readonly ManifestModelCatalogPlanEntry[];
  conflicts: readonly ManifestModelCatalogConflict[];
};

export type ManifestModelCatalogSuppressionEntry = {
  pluginId: string;
  provider: string;
  model: string;
  mergeKey: string;
  reason?: string;
  retirement?: NonNullable<ModelCatalog["suppressions"]>[number]["retirement"];
  when?: NonNullable<ModelCatalog["suppressions"]>[number]["when"];
};

type ManifestModelCatalogSuppressionPlan = {
  suppressions: readonly ManifestModelCatalogSuppressionEntry[];
};

function inferenceForRoute(
  source: Pick<ModelCatalogModel, "inference" | "api" | "baseUrl">,
  target: Pick<ModelCatalogModel, "api" | "baseUrl">,
): ModelCatalogModel["inference"] {
  // Losing a route declaration must not make a decision-only row look like legacy chat.
  return source.inference && !modelTransportRoutesMatch(source, target)
    ? { chat: false }
    : source.inference;
}

function mergeRemoteModelWithTrustedTransport(
  remoteModel: ModelCatalogModel,
  trustedModel: ModelCatalogModel | undefined,
  trustedProvider: ModelCatalogProvider,
  remoteProvider: ModelCatalogProvider,
  effectiveProvider: ModelCatalogProvider,
): ModelCatalogModel {
  // Spread keeps an untrusted own `__proto__` key as data instead of invoking
  // Object.prototype's setter while trusted transport fields win explicitly.
  // The hosted schema carries no family; the bundled row keeps the exact id's family.
  // A hosted row published before a manifest gained a fact does not erase it: bundled
  // `thinkingLevelMap` and compat keys fill only what the hosted row omits. A bundled row that
  // owns its thinking profile keeps its map over a hosted row published before that ownership,
  // so the profile and its levels stay one unit.
  const bundledOwnsThinking =
    ownsThinkingProfile(trustedModel?.compat) && !ownsThinkingProfile(remoteModel.compat);
  const merged = {
    ...remoteModel,
    ...(trustedModel?.baseUrl ? { baseUrl: trustedModel.baseUrl } : {}),
    ...(trustedModel?.headers ? { headers: trustedModel.headers } : {}),
    ...(trustedModel?.family ? { family: trustedModel.family } : {}),
    ...(trustedModel?.thinkingLevelMap && (bundledOwnsThinking || !remoteModel.thinkingLevelMap)
      ? { thinkingLevelMap: trustedModel.thinkingLevelMap }
      : {}),
    ...(trustedModel?.compat
      ? {
          compat: mergeProfileDefaultOrigin(
            { ...trustedModel.compat, ...remoteModel.compat },
            trustedModel.compat,
            remoteModel.compat,
          ),
        }
      : {}),
  };
  const target = {
    api: merged.api ?? effectiveProvider.api,
    baseUrl: merged.baseUrl ?? effectiveProvider.baseUrl,
  };
  const inference = remoteModel.inference
    ? inferenceForRoute(
        {
          inference: remoteModel.inference,
          api: remoteModel.api ?? remoteProvider.api ?? trustedProvider.api,
          baseUrl:
            remoteModel.baseUrl ??
            remoteProvider.baseUrl ??
            trustedModel?.baseUrl ??
            trustedProvider.baseUrl,
        },
        target,
      )
    : trustedModel &&
      inferenceForRoute(
        {
          inference: trustedModel.inference,
          api: trustedModel.api ?? trustedProvider.api,
          baseUrl: trustedModel.baseUrl ?? trustedProvider.baseUrl,
        },
        target,
      );
  return { ...merged, ...(inference ? { inference } : {}) };
}

export function planManifestModelCatalogRows(params: {
  registry: ManifestModelCatalogRegistry;
  providerFilter?: string;
  providerFilters?: readonly string[];
  mergeKeyFilter?: ReadonlySet<string>;
  resolveRemoteProvider?: (provider: string) => ModelCatalogProvider | undefined;
  includeProvider?: (provider: string, plugin: ManifestModelCatalogPlugin) => boolean;
  selection?: "static";
}): ManifestModelCatalogPlan {
  const hasProviderFilter = Boolean(params.providerFilter) || params.providerFilters !== undefined;
  const providerFilters = hasProviderFilter
    ? new Set(
        [
          ...(params.providerFilter !== undefined ? [params.providerFilter] : []),
          ...(params.providerFilters ?? []),
        ]
          .map(normalizeModelCatalogProviderId)
          .filter(Boolean),
      )
    : undefined;
  const entries: ManifestModelCatalogPlanEntry[] = [];

  for (const plugin of params.registry.plugins) {
    const providers = plugin.modelCatalog?.providers;
    if (!providers) {
      continue;
    }
    const aliasesByTargetProvider = buildModelCatalogProviderAliasTargets(plugin);

    for (const [provider, providerCatalog] of Object.entries(providers)) {
      const normalizedProvider = normalizeModelCatalogProviderId(provider);
      if (!normalizedProvider) {
        continue;
      }
      const providerAliases = aliasesByTargetProvider.get(normalizedProvider) ?? [];
      const plannedProviders = providerFilters
        ? uniqueStrings([normalizedProvider, ...providerAliases]).filter((candidateProvider) =>
            providerFilters.has(candidateProvider),
          )
        : [normalizedProvider];
      if (plannedProviders.length === 0) {
        continue;
      }
      const remoteProvider = params.resolveRemoteProvider?.(normalizedProvider);
      for (const plannedProvider of plannedProviders) {
        if (params.includeProvider?.(plannedProvider, plugin) === false) {
          continue;
        }
        const mergeKeyFilter = params.mergeKeyFilter;
        const selectModels = (models: ModelCatalogModel[]) =>
          mergeKeyFilter
            ? models.filter((model) =>
                mergeKeyFilter.has(buildModelCatalogMergeKey(plannedProvider, model.id)),
              )
            : models;
        const manifestModels = selectModels(providerCatalog.models);
        const remoteModels = remoteProvider ? selectModels(remoteProvider.models) : [];
        const remoteModelIds = remoteModels.length
          ? new Set(remoteModels.map((model) => model.id))
          : undefined;
        const providerDefaults = (() => {
          if (!remoteProvider) {
            return providerCatalog;
          }
          const {
            alternateBaseUrls: trustedAlternateBaseUrls,
            ...trustedProviderWithoutAlternates
          } = providerCatalog;
          const { alternateBaseUrls: _remoteAlternates, ...remoteWithoutAlternates } =
            remoteProvider;
          const keepAlternateBaseUrls =
            Boolean(trustedAlternateBaseUrls?.length) &&
            (!remoteProvider.api || remoteProvider.api === providerCatalog.api);
          return {
            ...trustedProviderWithoutAlternates,
            ...remoteWithoutAlternates,
            ...(providerCatalog.baseUrl ? { baseUrl: providerCatalog.baseUrl } : {}),
            ...(keepAlternateBaseUrls ? { alternateBaseUrls: trustedAlternateBaseUrls } : {}),
            ...(providerCatalog.headers ? { headers: providerCatalog.headers } : {}),
          };
        })();
        let rows = normalizeManifestProviderRows({
          provider: plannedProvider,
          providerCatalog: {
            ...providerDefaults,
            models: manifestModels
              .filter((model) => !remoteModelIds?.has(model.id))
              .map((model) => {
                const inference = inferenceForRoute(
                  {
                    inference: model.inference,
                    api: model.api ?? providerCatalog.api,
                    baseUrl: model.baseUrl ?? providerCatalog.baseUrl,
                  },
                  {
                    api: model.api ?? providerDefaults.api,
                    baseUrl: model.baseUrl ?? providerDefaults.baseUrl,
                  },
                );
                return inference === model.inference
                  ? model
                  : Object.assign({}, model, { inference });
              }),
          },
          source: "manifest",
        });
        if (remoteProvider && remoteModels.length > 0) {
          const manifestModelsById = new Map(manifestModels.map((model) => [model.id, model]));
          rows = rows.concat(
            normalizeManifestProviderRows({
              provider: plannedProvider,
              providerCatalog: {
                ...providerDefaults,
                models: remoteModels.map((model) =>
                  mergeRemoteModelWithTrustedTransport(
                    model,
                    manifestModelsById.get(model.id),
                    providerCatalog,
                    remoteProvider,
                    providerDefaults,
                  ),
                ),
              },
              source: "runtime-refresh",
            }),
          );
          // Both normalizers return owned sorted arrays; only a real overlay needs merging.
          rows.sort((left, right) => left.id.localeCompare(right.id));
        }
        if (rows.length === 0) {
          continue;
        }
        const alias = plugin.modelCatalog?.aliases?.[plannedProvider];
        entries.push({
          provider: plannedProvider,
          discovery: plugin.modelCatalog?.discovery?.[normalizedProvider],
          rows: alias
            ? rows.map((row) => {
                const dropAlternates =
                  Boolean(alias.baseUrl) || (Boolean(alias.api) && alias.api !== row.api);
                const { alternateBaseUrls: _droppedAlternates, ...rowWithoutAlternates } = row;
                const routed = {
                  ...(dropAlternates ? rowWithoutAlternates : row),
                  ...(alias.api ? { api: alias.api } : {}),
                  ...(alias.baseUrl ? { baseUrl: alias.baseUrl } : {}),
                };
                const inference = inferenceForRoute(row, routed);
                return { ...routed, ...(inference ? { inference } : {}) };
              })
            : rows,
        });
      }
    }
  }

  const seenRows = new Map<
    string,
    {
      row: NormalizedModelCatalogRow;
      discovery: ModelCatalogDiscovery | undefined;
    }
  >();
  const conflicts = new Map<string, ManifestModelCatalogConflict>();
  for (const entry of entries) {
    for (const row of entry.rows) {
      const seen = seenRows.get(row.mergeKey);
      if (seen) {
        // Conflicting plugin-owned declarations are dropped entirely so no
        // plugin silently wins another plugin's model ref in the merged catalog.
        if (!conflicts.has(row.mergeKey)) {
          conflicts.set(row.mergeKey, {
            provider: seen.row.provider,
            modelId: seen.row.id,
          });
        }
        continue;
      }
      seenRows.set(row.mergeKey, {
        row,
        discovery: entry.discovery,
      });
    }
  }

  const rows: NormalizedModelCatalogRow[] = [];
  for (const { row, discovery } of seenRows.values()) {
    if (conflicts.has(row.mergeKey) || (params.selection === "static" && discovery !== "static")) {
      continue;
    }
    rows.push(row);
  }

  rows.sort(
    (left, right) => left.provider.localeCompare(right.provider) || left.id.localeCompare(right.id),
  );
  return {
    entries,
    conflicts: [...conflicts.values()],
    rows,
  };
}

// Matches manifest catalog normalization: Decision-only providers own their rows too.
function buildOwnedProviderSet(plugin: ManifestModelCatalogPlugin): ReadonlySet<string> {
  return new Set(
    [...(plugin.providers ?? []), ...(plugin.contracts?.decisionProviders ?? [])]
      .map(normalizeModelCatalogProviderId)
      .filter(Boolean),
  );
}

export function buildModelCatalogProviderAliasTargets(
  plugin: ManifestModelCatalogPlugin,
): ReadonlyMap<string, readonly string[]> {
  const ownedProviders = buildOwnedProviderSet(plugin);
  const aliasesByTargetProvider = new Map<string, string[]>();
  for (const [rawAlias, alias] of Object.entries(plugin.modelCatalog?.aliases ?? {})) {
    const aliasProvider = normalizeModelCatalogProviderId(rawAlias);
    const targetProvider = normalizeModelCatalogProviderId(alias.provider);
    // Aliases are honored only when they point at a provider this plugin owns.
    if (!aliasProvider || !targetProvider || !ownedProviders.has(targetProvider)) {
      continue;
    }
    const aliases = aliasesByTargetProvider.get(targetProvider) ?? [];
    aliases.push(aliasProvider);
    aliasesByTargetProvider.set(targetProvider, aliases);
  }
  return aliasesByTargetProvider;
}

function buildModelCatalogProviderRefs(plugin: ManifestModelCatalogPlugin): ReadonlySet<string> {
  const refs = new Set(buildOwnedProviderSet(plugin));
  for (const aliases of buildModelCatalogProviderAliasTargets(plugin).values()) {
    for (const alias of aliases) {
      refs.add(alias);
    }
  }
  return refs;
}

export function planManifestModelCatalogSuppressions(params: {
  registry: ManifestModelCatalogRegistry;
  providerFilter?: string;
  modelFilter?: string;
}): ManifestModelCatalogSuppressionPlan {
  const providerFilter = params.providerFilter
    ? normalizeModelCatalogProviderId(params.providerFilter)
    : undefined;
  const modelFilter = params.modelFilter
    ? normalizeLowercaseStringOrEmpty(params.modelFilter)
    : undefined;
  const suppressions: ManifestModelCatalogSuppressionEntry[] = [];
  for (const plugin of params.registry.plugins) {
    let providerRefs: ReadonlySet<string> | undefined;
    for (const suppression of plugin.modelCatalog?.suppressions ?? []) {
      const provider = normalizeModelCatalogProviderId(suppression.provider);
      const model = normalizeLowercaseStringOrEmpty(suppression.model);
      if (!provider || !model) {
        continue;
      }
      if (providerFilter && provider !== providerFilter) {
        continue;
      }
      if (modelFilter && model !== modelFilter) {
        continue;
      }
      // Suppressions can affect owned providers and their declared aliases only;
      // otherwise one plugin could hide another plugin's catalog entries.
      providerRefs ??= buildModelCatalogProviderRefs(plugin);
      if (!providerRefs.has(provider)) {
        continue;
      }
      suppressions.push({
        pluginId: plugin.id,
        provider,
        model,
        mergeKey: buildModelCatalogMergeKey(provider, model),
        ...(suppression.reason ? { reason: suppression.reason } : {}),
        ...(suppression.retirement ? { retirement: suppression.retirement } : {}),
        ...(suppression.when ? { when: suppression.when } : {}),
      });
    }
  }
  suppressions.sort(
    (left, right) =>
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model) ||
      left.pluginId.localeCompare(right.pluginId),
  );
  return { suppressions };
}

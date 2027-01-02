import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { stripSelfProviderModelPrefix } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  createModelProviderRouteOverrideResolver,
  resolveMergedModelProviderConfig,
  resolveMergedModelProviderEntry,
} from "../config/model-provider-config.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderModelRouteSource } from "../plugin-sdk/provider-model-types.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { createProviderModelRoutesResolver } from "../plugins/provider-model-routes.js";
import { getProviderOwnerIndex } from "../plugins/provider-owner-index.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { dedupeByKey, indexFirstByKey } from "../shared/dedupe-by-key.js";
import { modelKey as pickerModelKey } from "../shared/model-key.js";
import {
  resolveAgentDir,
  resolveNativeModelPrimary,
  resolveAgentWorkspaceDir,
} from "./agent-scope.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveAgentHarnessAutoSelectionHint } from "./harness/auto-selection.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { resolveSharedNativeLoginRoute } from "./harness/support.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import { supportsExplicitNoAuthApi } from "./model-auth-markers.js";
import { resolveSelectedModelCredential } from "./model-auth-selected-credential.js";
import { createModelCatalogIdentityKeyResolver } from "./model-catalog-lookup.js";
import {
  projectModelCatalogEntryForRoute,
  createConfiguredModelCatalogOverridesResolver,
  type ModelCatalogRouteProjection,
} from "./model-catalog-route.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { hasAuthoredProviderRequestParams } from "./model-extra-params.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import type { ModelRef } from "./model-ref-shared.js";
import { buildConfiguredModelCatalog as buildInventoryCatalog } from "./model-selection-shared.js";
import {
  createModelVisibilityPolicy,
  RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
} from "./model-visibility-policy.js";

type ModelCatalogBrowseView = "default" | "configured" | "provider-config" | "all";

export function selectModelCatalogRuntimeEntry(params: {
  entry: ModelCatalogEntry;
  routeVariants: readonly ModelCatalogEntry[];
  runtimeId: string;
  allowApiFallback?: boolean;
}): { entry: ModelCatalogEntry; variants: ModelCatalogEntry[] } {
  const keyOf = createModelCatalogIdentityKeyResolver();
  const key = keyOf(params.entry);
  const observed = params.routeVariants.filter((variant) => keyOf(variant) === key);
  return selectRuntimeEntry(params, observed);
}

function selectRuntimeEntry(
  params: Omit<Parameters<typeof selectModelCatalogRuntimeEntry>[0], "routeVariants">,
  observed: readonly ModelCatalogEntry[],
): ReturnType<typeof selectModelCatalogRuntimeEntry> {
  const variants = (observed.length ? observed : [params.entry])
    .filter((variant) =>
      variant.nativeRuntime
        ? variant.nativeRuntime === params.runtimeId
        : params.allowApiFallback !== false ||
          ["openclaw", "auto", params.entry.provider].includes(params.runtimeId),
    )
    .toSorted(
      (a, b) =>
        Number(b.nativeRuntime === params.runtimeId) - Number(a.nativeRuntime === params.runtimeId),
    );
  return {
    variants,
    entry: variants[0] ?? {
      id: params.entry.id,
      name: params.entry.name,
      provider: params.entry.provider,
      ...(!params.entry.nativeRuntime && {
        contextWindows: params.entry.contextWindows,
        contextWindowDefault: params.entry.contextWindowDefault,
      }),
    },
  };
}

export function createModelCatalogRuntimeIndex(
  routeVariants: readonly ModelCatalogEntry[],
  keyOf = createModelCatalogIdentityKeyResolver(),
) {
  const variantsByKey = groupRecords(routeVariants, keyOf);
  const variantsOf = (entry: Pick<ModelCatalogEntry, "provider" | "id">, key = keyOf(entry)) =>
    variantsByKey.get(key);
  return {
    variantsOf,
    selectRuntimeEntry: (selection: Parameters<typeof selectRuntimeEntry>[0]) =>
      selectRuntimeEntry(selection, variantsOf(selection.entry) ?? []),
  };
}

export function createModelCatalogView(params: {
  cfg: OpenClawConfig;
  catalog: ModelCatalogEntry[];
  routeVariants?: readonly ModelCatalogEntry[];
  pluginRegistry?: Pick<PluginRegistry, "agentHarnesses"> | null;
  keyOf?: ReturnType<typeof createModelCatalogIdentityKeyResolver>;
}) {
  const keyOf = params.keyOf ?? createModelCatalogIdentityKeyResolver();
  const { variantsOf, selectRuntimeEntry: selectEntry } = createModelCatalogRuntimeIndex(
    params.routeVariants ?? params.catalog,
    keyOf,
  );
  const harnesses = indexFirstByKey(
    params.pluginRegistry?.agentHarnesses ?? [],
    ({ harness }) => harness.id,
  );
  const isExplicitOnlyForProvider = (runtimeId: string, provider: string) => {
    const registration = harnesses.get(runtimeId);
    return (
      registration &&
      resolveAgentHarnessAutoSelectionHint({ harness: registration.harness, provider })
    );
  };
  const resolveOverrides = createConfiguredModelCatalogOverridesResolver({
    cfg: params.cfg,
  });
  const projectRoute = (
    entry: ModelCatalogEntry,
    projection: ModelCatalogRouteProjection,
    overrides: ReturnType<typeof resolveOverrides>,
    variants: readonly ModelCatalogEntry[] | undefined,
  ) => projectModelCatalogEntryForRoute({ entry, projection, catalog: variants, overrides });
  const projections = new WeakMap<
    ModelCatalogEntry,
    {
      overrides: ReturnType<typeof resolveOverrides>;
      rows: Map<
        | ModelCatalogRouteProjection["kind"]
        | Extract<ModelCatalogRouteProjection, { kind: "selected" }>["route"],
        ReturnType<typeof projectRoute>
      >;
    }
  >();
  return {
    logicalEntries: dedupeByKey(params.catalog, keyOf),
    variantsOf,
    selectRuntimeEntry: selectEntry,
    readProjection(
      entry: ModelCatalogEntry,
      projection: ModelCatalogRouteProjection,
      identityKey?: string,
    ) {
      let cached = projections.get(entry);
      if (!cached) {
        cached = { overrides: resolveOverrides(entry), rows: new Map() };
        projections.set(entry, cached);
      }
      const key = projection.kind === "selected" ? projection.route : projection.kind;
      let row = cached.rows.get(key);
      if (!row) {
        row = projectRoute(entry, projection, cached.overrides, variantsOf(entry, identityKey));
        cached.rows.set(key, row);
      }
      return row;
    },
    implicitNativeRuntime(entry: Pick<ModelCatalogEntry, "provider" | "id">) {
      const runtimes = new Set(
        variantsOf(entry)?.flatMap((variant) =>
          variant.nativeRuntime && !isExplicitOnlyForProvider(variant.nativeRuntime, entry.provider)
            ? [variant.nativeRuntime]
            : [],
        ),
      );
      return runtimes.size === 1 ? runtimes.values().next().value : undefined;
    },
    project(
      entry: ModelCatalogEntry,
      evaluation: ModelAuthAvailabilityEvaluation,
      routeVariants?: readonly ModelCatalogEntry[],
    ) {
      const projection: ModelCatalogRouteProjection =
        evaluation.routeResolution === null
          ? { kind: "unmanaged" }
          : evaluation.selectedRoute
            ? {
                kind: "selected",
                route: evaluation.selectedRoute,
              }
            : { kind: "unresolved" };
      return projectRoute(
        entry,
        projection,
        resolveOverrides(entry),
        routeVariants ?? variantsOf(entry),
      );
    },
  };
}

export function createModelCatalogSnapshotView(
  cfg: OpenClawConfig,
  snapshot: ModelCatalogSnapshot,
  pluginRegistry?: Pick<PluginRegistry, "agentHarnesses">,
) {
  return createModelCatalogView({
    cfg,
    catalog: snapshot.entries,
    pluginRegistry,
    routeVariants: snapshot.routeVariants.length > 0 ? snapshot.routeVariants : snapshot.entries,
  });
}

export function listModelCatalogObservedRoutes(
  variants: readonly Pick<ModelCatalogEntry, "api" | "baseUrl">[],
): ProviderModelRouteSource[] {
  return variants.map(({ api, baseUrl }) => ({ api, baseUrl }));
}

export function retainedSessionModelKeys(
  params: { retainedModel?: ModelRef; selectedModel?: ModelRef },
  keyOf: ReturnType<typeof createModelCatalogIdentityKeyResolver>,
) {
  if (!params.retainedModel) {
    return undefined;
  }
  const keys = new Set<string>();
  for (const ref of [params.retainedModel, params.selectedModel]) {
    if (ref) {
      keys.add(keyOf({ provider: ref.provider, id: ref.model }));
    }
  }
  return keys;
}

export function prepareModelCatalogView(params: {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  workspaceDir: string;
  snapshot: ModelCatalogSnapshot;
  metadataSnapshot: PluginMetadataSnapshot;
  pluginRegistry?: PluginRegistry;
  isCurrent?: () => boolean;
  observationConfig?: OpenClawConfig;
  preferredProfileId?: string;
  pinnedProfileId?: string;
  profileProvider?: string;
  view?: ModelCatalogBrowseView;
  retainedModel?: ModelRef;
  selectedModel?: ModelRef;
  resolveOpenAIProviderRoutes?: ReturnType<typeof createProviderModelRoutesResolver>;
}) {
  let preparedOpenAIProviderRoutes = params.resolveOpenAIProviderRoutes;
  const defaultModel = resolveNativeModelPrimary(params.cfg, params.agentId);
  const agentDir = params.agentDir ?? resolveAgentDir(params.cfg, params.agentId);
  const catalog = [...params.snapshot.entries];
  if (
    (params.view === "configured" || params.view === "default" || params.view === "all") &&
    params.snapshot.staticEntries?.length
  ) {
    const createPolicy = () =>
      createModelVisibilityPolicy({
        cfg: params.cfg,
        catalog: params.snapshot.entries,
        defaultProvider: DEFAULT_PROVIDER,
        defaultModel,
        agentId: params.agentId,
        ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
        manifestPlugins: params.metadataSnapshot,
      });
    let policy: ReturnType<typeof createPolicy> | undefined;
    const keyOf = createModelCatalogIdentityKeyResolver();
    const seen = new Set(catalog.map(keyOf));
    const retained = retainedSessionModelKeys(params, keyOf);
    let discovered: Set<string> | undefined;
    if (params.view !== "configured" && params.snapshot.acceptedDiscoveryOrigins) {
      for (const { provider } of params.snapshot.acceptedDiscoveryOrigins) {
        (discovered ??= new Set<string>()).add(normalizeProviderId(provider));
      }
    }
    for (const entry of params.snapshot.staticEntries) {
      const key = keyOf(entry);
      if (seen.has(key)) {
        continue;
      }
      const fallback =
        params.view !== "configured" && !discovered?.has(normalizeProviderId(entry.provider));
      if (
        (fallback && params.view === "all") ||
        retained?.has(key) ||
        (policy ??= createPolicy()).configuredKeys.has(key) ||
        (fallback && policy.allows({ provider: entry.provider, model: entry.id }))
      ) {
        seen.add(key);
        catalog.push(entry);
      }
    }
  }
  const isCurrent = () => params.isCurrent?.() ?? params.observationConfig === undefined;
  const routes = createModelCatalogView({
    cfg: params.cfg,
    catalog,
    pluginRegistry:
      params.pluginRegistry ?? (params.observationConfig ? undefined : getActivePluginRegistry()),
    routeVariants: params.snapshot.routeVariants,
  });
  const runtimePolicies = new WeakMap<
    ModelCatalogEntry,
    { policy: ReturnType<typeof resolveAgentHarnessPolicy>; hostConfigured?: boolean }
  >();
  const providerEndpoints = new Map<string, { endpoint?: string; api?: string }>();
  for (const [id, configured] of Object.entries(params.cfg.models?.providers ?? {})) {
    const provider = normalizeProviderId(id);
    if (!providerEndpoints.has(provider)) {
      providerEndpoints.set(provider, {
        endpoint: normalizeOptionalString(configured.baseUrl),
        api: normalizeOptionalString(configured.api),
      });
    }
  }
  return {
    providerEndpoints,
    variantsOf: routes.variantsOf,
    snapshot: params.snapshot,
    catalog,
    defaultModel,
    isCurrent,
    evaluateNative: (
      entry: ModelCatalogEntry,
      host: ModelAuthAvailabilityEvaluation,
      runtimeId?: string,
    ): ModelAuthAvailabilityEvaluation => {
      let prepared = runtimePolicies.get(entry);
      if (!prepared) {
        let policy = resolveAgentHarnessPolicy({
          provider: entry.provider,
          modelId: entry.id,
          modelApi: entry.api,
          modelBaseUrl: entry.baseUrl,
          config: params.cfg,
          agentScope: { kind: "prepared", agentId: params.agentId },
          resolveOpenAIProviderRoutes: (observed) =>
            (preparedOpenAIProviderRoutes ??= createProviderModelRoutesResolver({
              provider: "openai",
              config: params.cfg,
            }))(observed),
        });
        if (
          !policy.forcedByEnvironment &&
          policy.runtimeSource === "implicit" &&
          policy.runtime === "auto"
        ) {
          policy = { ...policy, runtime: routes.implicitNativeRuntime(entry) ?? policy.runtime };
        }
        prepared = { policy };
        runtimePolicies.set(entry, prepared);
      }
      const runtime = runtimeId ?? host.requestedRuntimeId ?? prepared.policy.runtime;
      if (runtime === "auto" || runtime === "openclaw") {
        return host;
      }
      const observedNative =
        entry.nativeRuntime === runtime ||
        routes.variantsOf(entry)?.some((variant) => variant.nativeRuntime === runtime) === true;
      const provider = normalizeProviderId(entry.provider);
      const sameProvider =
        !params.profileProvider || normalizeProviderId(params.profileProvider) === provider;
      if (prepared.hostConfigured === undefined) {
        const configured = resolveMergedModelProviderConfig(params.cfg, provider);
        const modelKey = (id: string) =>
          stripSelfProviderModelPrefix(provider, splitTrailingAuthProfile(id).model.trim()).trim();
        prepared.hostConfigured = Boolean(
          (sameProvider && params.preferredProfileId) ||
          (sameProvider && params.pinnedProfileId) ||
          configured?.api ||
          configured?.baseUrl ||
          configured?.apiKey ||
          configured?.auth ||
          configured?.models?.some(
            (model) => modelKey(model.id) === modelKey(entry.id) && (model.api || model.baseUrl),
          ) ||
          Object.keys(params.cfg.auth?.order ?? {}).some(
            (id) => normalizeProviderId(id) === provider,
          ) ||
          Object.values(params.cfg.auth?.profiles ?? {}).some(
            (profile) => normalizeProviderId(profile.provider) === provider,
          ) ||
          createModelProviderRouteOverrideResolver({
            authoredConfig: params.cfg,
            provider,
          })(entry.id) === "present" ||
          hasAuthoredProviderRequestParams({
            config: params.cfg,
            provider,
            modelId: entry.id,
            agentId: params.agentId,
          }),
        );
      }
      const registry = params.observationConfig
        ? params.pluginRegistry
        : (params.pluginRegistry ?? getActivePluginRegistry());
      const harness = registry?.agentHarnesses.find(
        (registration) => registration.harness.id === runtime,
      )?.harness;
      const sharedLogin =
        observedNative &&
        (runtimeId === runtime ||
          host.requestedRuntimeId === runtime ||
          prepared.policy.runtimeSource !== "implicit") &&
        harness !== undefined &&
        resolveSharedNativeLoginRoute({
          harness,
          provider,
          modelId: entry.id,
          config: params.cfg,
          agentId: params.agentId,
        }) !== undefined;
      if (sharedLogin && sameProvider && params.pinnedProfileId) {
        return { ...host, availability: false };
      }
      if (
        !sharedLogin &&
        (prepared.hostConfigured ||
          (host.selectedAuthMode &&
            (host.selectedCredential?.source !== "harness" || !observedNative)))
      ) {
        return host;
      }
      if (
        !harness?.readModelCatalogReadiness &&
        !observedNative &&
        !(harness?.authBootstrap === "harness" && harness.loadModelCatalog)
      ) {
        return host;
      }
      let ready: boolean;
      let authMode: string | undefined;
      try {
        ready =
          isCurrent() &&
          harness?.authBootstrap === "harness" &&
          (sharedLogin ||
            harness.supports({
              provider,
              modelId: entry.id,
              requestedRuntime: runtime,
              modelProvider: {
                preparedAuth: { source: "harness" },
                endpointOverrides: "none",
                requestTransportOverrides: "none",
              },
            }).supported);
        const observation = ready
          ? harness?.readModelCatalogReadiness?.({
              config: params.observationConfig ?? params.cfg,
              agentId: params.agentId,
              agentDir,
              workspaceDir: params.workspaceDir,
              provider,
              modelId: entry.id,
            })
          : undefined;
        ready = ready && (!harness?.readModelCatalogReadiness || observation !== undefined);
        authMode = ready ? observation?.authMode : undefined;
      } catch {
        ready = false;
        authMode = undefined;
      }
      const availability = observedNative
        ? ready
        : ready && harness?.readModelCatalogReadiness
          ? true
          : undefined;
      return {
        availability,
        availabilityAuthoritative: true,
        routeResolution: null,
        ...(host.requestedRuntimeId ? { requestedRuntimeId: host.requestedRuntimeId } : {}),
        runtimeAuth: { id: runtime, source: "native" },
        selectedCredential: resolveSelectedModelCredential({
          provider,
          runtimeAuth: { id: runtime, source: "native" },
        }),
        ...(authMode ? { selectedAuthMode: authMode } : {}),
      };
    },
    providerInventory(
      sourceConfig: OpenClawConfig,
      canonicalEntries: readonly ModelCatalogEntry[],
    ) {
      const keyOf = createModelCatalogIdentityKeyResolver();
      const dynamicProviders = new Set(
        params.metadataSnapshot.plugins.flatMap((plugin) =>
          Object.entries(plugin.modelCatalog?.discovery ?? {}).flatMap(([provider, mode]) =>
            mode === "runtime" || mode === "refreshable" ? [normalizeProviderId(provider)] : [],
          ),
        ),
      );
      const discoveryOnlyProviders = new Set(
        Object.entries(sourceConfig.models?.providers ?? {}).flatMap(([provider, config]) => {
          const id = normalizeProviderId(provider);
          return dynamicProviders.has(id) && !Array.isArray(config?.models) ? [id] : [];
        }),
      );
      const canonicalByKey = indexFirstByKey(canonicalEntries, keyOf);
      const authored = buildInventoryCatalog({
        cfg: sourceConfig,
        workspaceDir: params.workspaceDir,
      })
        .toSorted(
          (a, b) =>
            a.provider.localeCompare(b.provider) ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
        )
        .map((entry) => canonicalByKey.get(keyOf(entry)) ?? entry);
      return dedupeByKey(
        [
          ...authored,
          ...canonicalEntries.filter((entry) =>
            discoveryOnlyProviders.has(normalizeProviderId(entry.provider)),
          ),
        ],
        keyOf,
      );
    },
  };
}

type PickerModelCatalogViewRequest = {
  kind: "picker";
  config: OpenClawConfig;
  preferredProvider?: string;
  preferLiveProviderCatalog?: boolean;
  providerScoped?: boolean;
  allowStaticFallbackCatalog?: boolean;
  includeConfiguredProvider?: (provider: string) => boolean;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

type StatusModelCatalogViewRequest = {
  kind: "status";
  config: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir?: string;
  entries: readonly Pick<ModelCatalogEntry, "provider" | "id">[];
  sessionEntry?: Pick<SessionEntry, "agentHarnessId" | "agentRuntimeOverride">;
};

type StatusModelCatalogView = ReturnType<typeof prepareModelCatalogView> & {
  isUnconfiguredShadow: (provider: string, key: string) => boolean;
  authLabelFor: (provider: string, visibleModels: readonly { id: string }[]) => string;
};

export function loadPreparedModelCatalogView(
  params: PickerModelCatalogViewRequest,
): Promise<{ snapshot: ModelCatalogSnapshot }>;
export function loadPreparedModelCatalogView(
  params: StatusModelCatalogViewRequest,
): Promise<StatusModelCatalogView>;
export async function loadPreparedModelCatalogView(
  params: PickerModelCatalogViewRequest | StatusModelCatalogViewRequest,
): Promise<StatusModelCatalogView | { snapshot: ModelCatalogSnapshot }> {
  if (params.kind === "status") {
    const {
      getPublishedPreparedModelCatalogOwnerSnapshot,
      loadPreparedModelCatalogOwnerSnapshot,
      materializePreparedModelCatalogOwner,
    } = await import("./prepared-model-catalog.js");
    const { getPreparedModelRuntimeAuthLabels, getPreparedModelRuntimeAuthStore } =
      await import("./prepared-model-runtime-auth.js");
    const { formatModelCatalogAuthLabel } = await import("./model-catalog-auth-labels.js");
    const { resolveSessionRuntimeOverrideForProvider } =
      await import("./session-runtime-compat.js");
    const { buildAgentRuntimeAuthPlan } = await import("./runtime-plan/auth.js");
    const owner = materializePreparedModelCatalogOwner(
      getPublishedPreparedModelCatalogOwnerSnapshot(params) ??
        (await loadPreparedModelCatalogOwnerSnapshot({ ...params, readOnly: true })),
    );
    const capturedLabels = getPreparedModelRuntimeAuthLabels(owner);
    const store = getPreparedModelRuntimeAuthStore(owner);
    if (!store) {
      throw new Error("Prepared model runtime omitted auth display facts");
    }
    const authContext = { cfg: owner.config, store, metadataSnapshot: owner.metadataSnapshot };
    const providerCredentials = new Map<string, string | undefined>();
    for (const entry of params.entries) {
      const provider = normalizeProviderId(entry.provider);
      if (providerCredentials.has(provider)) {
        continue;
      }
      const runtime =
        resolveSessionRuntimeOverrideForProvider({
          provider,
          entry: params.sessionEntry,
          cfg: owner.config,
        }) ??
        resolveAgentHarnessPolicy({
          provider,
          modelId: entry.id,
          config: owner.config,
          agentId: params.agentId,
        }).runtime;
      const labels = capturedLabels.get(provider);
      let label = formatModelCatalogAuthLabel(
        (provider === "openai" && runtime !== "codex" ? labels?.apiKey : labels?.all) ?? "missing",
        authContext,
      );
      if (label === "missing") {
        const authProvider = buildAgentRuntimeAuthPlan({
          provider,
          config: owner.config,
          workspaceDir: owner.workspaceDir,
          metadataSnapshot: owner.metadataSnapshot,
          harnessRuntime: runtime,
        }).harnessAuthProvider;
        const runtimeLabel = formatModelCatalogAuthLabel(
          (authProvider && authProvider !== provider
            ? capturedLabels.get(authProvider)?.all
            : undefined) ?? "missing",
          authContext,
        );
        if (runtimeLabel !== "missing") {
          label = `via ${runtime} runtime / ${authProvider} ${runtimeLabel}`;
        }
      }
      providerCredentials.set(provider, label === "missing" ? undefined : label);
    }
    const keyOf = createModelCatalogIdentityKeyResolver();
    const captured = indexFirstByKey(owner.modelCatalog.entries, keyOf);
    const configuredModels = indexFirstByKey(
      buildInventoryCatalog({
        cfg: owner.config,
        catalog: captured,
        manifestPlugins: owner.metadataSnapshot,
      }),
      (entry) => pickerModelKey(entry.provider, entry.id),
    );
    return {
      ...prepareModelCatalogView({
        cfg: owner.config,
        agentId: params.agentId,
        agentDir: owner.agentDir,
        workspaceDir:
          owner.workspaceDir ??
          params.workspaceDir ??
          resolveAgentWorkspaceDir(owner.config, params.agentId),
        snapshot: owner.modelCatalog,
        metadataSnapshot: owner.metadataSnapshot,
        isCurrent: owner.isCurrent,
      }),
      isUnconfiguredShadow: (provider, key) =>
        !configuredModels.has(key) && !providerCredentials.get(provider),
      authLabelFor(provider, visibleModels) {
        const credential = providerCredentials.get(provider);
        if (credential) {
          return credential;
        }
        const configured = resolveMergedModelProviderEntry(owner.config, provider);
        if (
          configured?.providerConfig.auth !== "none" ||
          (getProviderOwnerIndex(owner.metadataSnapshot.manifestRegistry).authScopes.get(
            provider,
          ) ?? "agent") !== "agent"
        ) {
          return "missing";
        }
        const supported = new Set(
          visibleModels.map(({ id }) =>
            supportsExplicitNoAuthApi(
              configuredModels.get(pickerModelKey(provider, id))?.api ??
                captured.get(keyOf({ provider, id }))?.api ??
                configured.providerConfig.api,
            ),
          ),
        );
        return supported.size > 1
          ? "varies by model"
          : supported.has(true)
            ? `none (models.providers.${configured.providerKey}.auth)`
            : "missing";
      },
    };
  }
  const view = await acquirePickerModelCatalogView(params);
  const includeConfiguredProvider = params.includeConfiguredProvider;
  if (!includeConfiguredProvider) {
    return view;
  }
  const { buildConfiguredModelCatalog } = await import("./model-selection-shared.js");
  let catalog = view.snapshot.entries;
  let configured = buildConfiguredModelCatalog({ cfg: params.config }).filter((entry) =>
    includeConfiguredProvider(entry.provider),
  );
  if (params.preferredProvider && params.providerScoped && catalog.length > 0) {
    const { loadStaticManifestCatalogRowsForList } =
      await import("../commands/models/list.manifest-catalog.js");
    const staticRows = loadStaticManifestCatalogRowsForList({
      cfg: params.config,
      providerFilter: params.preferredProvider,
      ...(params.env !== undefined ? { env: params.env } : {}),
    });
    const keyOf = (entry: { provider: string; id: string }) =>
      pickerModelKey(entry.provider, entry.id);
    const staticKeys = new Set(staticRows.map(keyOf));
    const deprecatedKeys = new Set(
      staticRows.filter((entry) => entry.status === "deprecated").map(keyOf),
    );
    catalog = catalog.filter((entry) => !deprecatedKeys.has(keyOf(entry)));
    configured = configured.filter((entry) => !staticKeys.has(keyOf(entry)));
  }
  const keyOf = (entry: ModelCatalogEntry) => pickerModelKey(entry.provider, entry.id);
  const seen = new Set(catalog.map(keyOf));
  const entries = [
    ...catalog,
    ...dedupeByKey(configured, keyOf).filter((entry) => !seen.has(keyOf(entry))),
  ];
  return {
    snapshot: {
      ...view.snapshot,
      get refreshFailed() {
        return view.snapshot.refreshFailed;
      },
      entries,
    },
  };
}

async function acquirePickerModelCatalogView(
  params: PickerModelCatalogViewRequest,
): Promise<{ snapshot: ModelCatalogSnapshot }> {
  const cfg = params.config;
  const fromEntries = (entries: ModelCatalogEntry[]) => ({
    snapshot: { entries, routeVariants: entries },
  });
  if (cfg.models?.mode === "replace") {
    const { buildConfiguredModelCatalog } = await import("./model-selection-shared.js");
    return fromEntries(buildConfiguredModelCatalog({ cfg }));
  }
  const { loadPreparedModelCatalogSnapshot } = await import("./prepared-model-catalog.js");
  if (params.preferredProvider) {
    if (params.preferLiveProviderCatalog) {
      const { resolveDefaultAgentDir } = await import("./agent-scope.js");
      const { resolvePluginMetadataSnapshot } =
        await import("../plugins/plugin-metadata-snapshot.js");
      const { createPreparedModelCatalogProviderNormalizer } =
        await import("./model-catalog-provider-normalizer.js");
      const requestedProvider = normalizeProviderId(params.preferredProvider);
      if (requestedProvider) {
        const env = params.env ?? process.env;
        const metadataSnapshot = resolvePluginMetadataSnapshot({
          config: cfg,
          env,
          ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
        });
        const provider = createPreparedModelCatalogProviderNormalizer(
          metadataSnapshot,
          cfg,
          env,
        )(requestedProvider);
        const acquired = await loadPreparedModelCatalogSnapshot({
          config: cfg,
          agentDir: params.agentDir ?? resolveDefaultAgentDir(cfg, params.env),
          ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
          ...(params.env ? { env: params.env } : {}),
          readOnly: true,
          providerDiscoveryProviderIds: [provider],
          scopedLiveProviderDiscovery: true,
        });
        const matchesProvider = (entry: { provider: string }) =>
          normalizeProviderId(entry.provider) === provider;
        const entries = acquired.entries.filter(matchesProvider);
        if (entries.length > 0) {
          return {
            snapshot: {
              ...acquired,
              get refreshFailed() {
                return acquired.refreshFailed;
              },
              entries,
              routeVariants: acquired.routeVariants.filter(matchesProvider),
              ...(acquired.staticEntries
                ? { staticEntries: acquired.staticEntries.filter(matchesProvider) }
                : {}),
              ...(acquired.providerOutcomes
                ? { providerOutcomes: acquired.providerOutcomes.filter(matchesProvider) }
                : {}),
            },
          };
        }
      }
    }
    if (!params.preferLiveProviderCatalog || params.allowStaticFallbackCatalog !== false) {
      const { loadStaticManifestCatalogRowsForList } =
        await import("../commands/models/list.manifest-catalog.js");
      const rows = loadStaticManifestCatalogRowsForList({
        cfg,
        providerFilter: params.preferredProvider,
        ...(params.env !== undefined ? { env: params.env } : {}),
      });
      if (rows.length > 0) {
        return fromEntries(
          rows.map((row) => ({
            id: row.id,
            name: row.name,
            provider: row.provider,
            api: row.api,
            baseUrl: row.baseUrl,
            contextWindow: row.contextWindow,
            reasoning: row.reasoning,
            input: row.input,
          })),
        );
      }
    }
    if (params.providerScoped) {
      return fromEntries([]);
    }
  }
  return { snapshot: await loadPreparedModelCatalogSnapshot({ config: cfg }) };
}

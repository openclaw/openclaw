import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizePluginsConfig, type NormalizedPluginsConfig } from "../plugins/config-state.js";
import { isManifestPluginAvailableForControlPlane } from "../plugins/manifest-contract-eligibility.js";
import { resolveProviderAuthScope } from "../plugins/provider-auth-scope.js";
import { createProviderModelRoutesResolver } from "../plugins/provider-model-routes.js";
import { resolveProviderRefOwnership } from "../plugins/providers.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { getActiveSecretsRuntimeSnapshotRevisionState } from "../secrets/runtime-state.js";
import {
  withCurrentReadAuthority,
  type CurrentReadAuthority,
} from "../shared/current-read-authority.js";
import { modelKey } from "../shared/model-key.js";
import { getActiveOpenClawStateDatabaseReadSnapshot } from "../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import type { PersonalCatalogSelection } from "../state/user-model-accounts.js";
import { captureUserProfileModelAccountLinksAuthority } from "../state/user-profile-events.js";
import { resolveAgentCredentialMapFromStore } from "./agent-auth-credentials.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveNativeModelPrimary,
} from "./agent-scope.js";
import { resolveExternalCliAuthScopeFromConfig } from "./auth-profiles/external-cli-scope.js";
import { materializePreparedPersonalAuthProfile } from "./auth-profiles/personal-profiles.js";
import { resolveAuthStoreReadOnlyValidUntil } from "./auth-profiles/read-only-availability.js";
import { hasRejectedSetupSignIn } from "./auth-profiles/usage-state.js";
import {
  listCliRuntimeModelBackendBindings,
  resolveCliRuntimeModelBackendBinding,
} from "./cli-backends.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { buildAgentHarnessSupportContext } from "./harness/support.js";
import { resolveLegacyInheritedAuthDir } from "./legacy-inherited-auth-dir.js";
import {
  createModelAuthAvailabilityResolver,
  type ModelAuthAvailabilityEvaluation,
} from "./model-auth-availability.js";
import {
  createAccountCatalogOutcomes,
  createPickerListingPolicy,
} from "./model-catalog-account-outcomes.js";
import { scopeModelCatalogAuth } from "./model-catalog-auth-scope.js";
import { createUnlistedClaudeCliWildcardCheck } from "./model-catalog-cli-wildcard.js";
import { resolveCatalogDecisionRuntime } from "./model-catalog-decision-runtime.js";
import { createCatalogPluginAuth } from "./model-catalog-decisions.plugin-auth.js";
import type { ModelCatalogDecisionParams } from "./model-catalog-decisions.types.js";
import {
  createModelCatalogSnapshotView,
  createModelCatalogView,
  listModelCatalogObservedRoutes,
  prepareModelCatalogView,
  selectModelCatalogRuntimeEntry,
} from "./model-catalog-view.js";
import { resolveLogicalModelCatalogEntryState } from "./model-catalog-visibility.js";
import { loadManifestModelCatalog } from "./model-catalog.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import { dedupeModelCatalogEntries } from "./model-selection-shared.js";
import {
  createModelCatalogIdentityKeyResolver,
  openAIModelCatalogRoutePolicy,
} from "./openai-model-routes.js";
import {
  getPreparedModelFullCatalogAuth,
  type SelectedAccountCatalogOutcome,
} from "./prepared-model-runtime-auth.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { isPreparedModelCatalogFull } from "./prepared-model-runtime.full-catalog.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";

export type { ModelCatalogDecisionParams } from "./model-catalog-decisions.types.js";
export { resolveCatalogDecisionRuntime } from "./model-catalog-decision-runtime.js";

const LISTING_RENEWAL_LEAD_MS = 5_000;
const LISTING_RETRY_MS = 30_000;

function selectedListingRenewalAt(
  profileId: string,
  outcomes: readonly SelectedAccountCatalogOutcome[],
) {
  let deadline = Infinity;
  for (const outcome of outcomes) {
    if (outcome.profileId !== profileId) {
      continue;
    }
    if (outcome.status === "ready" && outcome.listingValidUntil) {
      deadline = Math.min(deadline, outcome.listingValidUntil - LISTING_RENEWAL_LEAD_MS);
    } else if (outcome.status === "unavailable" && outcome.listingRetryAt) {
      deadline = Math.min(deadline, outcome.listingRetryAt);
    }
  }
  return deadline;
}

export async function prepareModelCatalogDecisions(
  params: ModelCatalogDecisionParams,
  authority?: CurrentReadAuthority,
  bindAccountLinks?: (isCurrent: () => boolean) => void,
) {
  const selection: PersonalCatalogSelection | undefined =
    params.preferredProfileId && isUserModelAuthProfileId(params.preferredProfileId)
      ? { profileId: params.preferredProfileId }
      : !params.preferredProfileId && params.requesterProfileId
        ? { requesterProfileId: params.requesterProfileId }
        : undefined;
  if (!selection || params.preparedPersonalCatalog) {
    return withCurrentReadAuthority(authority, () => createModelCatalogDecisions(params));
  }
  const context = captureOpenClawStateReadWorkerContext();
  const linkAuthority =
    "requesterProfileId" in selection
      ? captureUserProfileModelAccountLinksAuthority(
          context.admission,
          selection.requesterProfileId,
        )
      : undefined;
  const linksAreCurrent = bindAccountLinks ? linkAuthority?.selectionCurrent : linkAuthority;
  if (linksAreCurrent) {
    bindAccountLinks?.(linksAreCurrent);
  }
  const isCurrent =
    linksAreCurrent ??
    (() => {
      try {
        context.admission.assertCurrent();
        return true;
      } catch {
        return false;
      }
    });
  const assertPreparedCurrent = () => {
    if (!isCurrent() || params.isCurrent?.() === false) {
      throw new PreparedModelRuntimePublicationSupersededError(
        "Personal model accounts changed while preparing the catalog",
      );
    }
  };
  const { readPersonalCatalogProfiles } = await import("./auth-profiles/sqlite-read.js");
  const profiles = await withCurrentReadAuthority(authority, () => {
    assertPreparedCurrent();
    if ("requesterProfileId" in selection && getActiveOpenClawStateDatabaseReadSnapshot()) {
      throw new PreparedModelRuntimePublicationSupersededError(
        "Default account selection requires current link authority",
      );
    }
    return readPersonalCatalogProfiles(selection, context);
  });
  return withCurrentReadAuthority(authority, () => {
    assertPreparedCurrent();
    return createModelCatalogDecisions({
      ...params,
      preparedPersonalCatalog: { ...profiles, isCurrent },
    });
  });
}

export function createModelCatalogDecisions(params: ModelCatalogDecisionParams) {
  const metadataSnapshot = params.metadataSnapshot;
  const workspaceDir = params.workspaceDir ?? resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const configuredProfileId = splitTrailingAuthProfile(
    resolveNativeModelPrimary(params.cfg, params.agentId) ?? "",
  ).profile;
  const primary = resolveDefaultModelForAgent({ ...params, manifestPlugins: metadataSnapshot });
  const primaryEntry = primary && { provider: primary.provider, id: primary.model };
  const modelKeyOf = createModelCatalogIdentityKeyResolver();
  const primaryKey = primaryEntry && modelKeyOf(primaryEntry);
  const configuredPinForEntry = (entry: Pick<ModelCatalogEntry, "provider" | "id">) =>
    configuredProfileId !== undefined &&
    primaryKey !== undefined &&
    modelKeyOf(entry) === primaryKey
      ? configuredProfileId
      : undefined;
  const cliRuntimeBindings = params.pluginRegistry
    ? withPluginRuntimeRegistryScope(params.pluginRegistry, () =>
        listCliRuntimeModelBackendBindings(),
      )
    : listCliRuntimeModelBackendBindings();
  let authStore = params.preparedAuthStore;
  const preferredProfilesByProvider = new Map<string, string>();
  const personalProviders = new Set<string>();
  const personalCatalog = params.preparedPersonalCatalog;
  if (
    !personalCatalog &&
    ((params.preferredProfileId && isUserModelAuthProfileId(params.preferredProfileId)) ||
      (!params.preferredProfileId && params.requesterProfileId))
  ) {
    throw new Error("Personal model catalog records require asynchronous preparation");
  }
  if (params.preferredProfileId && isUserModelAuthProfileId(params.preferredProfileId)) {
    authStore = materializePreparedPersonalAuthProfile(
      authStore,
      params.preferredProfileId,
      personalCatalog?.profiles[params.preferredProfileId],
    );
    const provider = authStore.profiles[params.preferredProfileId]?.provider;
    if (provider) {
      personalProviders.add(normalizeProviderId(provider));
    }
  } else if (!params.preferredProfileId && params.requesterProfileId) {
    for (const link of personalCatalog?.links ?? []) {
      const selected = isUserModelAuthProfileId(link.authProfileId)
        ? materializePreparedPersonalAuthProfile(
            authStore,
            link.authProfileId,
            personalCatalog?.profiles[link.authProfileId],
          )
        : authStore;
      const provider =
        selected.profiles[link.authProfileId]?.provider ??
        params.cfg.auth?.profiles?.[link.authProfileId]?.provider;
      if (!provider || normalizeProviderId(provider) !== link.provider) {
        continue;
      }
      authStore = selected;
      preferredProfilesByProvider.set(link.provider, link.authProfileId);
      if (isUserModelAuthProfileId(link.authProfileId)) {
        personalProviders.add(link.provider);
      }
    }
  }
  const personalStaticEntries = personalProviders.size
    ? [
        ...(params.snapshot.staticEntries ?? []),
        ...loadManifestModelCatalog({ config: params.cfg, metadataSnapshot }),
      ].filter((entry) => personalProviders.has(normalizeProviderId(entry.provider)))
    : [];
  let snapshot = personalStaticEntries.length
    ? {
        ...params.snapshot,
        entries: dedupeModelCatalogEntries([...params.snapshot.entries, ...personalStaticEntries]),
        routeVariants: [
          ...(params.snapshot.routeVariants.length
            ? params.snapshot.routeVariants
            : params.snapshot.entries),
          ...personalStaticEntries,
        ],
      }
    : params.snapshot;
  const selectedProfileId = params.preferredProfileId ?? params.pinnedProfileId;
  const profileProvider =
    params.profileProvider ??
    (selectedProfileId
      ? (authStore.profiles[selectedProfileId]?.provider ??
        params.cfg.auth?.profiles?.[selectedProfileId]?.provider)
      : undefined);
  if (
    snapshot.pendingProviders?.length &&
    (selectedProfileId || preferredProfilesByProvider.size)
  ) {
    const authProvider = (provider: string) =>
      resolveProviderIdForAuth(provider, { config: params.cfg, metadataSnapshot });
    snapshot = {
      ...snapshot,
      pendingProviders: snapshot.pendingProviders.filter(
        (provider) =>
          !preferredProfilesByProvider.has(normalizeProviderId(provider)) &&
          (!selectedProfileId ||
            (profileProvider && authProvider(provider) !== authProvider(profileProvider))),
      ),
    };
  }
  const originalAuthStore = authStore;
  const modelOnlyProfiles = new Map<string, typeof authStore.profiles>();
  authStore = scopeModelCatalogAuth({
    config: params.cfg,
    store: authStore,
    agentId: params.agentId,
    modelOnlyProfiles,
    selectedProfileIds: [
      ...preferredProfilesByProvider.values(),
      ...[params.preferredProfileId, params.pinnedProfileId].filter((id): id is string =>
        Boolean(id),
      ),
    ],
  });
  const isExcludedProfile = (profileId: string | undefined) =>
    Boolean(profileId && originalAuthStore.profiles[profileId] && !authStore.profiles[profileId]);
  let preparedRuntimeAuthModes = params.preparedRuntimeAuthModes;
  let preparedRuntimeAuthMaterializations = params.preparedRuntimeAuthMaterializations;
  if (authStore !== originalAuthStore) {
    const selectedProfileIds = new Map<string, string>();
    resolveAgentCredentialMapFromStore(originalAuthStore, {
      config: params.cfg,
      selectedProfileIds,
      readOnly: true,
    });
    preparedRuntimeAuthModes = Object.fromEntries(
      Object.entries(preparedRuntimeAuthModes ?? {}).filter(
        ([provider, mode]) =>
          typeof mode !== "string" || !isExcludedProfile(selectedProfileIds.get(provider)),
      ),
    );
    preparedRuntimeAuthMaterializations = preparedRuntimeAuthMaterializations?.filter(
      (fact) => !isExcludedProfile(fact.authProfileId),
    );
  }
  const accountOutcomes = createAccountCatalogOutcomes(
    snapshot.providerOutcomes?.filter((outcome) => !isExcludedProfile(outcome.profileId)),
  );
  const providerOutcomes = accountOutcomes.outcomes;
  const pickerListing = createPickerListingPolicy(metadataSnapshot);
  const statusSource = snapshot;
  snapshot = {
    ...snapshot,
    providerOutcomes,
    get refreshFailed() {
      return params.snapshot.refreshFailed;
    },
    get refreshFailures() {
      return params.snapshot.refreshFailures;
    },
    get pendingProviders() {
      return statusSource.pendingProviders;
    },
  };
  const resolveOpenAIProviderRoutes = createProviderModelRoutesResolver({
    provider: "openai",
    config: params.cfg,
    env: process.env,
  });
  const prepareView = () =>
    prepareModelCatalogView({
      ...params,
      snapshot,
      workspaceDir,
      profileProvider,
      resolveOpenAIProviderRoutes,
    });
  let catalogView = prepareView();
  const evaluateNative: typeof catalogView.evaluateNative = (entry, host, runtimeId) =>
    preferredProfilesByProvider.has(normalizeProviderId(entry.provider)) ||
    configuredPinForEntry(entry)
      ? host
      : catalogView.evaluateNative(entry, host, runtimeId);
  const authValidUntil = resolveAuthStoreReadOnlyValidUntil(authStore, Date.now());
  const isPluginAuthProvider = (provider: string) =>
    resolveProviderAuthScope({
      provider,
      config: params.cfg,
      workspaceDir,
      pluginMetadataSnapshot: metadataSnapshot,
    }) === "plugin";
  const pluginAuthRevision = getActiveSecretsRuntimeSnapshotRevisionState();
  const hasPluginAuth = snapshot.entries.some((entry) => isPluginAuthProvider(entry.provider));
  const agentDir = resolveAgentDir(params.cfg, params.agentId);
  let normalizedPlugins: NormalizedPluginsConfig | undefined;
  const authOptions = {
    ...createCatalogPluginAuth({
      cfg: params.cfg,
      workspaceDir,
      metadataSnapshot,
      pluginRegistry: params.pluginRegistry,
      oauthRefreshProviders: getPreparedModelFullCatalogAuth(params.snapshot)
        ?.oauthRefreshProviders,
    }),
    cfg: params.cfg,
    agentId: params.agentId,
    authStore,
    agentDir,
    preparedCliRuntimeAuthDirectories: {
      agentDir,
      inheritedAuthDir: resolveLegacyInheritedAuthDir(params.cfg),
    },
    env: process.env,
    metadataSnapshot,
    preparedRuntimeAuthModes,
    preparedRuntimeAuthMaterializations,
    preparedSyntheticAuthComplete:
      params.preparedSyntheticAuthComplete ?? isPreparedModelCatalogFull(params.snapshot),
    workspaceDir,
    syntheticAuthProviderRefs: metadataSnapshot.plugins
      .filter((plugin) =>
        isManifestPluginAvailableForControlPlane({
          snapshot: metadataSnapshot,
          plugin,
          config: params.cfg,
          normalizedConfig:
            params.cfg.plugins &&
            (normalizedPlugins ??= normalizePluginsConfig(params.cfg.plugins)),
        }),
      )
      .flatMap((plugin) => plugin.syntheticAuthRefs ?? []),
    externalCliProviderIds: resolveExternalCliAuthScopeFromConfig(params.cfg)?.providerIds ?? [],
    preparedRuntimeAuthStore: authStore,
    routeResolverFactory: params.routeResolverFactory,
    resolveOpenAIProviderRoutes,
    accountListsModel: accountOutcomes.accountListsModel,
  };
  const authResolver = createModelAuthAvailabilityResolver(authOptions);
  const evaluations = new Map<string, Map<string, ModelAuthAvailabilityEvaluation>>();
  const preferredProfileIdForCatalog = params.preferredProfileId || undefined;
  const pinnedProfileIdForCatalog = params.pinnedProfileId || undefined;
  const normalizeAuthProvider = (provider: string) =>
    resolveProviderIdForAuth(provider, { config: params.cfg, metadataSnapshot });
  const isSelectedProvider = (provider: string) =>
    !profileProvider || normalizeAuthProvider(profileProvider) === normalizeAuthProvider(provider);
  const userPinForProvider = (provider: string) =>
    (isSelectedProvider(provider) ? pinnedProfileIdForCatalog : undefined) ??
    preferredProfilesByProvider.get(normalizeProviderId(provider));
  const pinnedProfileForEntry = (entry: Pick<ModelCatalogEntry, "provider" | "id">) =>
    userPinForProvider(entry.provider) ?? configuredPinForEntry(entry);
  const isUnlistedWildcardCliModel = createUnlistedClaudeCliWildcardCheck({
    cfg: params.cfg,
    agentId: params.agentId,
    outcomes: () => snapshot.providerOutcomes,
  });
  const evaluateStoredEntry = (
    entry: Pick<ModelCatalogEntry, "provider" | "id" | "api" | "baseUrl">,
    routeVariants?: readonly ModelCatalogEntry[],
    runtimeId?: string,
  ): ModelAuthAvailabilityEvaluation => {
    const identity = openAIModelCatalogRoutePolicy.resolveIdentity(entry);
    const observedRoutes = listModelCatalogObservedRoutes(routeVariants ?? [entry]);
    const cacheKey = JSON.stringify([
      modelKeyOf(entry),
      runtimeId,
      entry.api,
      entry.baseUrl,
      observedRoutes,
    ]);
    const pluginAuth = isPluginAuthProvider(entry.provider);
    const provider = normalizeProviderId(entry.provider);
    const cached = pluginAuth ? undefined : evaluations.get(provider)?.get(cacheKey);
    if (cached) {
      return cached;
    }
    const defaultProfileId = preferredProfilesByProvider.get(normalizeProviderId(entry.provider));
    const sameProvider = isSelectedProvider(entry.provider);
    const preferredProfileId =
      (sameProvider ? preferredProfileIdForCatalog : undefined) ?? defaultProfileId;
    const pinnedProfileId = pinnedProfileForEntry(entry);
    const requestedRuntimeId =
      runtimeId ?? (sameProvider && profileProvider ? params.runtimeOverride : undefined);
    const modelProfiles = modelOnlyProfiles.size
      ? modelOnlyProfiles.get(modelKey(provider, identity?.id ?? entry.id))
      : undefined;
    let resolver = authResolver;
    if (modelProfiles) {
      const store = {
        ...authStore,
        profiles: { ...authStore.profiles, ...modelProfiles },
      };
      resolver = createModelAuthAvailabilityResolver({
        ...authOptions,
        authStore: store,
        preparedRuntimeAuthStore: store,
      });
    }
    const resolved = {
      ...resolver.evaluateRuntimeModelAuth(entry.provider, {
        modelId: identity?.id ?? entry.id,
        runtimeId: requestedRuntimeId,
        ...(provider === "openai" ? {} : { api: entry.api, baseUrl: entry.baseUrl }),
        ...(preferredProfileId ? { preferredProfileId } : {}),
        ...(pinnedProfileId ? { pinnedProfileId } : {}),
        observedRoutes,
      }),
      ...(requestedRuntimeId ? { requestedRuntimeId } : {}),
    };
    const listed =
      !requestedRuntimeId &&
      resolved.availability === true &&
      resolved.evidence === "runtime" &&
      isUnlistedWildcardCliModel(provider, identity?.id ?? entry.id)
        ? { ...resolved, availability: false }
        : resolved;
    const rejected =
      (resolved.selectedProfileId &&
        hasRejectedSetupSignIn(authStore, resolved.selectedProfileId)) ||
      providerOutcomes.some(
        (outcome) =>
          outcome.status === "auth-rejected" &&
          outcome.rejectionScope !== "catalog" &&
          normalizeProviderId(outcome.provider) === provider &&
          (outcome.profileId === undefined || outcome.profileId === resolved.selectedProfileId),
      );
    const evaluation: ModelAuthAvailabilityEvaluation = rejected
      ? {
          ...resolved,
          availability: false,
          unavailableReason: "auth-failed",
          unavailableUntil: undefined,
        }
      : listed;
    if (!pluginAuth) {
      const rows = evaluations.get(provider) ?? new Map<string, ModelAuthAvailabilityEvaluation>();
      rows.set(cacheKey, evaluation);
      evaluations.set(provider, rows);
    }
    return evaluation;
  };
  const missingPersonalPin =
    params.preferredProfileId &&
    isUserModelAuthProfileId(params.preferredProfileId) &&
    !authStore.profiles[params.preferredProfileId];
  const evaluateEntry: typeof evaluateStoredEntry = missingPersonalPin
    ? (entry, variants, runtimeId) =>
        profileProvider &&
        normalizeProviderId(profileProvider) !== normalizeProviderId(entry.provider)
          ? evaluateStoredEntry(entry, variants, runtimeId)
          : {
              availability: false,
              unavailableReason: "missing-auth",
              selectedProfileId: params.preferredProfileId,
              routeResolution: null,
            }
    : evaluateStoredEntry;
  const accountObservations: Array<() => boolean> = [];
  const isAuthCurrent = () =>
    Date.now() < authValidUntil &&
    (!hasPluginAuth || getActiveSecretsRuntimeSnapshotRevisionState() === pluginAuthRevision) &&
    personalCatalog?.isCurrent() !== false &&
    accountObservations.every((current) => current());
  const isCurrent = () =>
    (params.isCurrent?.() ?? params.observationConfig === undefined) && isAuthCurrent();
  const prepareSelectedAccountCatalog = async (
    assertCurrent: () => void,
    options: {
      refresh?: boolean;
      renewListings?: boolean;
      withCurrent?: CurrentReadAuthority["withCurrent"];
      beforeRequest?: () => void;
    },
  ) => {
    const accountCatalog = params.accountCatalog;
    const failedListingProviders = new Set<string>();
    let listingRenewalAt = Infinity;
    if (!accountCatalog) {
      return { listingRenewalAt, failedListingProviders };
    }
    const authority = { assertCurrent, withCurrent: options.withCurrent };
    const selections = new Map(
      [...preferredProfilesByProvider].map(([provider, profile]) => [profile, provider]),
    );
    if (selectedProfileId && profileProvider) {
      selections.set(selectedProfileId, normalizeProviderId(profileProvider));
    }
    if (
      configuredProfileId &&
      primaryEntry &&
      pinnedProfileForEntry(primaryEntry) === configuredProfileId
    ) {
      selections.set(configuredProfileId, normalizeProviderId(primaryEntry.provider));
    }
    for (const [profileId, providerId] of selections) {
      const credential = await withCurrentReadAuthority(
        authority,
        () => authStore.profiles[profileId],
      );
      if (!credential) {
        continue;
      }
      const acquired = await withCurrentReadAuthority(authority, () => {
        const renewalAt = selectedListingRenewalAt(
          profileId,
          accountCatalog.readPublishedOutcomes(profileId, credential) ?? providerOutcomes,
        );
        const refresh =
          options.refresh === true || (options.renewListings === true && renewalAt <= Date.now());
        return accountCatalog.acquire({
          profileId,
          credential,
          refresh,
          allowDiscovery: refresh,
          load: async () => {
            assertCurrent();
            const provider = params.pluginRegistry?.providers.find(
              ({ provider: candidate }) => normalizeProviderId(candidate.id) === providerId,
            )?.provider;
            if (!provider?.catalog) {
              return [];
            }
            const { loadSelectedProviderAccountCatalog } =
              await import("./models-config.providers.catalog-context.js");
            assertCurrent();
            const selectedRequest: Parameters<typeof loadSelectedProviderAccountCatalog>[0] = {
              provider,
              providerId,
              profileId,
              authStore,
              refresh,
              config: params.cfg,
              agentDir: params.agentDir ?? resolveAgentDir(params.cfg, params.agentId),
              workspaceDir,
              isCurrent,
              assertCurrent,
              withCurrent: options.withCurrent,
              beforeRequest: options.beforeRequest,
            };
            const outcomes = await withCurrentReadAuthority(authority, () =>
              loadSelectedProviderAccountCatalog(selectedRequest),
            );
            if (
              Number.isFinite(renewalAt) &&
              outcomes.every((outcome) => outcome.status === "unavailable")
            ) {
              return [
                {
                  provider: providerId,
                  profileId,
                  status: "unavailable",
                  listingRetryAt: Date.now() + LISTING_RETRY_MS,
                },
              ];
            }
            return outcomes;
          },
        });
      });
      await withCurrentReadAuthority(authority, () => {
        accountObservations.push(acquired.isCurrent);
        if (acquired.outcomes.some((outcome) => outcome.listingRetryAt !== undefined)) {
          failedListingProviders.add(providerId);
        }
        listingRenewalAt = Math.min(
          listingRenewalAt,
          selectedListingRenewalAt(
            profileId,
            acquired.hasPublishedCatalog ? acquired.outcomes : providerOutcomes,
          ),
        );
        if (
          !acquired.hasPublishedCatalog ||
          !accountOutcomes.replace(providerId, profileId, acquired.outcomes)
        ) {
          return;
        }
        const selectedDiscoveryRow = (entry: ModelCatalogEntry) =>
          normalizeProviderId(entry.provider) === providerId &&
          !pickerListing(entry) &&
          (pinnedProfileForEntry(entry) ?? selectedProfileId) === profileId;
        const selectedRows = acquired.outcomes
          .flatMap((outcome) => outcome.listedEntries ?? [])
          .filter(selectedDiscoveryRow);
        if (
          selectedRows.length ||
          snapshot.entries.some(selectedDiscoveryRow) ||
          snapshot.routeVariants.some(selectedDiscoveryRow)
        ) {
          const projectRows = (rows: ModelCatalogEntry[]) => [
            ...rows.filter((entry) => !selectedDiscoveryRow(entry)),
            ...selectedRows,
          ];
          snapshot.entries = projectRows(snapshot.entries);
          snapshot.routeVariants = projectRows(snapshot.routeVariants);
          catalogView = prepareView();
        }
        for (const provider of evaluations.keys()) {
          if (provider === providerId || normalizeAuthProvider(provider) === providerId) {
            evaluations.delete(provider);
          }
        }
        projectedCatalog = undefined;
      });
    }
    return { listingRenewalAt, failedListingProviders };
  };
  let projectedCatalog: ModelCatalogEntry[] | undefined;
  return {
    cfg: params.cfg,
    agentDir: params.agentDir ?? agentDir,
    preparedPersonalCatalog: personalCatalog,
    projectCatalog: (authority?: CurrentReadAuthority) =>
      withCurrentReadAuthority(authority, () => {
        if (projectedCatalog) {
          return projectedCatalog;
        }
        const view = createModelCatalogSnapshotView(params.cfg, snapshot);
        const projection = view.logicalEntries.map((entry) => {
          const routeVariants = view.variantsOf(entry) ?? [entry];
          const host = evaluateEntry(entry, routeVariants);
          const evaluation = evaluateNative(entry, host);
          const runtimeId =
            resolveCatalogDecisionRuntime({
              cfg: params.cfg,
              agentId: params.agentId,
              entry,
              evaluation,
              pluginRegistry: params.pluginRegistry,
              resolveOpenAIProviderRoutes,
            })?.id ?? "openclaw";
          const selected = selectModelCatalogRuntimeEntry({ entry, routeVariants, runtimeId });
          return view.project(selected.entry, evaluation, selected.variants).runtimeEntry;
        });
        if (!authority) {
          projectedCatalog = projection;
        }
        return projection;
      }),
    accountCatalog: params.accountCatalog,
    prepareSelectedAccountCatalog,
    userPinForProvider,
    pinnedProfileForEntry,
    evaluateEntry,
    evaluateNative,
    resolveOpenAIProviderRoutes,
    snapshot,
    metadataSnapshot,
    authStore,
    authModes: params.preparedRuntimeAuthModes,
    prepareRuntimeVariant(
      entry: ModelCatalogEntry,
      runtimeId: string,
      variants: readonly ModelCatalogEntry[] = catalogView.variantsOf(entry) ?? [entry],
    ) {
      const { entry: runtimeEntry, variants: runtimeVariants } = selectModelCatalogRuntimeEntry({
        entry,
        routeVariants: variants,
        runtimeId,
      });
      const runtimeView = createModelCatalogView({
        cfg: params.cfg,
        catalog: [runtimeEntry],
        routeVariants: runtimeVariants,
      });
      const runtimeHost = evaluateEntry(runtimeEntry, variants, runtimeId);
      return () => {
        const evaluation = evaluateNative(runtimeEntry, runtimeHost, runtimeId);
        const projected = runtimeView.readProjection(
          runtimeEntry,
          resolveLogicalModelCatalogEntryState({
            evaluation,
          }).routeProjection,
        ).runtimeEntry;
        return { evaluation, entry: projected, sourceEntry: runtimeEntry };
      };
    },
    runtimeChoices(
      entry: ModelCatalogEntry,
      variants: readonly ModelCatalogEntry[] = [entry],
      requestedCliRuntime?: string,
    ): string[] | undefined {
      const resolveRequestedBinding = () =>
        resolveCliRuntimeModelBackendBinding({
          provider: entry.provider,
          runtime: requestedCliRuntime,
          config: params.cfg,
        });
      const requestedBinding = requestedCliRuntime
        ? params.pluginRegistry
          ? withPluginRuntimeRegistryScope(params.pluginRegistry, resolveRequestedBinding)
          : resolveRequestedBinding()
        : undefined;
      const initial = evaluateEntry(entry, variants);
      const selected = resolveCatalogDecisionRuntime({
        cfg: params.cfg,
        agentId: params.agentId,
        entry,
        evaluation: initial,
        pluginRegistry: params.pluginRegistry,
        resolveOpenAIProviderRoutes,
      });
      const candidates = new Set([
        selected?.id ?? "openclaw",
        ...(requestedBinding ? [requestedBinding.runtime] : []),
        "openclaw",
        ...(params.pluginRegistry?.agentHarnesses.map(({ harness }) => harness.id) ?? []),
        ...variants.flatMap((variant) => (variant.nativeRuntime ? [variant.nativeRuntime] : [])),
        ...(initial.routeResolution?.kind === "routes"
          ? initial.routeResolution.routes.flatMap(
              (route) => route.runtimePolicy?.compatibleIds ?? [],
            )
          : []),
        ...cliRuntimeBindings
          .filter(
            (binding) =>
              normalizeProviderId(binding.provider) === normalizeProviderId(entry.provider),
          )
          .map((binding) => binding.runtime),
      ]);
      const choices: string[] = [];
      let unknown = false;
      for (const runtimeId of candidates) {
        const host = evaluateEntry(entry, variants, runtimeId);
        const evaluation = evaluateNative(entry, host, runtimeId);
        if (evaluation.availability === undefined) {
          unknown = true;
        }
        if (evaluation.availability !== true) {
          continue;
        }
        const route = evaluation.selectedRoute;
        const policy = resolveAgentHarnessPolicy({
          config: params.cfg,
          agentId: params.agentId,
          provider: entry.provider,
          modelId: entry.id,
          modelApi: route?.api ?? entry.api,
          modelBaseUrl: route?.baseUrl ?? entry.baseUrl,
          requestTransportOverrides: route?.requestTransportOverrides,
          resolveOpenAIProviderRoutes,
        });
        if (policy.forcedByEnvironment && policy.runtime !== runtimeId) {
          continue;
        }
        const compatible = evaluation.selectedRoute?.runtimePolicy?.compatibleIds;
        if (compatible && !compatible.includes(runtimeId)) {
          continue;
        }
        if (evaluation.runtimeAuth && evaluation.runtimeAuth.id !== runtimeId) {
          continue;
        }
        if (
          runtimeId !== "openclaw" &&
          runtimeId !== requestedBinding?.runtime &&
          !cliRuntimeBindings.some(
            (binding) =>
              binding.runtime === runtimeId &&
              normalizeProviderId(binding.provider) === normalizeProviderId(entry.provider),
          )
        ) {
          const harness = params.pluginRegistry?.agentHarnesses.find(
            (registration) => registration.harness.id === runtimeId,
          )?.harness;
          if (!harness) {
            unknown ||= params.pluginRegistry === undefined;
            continue;
          }
          const supported = harness.supports(
            buildAgentHarnessSupportContext({
              config: params.cfg,
              agentId: params.agentId,
              provider: entry.provider,
              modelId: entry.id,
              requestedRuntime: runtimeId,
              providerOwnership: resolveProviderRefOwnership({
                provider: entry.provider,
                config: params.cfg,
                workspaceDir,
                metadataSnapshot,
              }),
              modelProvider: {
                api: route?.api ?? entry.api,
                baseUrl: route?.baseUrl ?? entry.baseUrl,
                runtimePolicy: route?.runtimePolicy,
                requestTransportOverrides: route?.requestTransportOverrides,
                preparedAuth: evaluation.selectedCredential,
              },
            }),
          );
          if (!supported.supported) {
            continue;
          }
        }
        choices.push(runtimeId);
      }
      return choices.length === 0 && unknown ? undefined : choices;
    },
    authMaterializations: preparedRuntimeAuthMaterializations,
    cliRuntimeBindings,
    pluginRegistry: params.pluginRegistry,
    isAuthCurrent,
    isCurrent,
    assertCurrent: () => {
      if (!isCurrent()) {
        throw new PreparedModelRuntimePublicationSupersededError(
          "Model catalog changed while selecting runtimes",
        );
      }
    },
    observationConfig: params.observationConfig,
  };
}

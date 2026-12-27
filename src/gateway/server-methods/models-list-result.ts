import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type {
  ModelChoice,
  ModelsListResult,
} from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import { resolveAgentEntry } from "../../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir, resolveAmbientOwnerAgentId } from "../../agents/agent-scope.js";
import { resolveConfiguredModelEntries } from "../../agents/configured-model-entries.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import type { ModelAuthAvailabilityEvaluation } from "../../agents/model-auth-availability.js";
import { projectModelCatalogAccessPrograms } from "../../agents/model-catalog-access-programs.js";
import {
  createModelCatalogDecisions,
  prepareModelCatalogDecisions,
  resolveCatalogDecisionRuntime,
  type ModelCatalogDecisionParams,
} from "../../agents/model-catalog-decisions.js";
import { createModelPickerRecommendationRank } from "../../agents/model-catalog-order.js";
import { prepareModelCatalogView } from "../../agents/model-catalog-view.js";
import {
  resolveLogicalModelCatalogEntryState,
  prepareLogicalVisibleModelCatalog,
} from "../../agents/model-catalog-visibility.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { createModelSpeedPolicyResolver } from "../../agents/model-fast-mode.js";
import {
  nativeRuntimeRejectsAudio,
  selectedAccountAudioInput,
  selectedRuntimeRejectsRecording,
  createConfiguredInputLookup,
  supportsRecordingInput,
  supportsRecordingRuntime,
} from "../../agents/model-input.js";
import { splitTrailingAuthProfile as splitProfile } from "../../agents/model-ref-profile.js";
import {
  omitCliRuntimeAliasTwins,
  resolveCliRuntimeTwinRoute,
  type CliRuntimeTwinRoute,
} from "../../agents/model-runtime-aliases.js";
import { resolveDefaultModelForAgent } from "../../agents/model-selection-config.js";
import { dedupeModelCatalogEntries } from "../../agents/model-selection-shared.js";
import {
  createModelVisibilityPolicy,
  RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
} from "../../agents/model-visibility-policy.js";
import {
  createModelCatalogIdentityKeyResolver,
  resolveModelCatalogIdentityKey,
} from "../../agents/openai-model-routes.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { publishedModelCatalogOwnerMatchesAgent } from "../../agents/prepared-model-catalog-owner.js";
import { copyPreparedModelFullCatalogAuth } from "../../agents/prepared-model-runtime-auth.js";
import {
  PreparedModelRuntimeOwnerNotPublishedError,
  PreparedModelRuntimePublicationSupersededError,
} from "../../agents/prepared-model-runtime.errors.js";
import { isPreparedModelCatalogFull } from "../../agents/prepared-model-runtime.full-catalog.js";
import { preparedModelRuntimeConfigsMatch } from "../../agents/prepared-model-runtime.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { resolveDefaultAgentWorkspaceDir } from "../../agents/workspace.js";
import { getRuntimeConfigSourceSnapshot } from "../../config/config.js";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import { resolveModelProviderCapabilities } from "../../plugins/provider-login-options.js";
import { resolveProviderModelCatalogId } from "../../plugins/provider-model-routes.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withCurrentReadAuthority } from "../../shared/current-read-authority.js";
import { resolveAgentSelectionPolicy } from "../agent-selection-policy.js";
import { readDeclaredProviderNames } from "../provider-presentation.js";
import { loadDeferredCatalog } from "../server-model-catalog-auth.js";
import { resolveGatewayModelThinkingProfile } from "../session-utils-model.js";
import { projectWorkerPlacementAgentRuntime } from "../worker-environments/placement-session-runtime.js";
import { prepareChatAccountSelection } from "./chat-account-selection.js";
import type { ChatMetadataSessionEntry } from "./chat-metadata-contract.js";
import {
  previewSessionCatalogEntry,
  resolveSessionCatalogProfiles,
} from "./chat-metadata-session-projection.js";
import { createModelsListProviderFilter, listDecisionModels } from "./models-list-capabilities.js";
import { readModelsListCatalog } from "./models-list-catalog.js";
import {
  preparedRecordingCatalog,
  type BuildModelsListResultParams,
} from "./models-list-context.js";
import {
  buildPublicModelProjection,
  projectModelCatalogRefreshStatus,
  projectModelServiceTiers,
  projectProviderCatalogOutcomes,
  retainModelChoiceAccountPin,
} from "./models-list-public-projection.js";
import { resolveDefaultModelsPreview } from "./models-list-result.default-models.js";
import { prepareModelPickerRuntimeProjection } from "./models-list-runtime-choices.js";

type StatedRuntimeModelChoice = ModelChoice & {
  agentRuntime: NonNullable<ModelChoice["agentRuntime"]>;
};

type PreparedModelsListResult = {
  read: () => ModelsListResult;
  isCurrent: () => boolean;
};

export async function buildModelsListResult(
  params: BuildModelsListResultParams,
): Promise<ModelsListResult> {
  const prepared = await prepareModelsListResult(params);
  if (!prepared.isCurrent()) {
    throw new PreparedModelRuntimePublicationSupersededError(
      "Model catalog changed while preparing this result. Retry the request.",
    );
  }
  params.readScope?.draftAccountSelection?.assertCurrent();
  return prepared.read();
}

export async function prepareModelsListResult({
  preparationAuthority,
  ...params
}: BuildModelsListResultParams): Promise<PreparedModelsListResult> {
  const { source } = params;
  const scope = params.readScope;
  const publicationScope = params.publicationScope ?? scope;
  const draft = scope?.draftAccountSelection;
  const authority =
    preparationAuthority ??
    (draft
      ? {
          withCurrent: publicationScope?.withCurrent,
          assertCurrent: () => {
            draft.assertCurrent();
            publicationScope?.assertCurrent?.();
          },
        }
      : publicationScope);
  const useRequesterDefaults = !scope?.sessionKey && !scope?.sessionEntry;
  draft?.assertCurrent();
  const publishedOwner = source.kind === "published" ? source.owner : undefined;
  const initialConfig =
    source.kind === "published" ? source.owner.config : source.context.getRuntimeConfig();
  const initialAgentId = resolveAmbientOwnerAgentId(initialConfig, params.agentId);
  const view = params.params.view ?? "default";
  const refresh = params.params.refresh === true;
  const preloadedCatalog =
    params.preloadedCatalog?.agentId === initialAgentId &&
    preparedModelRuntimeConfigsMatch(params.preloadedCatalog.config, initialConfig)
      ? params.preloadedCatalog
      : undefined;
  const usedPreloadedCatalog =
    preloadedCatalog !== undefined && params.catalogProjector !== undefined;
  if (source.kind === "gateway" && refresh && !params.preloadedOnly) {
    await loadDeferredCatalog(source.context, initialAgentId, {
      readOnly: false,
      refreshFullCatalog: params.waitForCatalogRefresh ? "wait" : true,
      ...(params.params.provider ? { providerDiscoveryProviderIds: [params.params.provider] } : {}),
    });
    await withCurrentReadAuthority(authority, () => {});
  }
  const ownerSnapshot =
    source.kind === "gateway" && !usedPreloadedCatalog
      ? await readModelsListCatalog(source.context, initialAgentId, authority)
      : undefined;
  await withCurrentReadAuthority(authority, () => {});
  if (!publishedOwner && !usedPreloadedCatalog && !ownerSnapshot) {
    throw new PreparedModelRuntimeOwnerNotPublishedError(
      "Model catalog is not ready. Retry after Gateway startup or refresh finishes.",
    );
  }
  if (
    ownerSnapshot &&
    params.agentId !== undefined &&
    !publishedModelCatalogOwnerMatchesAgent(ownerSnapshot, initialAgentId)
  ) {
    return { read: () => ({ models: [] }), isCurrent: () => true };
  }
  const snapshot =
    publishedOwner?.modelCatalog ??
    (usedPreloadedCatalog ? preloadedCatalog.snapshot : ownerSnapshot);
  if (!snapshot) {
    throw new Error("Model catalog omitted its published snapshot");
  }
  const sourceOwner = publishedOwner ?? ownerSnapshot;
  const cfg = captureRuntimeConfig(sourceOwner?.config ?? initialConfig);
  const agentId = sourceOwner?.agentId ?? initialAgentId;
  const sessionEntry: ChatMetadataSessionEntry | undefined = draft
    ? { authProfileOverride: draft.authProfileId, authProfileOverrideSource: "user" }
    : previewSessionCatalogEntry(
        scope?.sessionEntry,
        initialConfig,
        initialAgentId,
        snapshot,
        scope,
      );
  const profiles = resolveSessionCatalogProfiles(sessionEntry, initialConfig, initialAgentId);
  const workspaceDir =
    sourceOwner?.workspaceDir ??
    resolveAgentWorkspaceDir(cfg, agentId) ??
    resolveDefaultAgentWorkspaceDir();
  const preparedProjectionOwner = sourceOwner ?? params.catalogProjector;
  const metadataSnapshot = preparedProjectionOwner?.metadataSnapshot;
  const preparedAuthStore = preparedProjectionOwner?.authStore;
  const preparedPluginRegistry = preparedProjectionOwner?.pluginRegistry;
  return withPluginRuntimeRegistryScope(preparedPluginRegistry, async () => {
    const preparedOwnerIsCurrent = preparedProjectionOwner?.isCurrent;
    const isCurrent = () =>
      preparedOwnerIsCurrent?.() === true && publicationScope?.isCurrent?.() !== false;
    if (!metadataSnapshot || !preparedAuthStore) {
      throw new Error("Gateway model catalog owner omitted prepared metadata or auth state");
    }
    const availableDecisionModels = listDecisionModels({
      config: cfg,
      snapshot: metadataSnapshot,
      catalog: snapshot.entries,
    });
    const savedModel =
      scope?.turnModel?.retainedOverride ??
      (!scope?.turnModel || scope.turnModel.replacedOverride
        ? resolveSessionModelRef(cfg, scope?.sessionEntry, agentId, {
            allowPluginNormalization: false,
          })
        : undefined);
    const selectedModel = scope?.turnModel ?? savedModel;
    const retainedModel =
      params.includeManualSelection &&
      view === "configured" &&
      (scope?.sessionEntry || scope?.turnModel)
        ? (savedModel ?? selectedModel)
        : undefined;
    const preparedCatalog = prepareModelCatalogView({
      cfg,
      agentId,
      agentDir: sourceOwner?.agentDir,
      workspaceDir,
      snapshot,
      view,
      retainedModel,
      selectedModel,
      metadataSnapshot,
      pluginRegistry: preparedPluginRegistry,
      isCurrent,
      observationConfig: preparedProjectionOwner?.observationConfig,
    });
    draft?.assertCurrent();
    const decisionOwner = () => ({
      cfg,
      agentId,
      metadataSnapshot,
      preparedAuthStore,
      accountCatalog: preparedProjectionOwner?.accountCatalog,
      preparedRuntimeAuthModes: preparedProjectionOwner?.authModes,
      preparedRuntimeAuthMaterializations: preparedProjectionOwner?.authMaterializations,
      pluginRegistry: preparedPluginRegistry,
      isCurrent,
      observationConfig: preparedProjectionOwner?.observationConfig,
    });
    const projectorParams: ModelCatalogDecisionParams = {
      ...decisionOwner(),
      agentDir: sourceOwner?.agentDir,
      workspaceDir,
      snapshot: {
        ...snapshot,
        entries: preparedCatalog.catalog,
        get pendingProviders() {
          return snapshot.pendingProviders;
        },
        get refreshFailed() {
          return snapshot.refreshFailed;
        },
        get refreshFailures() {
          return snapshot.refreshFailures;
        },
      },
      preparedSyntheticAuthComplete: publishedOwner
        ? isPreparedModelCatalogFull(publishedOwner.modelCatalog)
        : ownerSnapshot?.catalogComplete === true,
      requesterProfileId:
        view === "provider-config" || !useRequesterDefaults
          ? undefined
          : (draft?.owner ?? params.requesterProfileId),
      ...(view === "provider-config" ? {} : profiles),
      routeResolverFactory: params.routeResolverFactory,
    };
    copyPreparedModelFullCatalogAuth(snapshot, projectorParams.snapshot);
    const preloadedProjector = usedPreloadedCatalog ? params.catalogProjector : undefined;
    const projector = preloadedProjector
      ? await withCurrentReadAuthority(authority, () => preloadedProjector)
      : await prepareModelCatalogDecisions(projectorParams, authority);
    if (view !== "provider-config") {
      await projector.prepareSelectedAccountCatalog(
        () => {
          draft?.assertCurrent();
          publicationScope?.assertCurrent?.();
          if (!isCurrent()) {
            throw new PreparedModelRuntimePublicationSupersededError(
              "Selected account catalog changed",
            );
          }
        },
        {
          refresh: refresh && !params.preloadedOnly && !params.params.preparedOnly,
          withCurrent: authority?.withCurrent,
          beforeRequest: publicationScope?.beforeRequest,
        },
      );
    }
    await withCurrentReadAuthority(authority, () => {});
    const { routeVariants, providerOutcomes, entries: snapshotEntries } = projector.snapshot;
    const allRows = dedupeModelCatalogEntries([...preparedCatalog.catalog, ...snapshotEntries]);
    const catalog = allRows.filter((entry) => entry.inference?.chat !== false);
    const { evaluateNative } = projector;
    const { normalizeProvider, providerFilter, matchesProvider } = createModelsListProviderFilter({
      config: cfg,
      metadataSnapshot,
      catalog,
      pluginRegistry: preparedPluginRegistry,
      provider: params.params.provider,
    });
    const decisionModels = availableDecisionModels.filter(matchesProvider);
    const publicProviderOutcomes = projectProviderCatalogOutcomes(providerOutcomes);
    const visibilityPolicy = createModelVisibilityPolicy({
      cfg,
      catalog: allRows,
      defaultProvider: DEFAULT_PROVIDER,
      defaultModel: preparedCatalog.defaultModel,
      agentId,
      ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
      manifestPlugins: metadataSnapshot,
    });
    draft?.assertCurrent();
    const modelPreviews = await resolveDefaultModelsPreview({
      cfg,
      agentId,
      agentDir: sourceOwner?.agentDir,
      workspaceDir,
      metadataSnapshot,
      preparedAuthStore,
      preparedRuntimeAuthModes: preparedProjectionOwner?.authModes,
      preparedRuntimeAuthMaterializations: preparedProjectionOwner?.authMaterializations,
      pluginRegistry: preparedPluginRegistry,
      snapshot,
      isCurrent,
      request: params.params,
      view,
    });
    draft?.assertCurrent();
    const outcomeProjection = {
      ...modelPreviews,
      ...(publicProviderOutcomes?.length ? { providerOutcomes: publicProviderOutcomes } : {}),
    };
    const readAccountSelection =
      view === "provider-config" || (!scope && !params.requesterProfileId)
        ? undefined
        : await withCurrentReadAuthority(authority, () =>
            prepareChatAccountSelection({
              authStore: projector.authStore,
              sessionEntry: draft ? sessionEntry : scope?.sessionEntry,
              requesterProfileId:
                draft?.owner ?? scope?.requesterProfileId ?? params.requesterProfileId,
            }),
          );
    await withCurrentReadAuthority(authority, () => {});
    const readOutcomeProjection = () => {
      const accountSelection = readAccountSelection?.();
      const isVisibleProvider = (provider: string) =>
        (!providerFilter || normalizeProvider(provider) === providerFilter) &&
        (["all", "provider-config"].includes(view) ||
          visibilityPolicy.allowAny ||
          [...visibilityPolicy.allowedKeys].some((key) => key.startsWith(`${provider}/`)));
      return {
        ...outcomeProjection,
        ...projectModelCatalogRefreshStatus({
          snapshot,
          pendingProviders: projector.snapshot.pendingProviders,
          isVisibleProvider,
        }),
        ...(accountSelection ? { accountSelection } : {}),
        ...(decisionModels.length ? { decisionModels } : {}),
      };
    };
    const includeProviderCapabilities = params.params.includeProviderCapabilities === true;
    const capableProviders = includeProviderCapabilities
      ? resolveModelProviderCapabilities({ config: cfg, metadataSnapshot, workspaceDir })
      : undefined;
    const apiKeyProviders = new Map(
      capableProviders?.capabilities.map(({ provider, apiKeySupported }) => [
        provider,
        apiKeySupported,
      ]),
    );
    let modelSelectionPolicy: ModelsListResult["modelSelectionPolicy"];
    const channelModel = scope?.turnModel?.channelSelection;
    if (scope?.turnModel?.unsupportedChat) {
      modelSelectionPolicy = { restricted: true, defaultModel: null };
    } else if (
      view !== "provider-config" &&
      (channelModel || visibilityPolicy.hasProviderWildcards) &&
      !providerFilter
    ) {
      const primary =
        channelModel ??
        resolveDefaultModelForAgent({
          cfg,
          agentId,
          manifestPlugins: metadataSnapshot,
          ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
        });
      modelSelectionPolicy = resolveAgentSelectionPolicy(visibilityPolicy, primary);
    }
    const manualSelectionAllowed = params.includeManualSelection
      ? visibilityPolicy.allows
      : undefined;
    const configuredEntriesParams = {
      cfg,
      defaultModel: preparedCatalog.defaultModel,
      canonicalizeRef: (ref) => ({
        ...ref,
        model:
          resolveProviderModelCatalogId({ provider: ref.provider, modelId: ref.model }) ??
          ref.model,
      }),
      ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
      manifestPlugins: metadataSnapshot,
    } satisfies Parameters<typeof resolveConfiguredModelEntries>[0];
    const configuredEntriesByKey = resolveConfiguredModelEntries({
      ...configuredEntriesParams,
      agentId,
    }).byKey;
    const defaultEntriesByKey =
      modelPreviews &&
      Object.values(cfg.agents?.defaults?.models ?? {}).some(
        (entry) => entry.pickerRuntimes?.length,
      )
        ? resolveConfiguredModelEntries(configuredEntriesParams).byKey
        : undefined;
    const previewDefaultBase = Boolean(
      modelPreviews &&
      Object.values(resolveAgentEntry(cfg, agentId)?.models ?? {}).some(
        ({ agentRuntime }) => agentRuntime,
      ),
    );
    const createPublicProjector = (
      decisions: ReturnType<typeof createModelCatalogDecisions>,
      modelCatalog: ModelCatalogEntry[],
    ) => {
      const accountCatalog = preparedProjectionOwner?.accountCatalog;
      const includeDetails = params.params.includeDetails;
      const projectionIsCurrent =
        view === "provider-config" ? isCurrent : () => isCurrent() && decisions.isCurrent();
      const lookup = createConfiguredInputLookup(cfg);
      const fastMode = createModelSpeedPolicyResolver({
        cfg,
        agentId,
        catalog: modelCatalog,
        metadataSnapshot,
        pluginRegistry: preparedPluginRegistry,
      });
      const declaredNames = readDeclaredProviderNames(preparedPluginRegistry);
      const prepared = new WeakMap<ModelCatalogEntry, Map<string, StatedRuntimeModelChoice>>();
      return (
        entry: ModelCatalogEntry,
        evaluation: ModelAuthAvailabilityEvaluation,
        runtimeChoice?: string,
      ): ModelChoice => {
        const runtimeKey = runtimeChoice ?? "";
        let preparedEntry = prepared.get(entry)?.get(runtimeKey);
        if (!preparedEntry) {
          const configuredEntry = configuredEntriesByKey.get(
            buildModelCatalogRef(entry.provider, entry.id),
          );
          const alias = configuredEntry?.aliases.at(-1);
          const publicEntry = configuredEntry?.aliasDisabled
            ? Object.assign({}, entry, { alias: undefined })
            : alias && alias !== entry.alias
              ? Object.assign({}, entry, { alias })
              : entry;
          const capabilityProvider = capableProviders?.resolveProvider(entry.provider);
          const selectedRuntime = runtimeChoice
            ? { id: runtimeChoice, source: "model" as const }
            : (resolveCatalogDecisionRuntime({
                cfg,
                agentId,
                entry,
                evaluation,
                pluginRegistry: preparedPluginRegistry,
                resolveOpenAIProviderRoutes: decisions.resolveOpenAIProviderRoutes,
              }) ?? { id: "openclaw", source: "implicit" as const });
          const agentRuntime = preparedPluginRegistry
            ? withPluginRuntimeRegistryScope(preparedPluginRegistry, () =>
                projectWorkerPlacementAgentRuntime(selectedRuntime),
              )
            : projectWorkerPlacementAgentRuntime(selectedRuntime);
          const thinkingProfile =
            typeof publicEntry.reasoning !== "boolean"
              ? undefined
              : resolveGatewayModelThinkingProfile({
                  cfg,
                  agentId,
                  provider: entry.provider,
                  model: entry.id,
                  agentRuntime: selectedRuntime.id,
                  modelCatalog,
                  // The selected variant carries its own route metadata and prepared policy.
                  // Looking up the policy provider by name can select a different model's row.
                  catalogResolver: () => entry,
                  configuredReasoning: publicEntry.configuredReasoning ?? publicEntry.reasoning,
                });
          const fastModeState = resolveFastModeState({
            cfg,
            agentId,
            provider: entry.provider,
            model: entry.id,
          });
          const providerName = declaredNames.get(normalizeProviderId(entry.provider));
          preparedEntry = {
            ...buildPublicModelProjection(publicEntry, { includeDetails }),
            ...(providerName ? { providerName } : {}),
            ...(manualSelectionAllowed
              ? {
                  manualSelectionAllowed: manualSelectionAllowed({
                    provider: entry.provider,
                    model: entry.id,
                  }),
                }
              : {}),
            ...(configuredEntry?.tags.size ? { tags: [...configuredEntry.tags] } : {}),
            agentRuntime,
            ...thinkingProfile,
            ...(fastModeState.source === "default"
              ? {}
              : { effectiveFastMode: fastModeState.mode }),
            ...(capabilityProvider && apiKeyProviders.has(capabilityProvider)
              ? {
                  apiKeySupported: apiKeyProviders.get(capabilityProvider) === true,
                }
              : {}),
            ...(view === "provider-config" && entry.input?.length ? { input: entry.input } : {}),
          };
          const entries = prepared.get(entry) ?? new Map<string, StatedRuntimeModelChoice>();
          entries.set(runtimeKey, preparedEntry);
          prepared.set(entry, entries);
        }
        const projectedAvailability = evaluation.availability;
        const runtimeId = preparedEntry.agentRuntime.id;
        const speedPolicy = fastMode(entry, evaluation, runtimeId);
        const nativeVariant = preparedCatalog
          .variantsOf(entry)
          ?.find((variant) => variant.nativeRuntime === runtimeId);
        const nativeTiers = nativeVariant?.compat?.supportedServiceTiers;
        const projectedTiers = projectModelServiceTiers({
          config: cfg,
          agentId,
          pluginRegistry: preparedPluginRegistry,
          snapshot: decisions.snapshot,
          entry,
          evaluation,
          runtimeId,
          modelServiceTiers: speedPolicy.serviceTiers,
          isCurrent: projectionIsCurrent,
        });
        const serviceTiers = nativeTiers
          ? projectedTiers?.filter((tier) => nativeTiers.includes(tier))
          : projectedTiers;
        const supportsFastMode =
          nativeTiers && !nativeTiers.includes("priority") && !serviceTiers?.includes("ultrafast")
            ? false
            : speedPolicy.supportsFastMode;
        const credential = evaluation.selectedCredential;
        const route = evaluation.selectedRoute;
        const serviceTierObservations =
          projectionIsCurrent() &&
          evaluation.availability === true &&
          speedPolicy.supportsServiceTierRecovery &&
          credential &&
          credential.source !== "harness" &&
          route
            ? accountCatalog?.readServiceTierObservations({
                identityKey: credential.identityKey,
                modelId: entry.id,
                runtimeId,
                api: route.api,
                baseUrl: route.baseUrl,
              })
            : undefined;
        const pinnedProfileId = decisions.pinnedProfileForEntry(entry);
        const accountAudio = selectedAccountAudioInput(
          decisions,
          evaluation.selectedProfileId,
          entry,
          route ?? entry,
        );
        const nativeDenied =
          selectedRuntimeRejectsRecording(decisions, runtimeId, credential) ||
          nativeRuntimeRejectsAudio(
            nativeVariant,
            route ?? entry,
            evaluation.selectedProfileId,
            decisions,
          );
        const recording =
          !nativeDenied &&
          supportsRecordingRuntime(runtimeId) &&
          (pinnedProfileId === undefined || pinnedProfileId === evaluation.selectedProfileId) &&
          supportsRecordingInput(entry, route, {
            cfg,
            lookup,
            accountAudio,
            manifestRegistry: metadataSnapshot?.manifestRegistry,
          });
        const deniedInput =
          !recording &&
          (nativeDenied || accountAudio === false || entry.inference?.audioInput === false) &&
          preparedEntry.input?.includes("audio")
            ? preparedEntry.input.filter((modality) => modality !== "audio")
            : undefined;
        const choice: ModelChoice = {
          ...preparedEntry,
          ...(recording
            ? {
                input: entry.input?.includes("audio")
                  ? entry.input
                  : [...(entry.input ?? ["text"]), "audio" as const],
              }
            : deniedInput !== undefined
              ? { input: deniedInput.length > 0 ? deniedInput : ["text"] }
              : {}),
          ...(supportsFastMode === undefined ? {} : { supportsFastMode }),
          ...(speedPolicy.supportsServiceTierRecovery === true
            ? { supportsServiceTierRecovery: true }
            : {}),
          ...(serviceTiers === undefined ? {} : { serviceTiers }),
          ...(view === "provider-config"
            ? {}
            : projectModelCatalogAccessPrograms({
                config: cfg,
                agentId,
                snapshot: decisions.snapshot,
                entry,
                evaluation,
                runtimeId,
                isCurrent: projectionIsCurrent,
              })),
          ...(serviceTierObservations?.length
            ? {
                serviceTierObservation: serviceTierObservations.at(-1),
                serviceTierObservations: serviceTierObservations.toSorted((a, b) =>
                  a.requestedTier.localeCompare(b.requestedTier),
                ),
              }
            : {}),
          ...(projectedAvailability === undefined ? {} : { available: projectedAvailability }),
          ...(projectedAvailability === false && evaluation.unavailableReason
            ? {
                unavailableReason: evaluation.unavailableReason,
                ...(evaluation.unavailableUntil !== undefined
                  ? { unavailableUntil: evaluation.unavailableUntil }
                  : {}),
              }
            : {}),
        };
        return retainModelChoiceAccountPin(choice, pinnedProfileId !== undefined);
      };
    };

    if (view === "provider-config") {
      const sourceConfig = getRuntimeConfigSourceSnapshot() ?? cfg;
      const inventorySnapshot = {
        entries: preparedCatalog.providerInventory(sourceConfig, catalog),
        routeVariants,
        ...(providerOutcomes?.length ? { providerOutcomes } : {}),
      };
      const inventoryProjector = createModelCatalogDecisions({
        ...decisionOwner(),
        snapshot: inventorySnapshot,
        ...(params.routeResolverFactory
          ? { routeResolverFactory: params.routeResolverFactory }
          : {}),
      });
      const inventory = await inventoryProjector.projectCatalog(authority);
      const entries = await withCurrentReadAuthority(authority, () =>
        inventory.map((entry) => ({
          entry,
          host: inventoryProjector.evaluateEntry(entry),
        })),
      );
      const projectPublic = createPublicProjector(inventoryProjector, inventory);
      return {
        isCurrent: () => isCurrent() && inventoryProjector.isCurrent(),
        read: () => ({
          models: entries
            .filter(({ entry }) => matchesProvider(entry))
            .map(({ entry, host }) => projectPublic(entry, evaluateNative(entry, host))),
          ...readOutcomeProjection(),
        }),
      };
    }
    const evaluations = new Map<string, ModelAuthAvailabilityEvaluation>();
    const projectRuntimes = new Map<string, (row: ModelChoice) => void>();
    const twinRoutes = new Map<string, CliRuntimeTwinRoute>();
    const selectionPolicies =
      view === "all"
        ? []
        : [
            visibilityPolicy,
            ...Object.values(cfg.gateway?.roles?.definitions ?? {}).flatMap(
              ({ modelPolicy }) =>
                prepareOperatorModelPolicy({
                  cfg,
                  policy: modelPolicy,
                  manifestPlugins: metadataSnapshot,
                }) ?? [],
            ),
          ];
    const projectPublic = createPublicProjector(projector, catalog);
    const readCatalog = await withCurrentReadAuthority(authority, () =>
      prepareLogicalVisibleModelCatalog({
        cfg,
        projection: "runtimeEntry",
        isCurrent: () => isCurrent() && projector.isCurrent(),
        metadataSnapshot,
        catalog: view === "all" && providerFilter ? catalog.filter(matchesProvider) : catalog,
        defaultProvider: DEFAULT_PROVIDER,
        defaultModel: preparedCatalog.defaultModel,
        agentId,
        workspaceDir,
        view,
        policy: visibilityPolicy,
        retainedModel,
        selectedModel,
        routeVariants,
        prepareEntry: (entry, variants) => {
          const key = resolveModelCatalogIdentityKey(entry);
          const twin =
            view === "all"
              ? undefined
              : resolveCliRuntimeTwinRoute(entry, {
                  config: cfg,
                  agentId,
                  cliRuntimeBindings: projector.cliRuntimeBindings,
                });
          if (twin) {
            twinRoutes.set(key, twin);
          }
          const ref = buildModelCatalogRef(entry.provider, entry.id);
          const { host, project } = prepareModelPickerRuntimeProjection({
            cfg,
            agentId,
            entry,
            variants,
            requestedRuntimes: configuredEntriesByKey.get(ref)?.pickerRuntimes,
            defaultRuntimes: defaultEntriesByKey?.get(ref)?.pickerRuntimes,
            previewDefaultBase,
            decisions: projector,
            evaluateNative,
            projectPublic,
          });
          if (project) {
            projectRuntimes.set(key, project);
          }
          return () => {
            const evaluation = evaluateNative(entry, host);
            evaluations.set(key, evaluation);
            const syntheticLocal =
              evaluation.routeResolution === null &&
              normalizeProviderId(entry.provider) !== "openai" &&
              evaluation.availability === undefined &&
              evaluation.evidence === "synthetic";
            return resolveLogicalModelCatalogEntryState({
              evaluation,
              authBacked: evaluation.availability === true || syntheticLocal,
            });
          };
        },
      }),
    );

    return {
      isCurrent: () => isCurrent() && projector.isCurrent(),
      read: () => {
        const currentCatalog = readCatalog();
        const keyOf = createModelCatalogIdentityKeyResolver();
        const recommendationRank = createModelPickerRecommendationRank(cfg);
        const result: ModelsListResult = {
          ...(modelSelectionPolicy ? { modelSelectionPolicy } : {}),
          models: omitCliRuntimeAliasTwins(
            currentCatalog.filter(matchesProvider).map((entry) => {
              const key = keyOf(entry);
              const evaluation = evaluations.get(key);
              if (!evaluation) {
                throw new Error("Model catalog publication omitted prepared auth evaluation");
              }
              const projected = projectPublic(entry, evaluation);
              projectRuntimes.get(key)?.(projected);
              if (recommendationRank(entry) !== undefined) {
                projected.recommended = true;
              }
              return { row: projected, twin: twinRoutes.get(key) };
            }),
            selectionPolicies,
          ),
          ...readOutcomeProjection(),
        };
        if (view === "configured" && !providerFilter) {
          preparedRecordingCatalog.set(result.models, {
            projector,
            params: projectorParams,
            project({ id, name, provider }, preferred, native, owner = projector) {
              const matches = (v: ModelCatalogEntry) => v.id === id && v.provider === provider;
              const row = snapshotEntries.find(matches) ?? { id, name, provider };
              const variants = preparedCatalog.variantsOf(row) ?? snapshotEntries.filter(matches);
              if (native) {
                const { profile } = splitProfile(id);
                const entry = variants.find(
                  (v) => v.nativeRuntime === preferred && splitProfile(v.id).profile === profile,
                );
                if (!entry || entry.inference?.chat === false) {
                  return undefined;
                }
                const auth = { availability: undefined, routeResolution: null };
                const audio = entry.inference?.audioInput !== false;
                const input = entry.input?.filter((kind) => audio || kind !== "audio");
                const logical = { ...entry, id, name, provider };
                return { ...projectPublic(logical, auth, preferred), input };
              }
              const asRow =
                owner === projector ? projectPublic : createPublicProjector(owner, catalog);
              const base = () => asRow(row, owner.evaluateEntry(row, variants)).agentRuntime?.id;
              const runtime = preferred === "auto" ? (base() ?? "openclaw") : preferred;
              const alt = owner.prepareRuntimeVariant(row, runtime, variants)();
              const ids = owner.runtimeChoices(alt.sourceEntry, variants, "compatible");
              return ids?.includes(runtime) ? asRow(alt.entry, alt.evaluation, runtime) : undefined;
            },
          });
        }
        return result;
      },
    };
  });
}

import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { raceWithTimeout } from "@openclaw/retry";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { resolveProviderRefOwnership } from "../plugins/providers.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createLazyPromise } from "../shared/lazy-promise.js";
import {
  CLAUDE_CLI_SETUP_GUIDANCE,
  resolveModelRuntimeRoute,
} from "../shared/model-runtime-route.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { FailoverError, isTimeoutError, MODEL_CHAT_UNSUPPORTED_TEXT } from "./failover/error.js";
import { normalizeProviderFailoverReason } from "./failover/signal.js";
import {
  isNativeModelProviderOwner,
  resolveAgentHarnessAutoSelectionHint,
} from "./harness/auto-selection.js";
import { IsolatedCatalogLookupUnavailableError } from "./harness/isolated-catalog-lookup.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import type { AgentHarnessImplementation } from "./harness/types.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { ModelFallbackCandidate } from "./model-fallback.types.js";
import { modelKey, type ModelRef } from "./model-ref-shared.js";
import { resolveConfiguredModelPolicyAllow } from "./model-selection-shared.js";
import { buildSuppressedBuiltInModelError } from "./model-suppression.js";
import { resolveNativeOwnedRuntimeModel } from "./native-owned-model.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import {
  hasCurrentPreparedModelCatalogReplacement,
  watchPreparedModelCatalogReplacement,
} from "./prepared-model-runtime.lifecycle.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { resolveProviderModelMaterializationAuthMode } from "./provider-model-route-auth.js";

const loadPreparedModelCatalog = createLazyPromise(() => import("./prepared-model-catalog.js"));
const loadModelResolver = createLazyPromise(() => import("./embedded-agent-runner/model.js"));
const loadProviderRuntime = createLazyPromise(() => import("../plugins/provider-runtime.js"));
const loadModelSelection = createLazyPromise(() => import("./model-selection.js"));
const loadModelRefProfile = createLazyPromise(() => import("./model-ref-profile.js"));
const loadModelCatalogDecisions = createLazyPromise(() => import("./model-catalog-decisions.js"));
const loadPreparedRuntimeAuth = createLazyPromise(() => import("./prepared-model-runtime-auth.js"));
const loadProviderModelRoute = createLazyPromise(() => import("./provider-model-route.js"));
const loadRuntimeModelMaterializer = createLazyPromise(
  () => import("./runtime-plan/materialize-model.js"),
);
const loadModelFallbackCandidates = createLazyPromise(
  () => import("./model-fallback-candidates.js"),
);
const loadProviderAuthAliases = createLazyPromise(() => import("./provider-auth-aliases.js"));
const loadPluginGenerationScope = createLazyPromise(
  () => import("../plugins/runtime/generation-scope.js"),
);
const loadModelCatalogEntry = createLazyPromise(() => import("./model-catalog-entry.js"));
const loadCatalogDecisionRuntime = createLazyPromise(
  () => import("./model-catalog-decision-runtime.js"),
);

type ChoiceCandidate = ModelRef & Pick<ModelFallbackCandidate, "configuredFallbackProfileId">;

type PreparedModelChoice =
  | { kind: "resolved"; ref: ModelRef; model: ProviderRuntimeModel; fallbackProfileId?: string }
  | { kind: "pending" | "automatic"; ref: ModelRef; fallbackProfileId?: string }
  | { kind: "unavailable"; error: string; forbidden?: true };

type ColdNativeRuntime = { id: string; harness?: AgentHarnessImplementation };

type ModelChoiceRequest = {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  raw: string;
  source: "override" | "automatic";
  resolvedRef?: ModelRef;
  fallbacks?: string[];
  spawn?: {
    signal?: AbortSignal;
    nativeLookupForbidden?: string | ((runtimeId: string) => string | undefined);
  };
};

export async function prepareModelChoice(params: ModelChoiceRequest): Promise<PreparedModelChoice> {
  return await prepareChoice(params, true);
}

async function prepareChoice(
  params: ModelChoiceRequest,
  allowReplacementRetry: boolean,
  parentWaiting?: () => boolean,
): Promise<PreparedModelChoice> {
  const { withPublishedPreparedModelCatalogOwner, materializePreparedModelCatalogOwner } =
    await loadPreparedModelCatalog();
  const { resolveModelAsync } = await loadModelResolver();
  const {
    buildModelAliasIndex,
    resolveAllowedModelRef,
    resolveDefaultModelForAgent,
    resolveModelRefFromString,
  } = await loadModelSelection();
  const { splitTrailingAuthProfile } = await loadModelRefProfile();
  const { prepareModelCatalogDecisions, resolveCatalogDecisionRuntime } =
    await loadModelCatalogDecisions();
  const { getPreparedModelRuntimeAuthStore } = await loadPreparedRuntimeAuth();
  const { projectProviderModelRouteConfig } = await loadProviderModelRoute();
  const { validatePreparedRuntimeModel } = await loadRuntimeModelMaterializer();
  const { resolveModelCandidateChain } = await loadModelFallbackCandidates();
  const { resolveProviderIdForAuth } = await loadProviderAuthAliases();
  const { withPluginRuntimeGenerationScope } = await loadPluginGenerationScope();
  return await withPublishedPreparedModelCatalogOwner(
    {
      config: params.cfg,
      agentId: params.agentId,
      workspaceDir: params.workspaceDir,
      readOnly: true,
    },
    (capturedOwner) => {
      let owner = capturedOwner;
      return withPluginRuntimeGenerationScope(owner, async (): Promise<PreparedModelChoice> => {
        const defaults = resolveDefaultModelForAgent({
          cfg: owner.config,
          agentId: params.agentId,
        });
        const selection = {
          cfg: owner.config,
          agentId: params.agentId,
          defaultProvider: defaults?.provider ?? DEFAULT_PROVIDER,
          defaultModel: defaults,
          catalog: owner.modelCatalog.entries,
          manifestPlugins: owner.metadataSnapshot.plugins,
          raw: params.raw,
        };
        const selected =
          params.source === "automatic" && params.resolvedRef
            ? { ref: params.resolvedRef }
            : params.source === "override"
              ? resolveAllowedModelRef(selection)
              : resolveModelRefFromString({
                  ...selection,
                  aliasIndex: buildModelAliasIndex(selection),
                });
        if (!selected) {
          return { kind: "unavailable", error: `invalid model: ${params.raw}` };
        }
        if ("error" in selected) {
          const policy = resolveConfiguredModelPolicyAllow(selection);
          return {
            kind: "unavailable",
            error: selected.error.startsWith("model not allowed:")
              ? `${selected.error}. Rejected by ${policy.configPath ?? policy.repairConfigPath}. Add the model or its provider wildcard to ${policy.repairConfigPath}, or choose an allowed model.`
              : selected.error,
          };
        }
        const requested = selected.ref;
        const isRequestedModel = (ref: ModelRef) =>
          ref.provider === requested.provider && ref.model === requested.model;
        const authOwner = (provider: string) =>
          resolveProviderIdForAuth(provider, {
            config: owner.config,
            workspaceDir: owner.workspaceDir,
            metadataSnapshot: owner.metadataSnapshot,
          });
        const requestedAuthOwner = authOwner(requested.provider);
        let coldRuntime: ColdNativeRuntime | undefined;
        let coldCatalogMiss = false;
        const resolveChoice = async (
          ref: ChoiceCandidate,
          isolatedCatalog?: ModelCatalogSnapshot,
          allowColdLookup = false,
        ): Promise<PreparedModelChoice> => {
          const authStore = getPreparedModelRuntimeAuthStore(owner);
          if (!authStore) {
            return {
              kind: "unavailable",
              error:
                "Model account facts are not prepared. Retry after configuration finishes loading.",
            };
          }
          const profileId =
            (isRequestedModel(ref) ? ref.configuredFallbackProfileId : undefined) ??
            (authOwner(ref.provider) === requestedAuthOwner
              ? splitTrailingAuthProfile(params.raw).profile
              : undefined);
          const key = `${ref.provider}/${ref.model}`;
          const matches = (row: ModelCatalogEntry) =>
            row.provider === ref.provider && row.id === ref.model;
          const decide = async (snapshot: typeof owner.modelCatalog) => {
            const decisions = await prepareModelCatalogDecisions({
              cfg: owner.config,
              agentId: params.agentId,
              agentDir: owner.agentDir,
              workspaceDir: owner.workspaceDir,
              snapshot,
              metadataSnapshot: owner.metadataSnapshot,
              preparedAuthStore: authStore,
              preparedRuntimeAuthModes: owner.authModes,
              pluginRegistry: owner.pluginRegistry,
              observationConfig: owner.observationConfig,
              isCurrent: owner.isCurrent,
              preferredProfileId: profileId,
              pinnedProfileId: profileId,
              profileProvider: ref.provider,
            });
            const entry = decisions.snapshot.entries.find(matches) ?? {
              provider: ref.provider,
              id: ref.model,
              name: ref.model,
            };
            const variants = decisions.snapshot.routeVariants.filter(matches);
            const host = decisions.evaluateEntry(entry, variants);
            return { decisions, entry, host, auth: decisions.evaluateNative(entry, host) };
          };
          const initial = await decide(isolatedCatalog ?? owner.modelCatalog);
          const { host } = initial;
          let { decisions, entry, auth } = initial;
          let renewalError: unknown;
          const missingRequestedSpawnRow =
            params.spawn &&
            allowColdLookup &&
            !decisions.snapshot.entries.some(matches) &&
            !decisions.snapshot.routeVariants.some(matches);
          const hasHostRoute =
            missingRequestedSpawnRow &&
            (profileId ||
              host.selectedCredential ||
              Object.values(authStore.profiles).some(
                (profile) => normalizeProviderId(profile.provider) === ref.provider,
              ) ||
              Object.values(owner.config.auth?.profiles ?? {}).some(
                (profile) => normalizeProviderId(profile.provider) === ref.provider,
              ) ||
              resolveMergedModelProviderConfig(owner.config, ref.provider));
          if (
            missingRequestedSpawnRow &&
            !hasHostRoute &&
            !buildSuppressedBuiltInModelError({
              provider: ref.provider,
              id: ref.model,
              config: owner.config,
              workspaceDir: owner.workspaceDir,
            }) &&
            resolveProviderRefOwnership({
              provider: ref.provider,
              config: owner.config,
              metadataSnapshot: owner.metadataSnapshot,
            }).status === "unowned"
          ) {
            const owners =
              owner.pluginRegistry?.agentHarnesses.filter(({ harness }) =>
                isNativeModelProviderOwner(harness, ref.provider),
              ) ?? [];
            const harness = owners.length === 1 ? owners[0]?.harness : undefined;
            const declaredOwner =
              owners.length === 0 &&
              owner.metadataSnapshot.plugins.some(
                ({ activation }) =>
                  activation?.agentHarnessesUseProviderId &&
                  activation.onAgentHarnesses?.includes(ref.provider),
              );
            const id = harness?.id ?? (declaredOwner ? ref.provider : undefined);
            const runtime = resolveAgentHarnessPolicy({
              config: owner.config,
              agentId: params.agentId,
              provider: ref.provider,
              modelId: ref.model,
            }).runtime;
            if (id && runtime === "auto") {
              coldRuntime = { id, harness };
            }
          }
          const canRenew = !isolatedCatalog && !(allowColdLookup && coldRuntime);
          if (canRenew && auth.runtimeAuth?.source === "native" && auth.availability !== true) {
            await owner.recheckNativeLogin?.({ force: true });
            owner = materializePreparedModelCatalogOwner(owner);
            ({ decisions, entry, auth } = await decide(owner.modelCatalog));
          }
          if (
            canRenew &&
            auth.availability !== true &&
            auth.runtimeAuth?.source === "native" &&
            owner.loadNativeModelCatalog
          ) {
            const renewed = await owner
              .loadNativeModelCatalog({
                provider: ref.provider,
                modelId: ref.model,
                runtime: auth.runtimeAuth.id,
              })
              .catch((error: unknown) => {
                renewalError = error;
                return undefined;
              });
            if (renewed) {
              if (!renewed.entries.some(matches)) {
                return {
                  kind: "unavailable",
                  error: `The native runtime no longer offers ${key}. Refresh the model catalog and choose again.`,
                };
              }
              ({ decisions, entry, auth } = await decide(renewed));
            }
          }
          if (auth.routeResolution?.kind === "incompatible") {
            return { kind: "unavailable", error: auth.routeResolution.message };
          }
          if (
            (auth.runtimeAuth?.source === "native" && auth.availability !== true) ||
            ((profileId || auth.availabilityAuthoritative) && auth.availability === false)
          ) {
            if (coldRuntime && allowColdLookup) {
              coldCatalogMiss = true;
            }
            return {
              kind: "unavailable",
              error:
                renewalError === undefined
                  ? `The selected account or native runtime is unavailable for ${key}. Restore that account before spawning this model.`
                  : `The native runtime is unavailable for ${key}: native catalog renewal failed: ${formatErrorMessage(renewalError)}`,
            };
          }
          const selectedRuntime = resolveCatalogDecisionRuntime({
            cfg: owner.config,
            agentId: params.agentId,
            entry,
            evaluation: auth,
            pluginRegistry: owner.pluginRegistry,
            resolveOpenAIProviderRoutes: decisions.resolveOpenAIProviderRoutes,
          })?.id;
          const nativeModel = resolveNativeOwnedRuntimeModel({
            catalog: decisions.snapshot,
            provider: ref.provider,
            modelId: ref.model,
            runtimeId: selectedRuntime,
          });
          if (nativeModel) {
            return decisions.isCurrent()
              ? { kind: "resolved", ref, model: nativeModel }
              : {
                  kind: "unavailable",
                  error: "Model configuration changed during selection. Retry the request.",
                };
          }
          const config = auth.selectedRoute
            ? projectProviderModelRouteConfig({
                provider: ref.provider,
                config: owner.config,
                route: auth.selectedRoute,
              })
            : owner.config;
          const resolution = await resolveModelAsync(
            ref.provider,
            ref.model,
            owner.agentDir,
            config,
            {
              agentId: params.agentId,
              workspaceDir: owner.workspaceDir,
              preparedModelRuntime: owner,
              assertCurrent: decisions.assertCurrent,
              modelIdSource: "selected",
              authProfileId: auth.selectedProfileId,
              authProfileMode: resolveProviderModelMaterializationAuthMode(auth.selectedAuthMode),
              ...(selectedRuntime ? { agentRuntimeId: selectedRuntime } : {}),
              allowBundledStaticCatalogFallback: true,
              deferProviderDynamicModelPreparation: params.source === "automatic",
            },
          ).catch((error: unknown) => {
            if (error instanceof PreparedModelRuntimePublicationSupersededError) {
              return undefined;
            }
            throw error;
          });
          if (!resolution || !decisions.isCurrent()) {
            return {
              kind: "unavailable",
              error: "Model configuration changed during selection. Retry the request.",
            };
          }
          if (resolution.model) {
            try {
              const model = validatePreparedRuntimeModel({
                provider: ref.provider,
                modelId: ref.model,
                config,
                workspaceDir: owner.workspaceDir,
                metadataSnapshot: owner.metadataSnapshot,
                route: auth.selectedRoute
                  ? { ...auth.selectedRoute, provider: ref.provider, modelId: ref.model }
                  : undefined,
                model: resolution.model,
              });
              return { kind: "resolved", ref: resolution.logicalRef, model };
            } catch (error) {
              if (error instanceof FailoverError && error.reason === "model_not_found") {
                return { kind: "unavailable", error: error.message };
              }
              throw error;
            }
          }
          if (coldRuntime && allowColdLookup && resolution.failureReason === "unknown-model") {
            coldCatalogMiss = true;
          }
          return resolution.deferred === "provider-dynamic-model"
            ? { kind: "pending", ref }
            : { kind: "unavailable", error: resolution.error };
        };
        const prepare = (
          ref: ChoiceCandidate,
          catalog?: ModelCatalogSnapshot,
          allowColdLookup?: boolean,
        ) =>
          resolveChoice(ref, catalog, allowColdLookup).catch(
            (error: unknown): PreparedModelChoice => {
              if (error instanceof FailoverError && error.code === "model_chat_unsupported") {
                return { kind: "unavailable", error: error.message };
              }
              throw error;
            },
          );
        const choice = await prepare(requested, undefined, true);
        if (choice.kind !== "unavailable") {
          return choice;
        }
        const fallbacks =
          params.source !== "automatic"
            ? []
            : resolveModelCandidateChain({
                cfg: owner.config,
                agentId: params.agentId,
                provider: requested.provider,
                model: requested.model,
                requestedRouteResolution: "resolved",
                allowPluginNormalization: false,
                manifestPlugins: owner.metadataSnapshot.plugins,
                fallbacksOverride: params.fallbacks ?? [],
              }).slice(1);
        const choices = await Promise.all(fallbacks.map((ref) => prepare(ref)));
        if (params.source === "automatic" && !owner.isCurrent()) {
          return {
            kind: "unavailable",
            error: "Model configuration changed during selection. Retry the request.",
          };
        }
        for (const [index, prepared] of choices.entries()) {
          if (prepared.kind === "unavailable") {
            continue;
          }
          const fallback = fallbacks[index];
          if (fallback && isRequestedModel(fallback)) {
            return {
              ...prepared,
              ref: requested,
              fallbackProfileId: fallback.configuredFallbackProfileId,
            };
          }
          return { kind: "automatic", ref: requested };
        }
        if (!params.spawn || !coldRuntime || !coldCatalogMiss) {
          return choice;
        }
        return await lookupColdNativeSpawnModel({
          request: { ...params, spawn: params.spawn },
          owner,
          requested,
          native: coldRuntime,
          allowReplacementRetry,
          parentWaiting,
          prepareListed: (catalog) => prepare(requested, catalog),
        });
      });
    },
  );
}

async function lookupColdNativeSpawnModel({
  request,
  owner,
  requested,
  native,
  allowReplacementRetry,
  parentWaiting,
  prepareListed,
}: {
  request: ModelChoiceRequest & { spawn: NonNullable<ModelChoiceRequest["spawn"]> };
  owner: PreparedModelRuntimeSnapshot;
  requested: ModelRef;
  native: ColdNativeRuntime;
  allowReplacementRetry: boolean;
  parentWaiting?: () => boolean;
  prepareListed: (catalog: ModelCatalogSnapshot) => Promise<PreparedModelChoice>;
}): Promise<PreparedModelChoice> {
  const guard = request.spawn.nativeLookupForbidden;
  const forbidden = typeof guard === "function" ? guard(native.id) : guard;
  if (forbidden) {
    return {
      kind: "unavailable",
      error: forbidden,
      forbidden: true,
    };
  }
  const command = `openclaw models list --agent ${request.agentId} --refresh --provider ${requested.provider}`;
  const unavailable = (error: string): PreparedModelChoice => ({
    kind: "unavailable",
    error,
  });
  const runtimeUnavailable = () =>
    unavailable(
      `Runtime "${native.id}" is disabled or not installed. Check Settings → Models → Installed agents.`,
    );
  const stillLoading = () => unavailable("The native model list is still loading. Retry shortly.");
  const declined = (remedy?: string) =>
    unavailable(
      remedy
        ? `This native model list cannot be checked automatically. ${remedy} Then retry. If your current launch is supported, you can run \`${command}\` instead.`
        : `This native model list cannot be checked automatically. Run \`${command}\`, then retry.`,
    );
  if (!native.harness) {
    return runtimeUnavailable();
  }
  if (!native.harness.isolatedModelCatalogLookup || !owner.loadNativeModelCatalog) {
    return native.harness.isModelCatalogRuntimeAvailable?.() === false
      ? runtimeUnavailable()
      : declined();
  }
  const signal = request.spawn.signal;
  signal?.throwIfAborted();
  if (parentWaiting?.() === false) {
    return stillLoading();
  }
  let waiting = true;
  const isWaiting = () => waiting && !signal?.aborted && parentWaiting?.() !== false;
  const retired = createDeferredCore<undefined>();
  const unwatch = allowReplacementRetry
    ? watchPreparedModelCatalogReplacement(owner, () => retired.resolve(undefined))
    : undefined;
  const load = async (): Promise<PreparedModelChoice> => {
    signal?.throwIfAborted();
    let catalog: ModelCatalogSnapshot | undefined;
    let failure: unknown;
    try {
      const discovery = owner.loadNativeModelCatalog?.({
        provider: requested.provider,
        modelId: requested.model,
        runtime: native.id,
        isolatedLookup: true,
        isIsolatedLookupWaiting: isWaiting,
      });
      catalog = unwatch ? await Promise.race([discovery, retired.promise]) : await discovery;
    } catch (error) {
      failure = error;
    }
    if (!isWaiting()) {
      return stillLoading();
    }
    if (!owner.isCurrent()) {
      const replacement =
        allowReplacementRetry &&
        (await loadPreparedModelCatalog()).getPublishedPreparedModelCatalogOwnerSnapshot({
          config: request.cfg,
          agentId: request.agentId,
          workspaceDir: request.workspaceDir,
        });
      if (replacement && hasCurrentPreparedModelCatalogReplacement(owner, replacement)) {
        signal?.throwIfAborted();
        const { runOutsidePreparedModelRuntimePluginGenerationScope } =
          await import("./prepared-model-runtime-generation-scope.js");
        return await runOutsidePreparedModelRuntimePluginGenerationScope(() =>
          prepareChoice(request, false, isWaiting),
        );
      }
      return unavailable("Model configuration changed during selection. Retry the request.");
    }
    if (failure instanceof IsolatedCatalogLookupUnavailableError) {
      return failure.reason === "declined" ? declined(failure.remedy) : runtimeUnavailable();
    }
    const outcome = catalog?.nativeProviderOutcomes?.[native.id]?.find(
      ({ provider }) => normalizeProviderId(provider) === normalizeProviderId(requested.provider),
    );
    if (outcome?.status === "auth-rejected") {
      return unavailable(
        `Sign-in needed for "${native.id}". Sign in under Settings → Models → Installed agents, then retry.`,
      );
    }
    if (!catalog || (outcome && outcome.status !== "ready")) {
      return unavailable(
        `The native model list for "${native.id}" could not be loaded. Run \`${command}\` to retry the refresh.`,
      );
    }
    const listed = [...catalog.entries, ...catalog.routeVariants].some(
      (row) =>
        row.provider === requested.provider &&
        row.id === requested.model &&
        row.nativeRuntime === native.id,
    );
    if (!listed) {
      return unavailable(
        `Model "${requested.provider}/${requested.model}" is not listed by "${native.id}". Choose a listed model.`,
      );
    }
    return await prepareListed(catalog);
  };
  if (!allowReplacementRetry) {
    return await load();
  }
  try {
    return await raceWithTimeout(load, 5_000, stillLoading, { signal, ref: false });
  } finally {
    waiting = false;
    unwatch?.();
  }
}

export async function preparePublishedModelRuntimeChoice(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  provider: string;
  model: string;
  runtimeId?: string;
  preferredRuntimeId?: string;
  requiredAuthProfileId?: string;
  catalogResources?: AsyncDisposableStack;
  useConfiguredRuntime?: true;
  prepareNativeCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  sessionEntry?: Pick<
    SessionEntry,
    | "authProfileOverride"
    | "authProfileOverrideSource"
    | "authProfileOverrideCompactionCount"
    | "providerOverride"
    | "modelProvider"
  >;
}): Promise<
  | { kind: "unavailable"; message: string; retryable?: true }
  | {
      kind: "ready";
      runtimeId: string;
      harness?: AgentHarnessImplementation;
      validate: () => string | undefined;
    }
> {
  const catalog = await loadPreparedModelCatalog();
  const { getPublishedPreparedModelCatalogOwnerSnapshot, materializePreparedModelCatalogOwner } =
    catalog;
  const { getPreparedModelRuntimeAuthStore } = await loadPreparedRuntimeAuth();
  const { createModelCatalogDecisions, prepareModelCatalogDecisions } =
    await loadModelCatalogDecisions();
  const catalogParams = {
    config: params.cfg,
    agentId: params.agentId,
    workspaceDir: params.workspaceDir,
  };
  const acquireOwner = async (allowReplacementRetry = true) => {
    const published = params.prepareNativeCatalog
      ? await params.prepareNativeCatalog(() =>
          catalog.loadPublishedPreparedModelCatalogOwnerSnapshot(
            catalogParams,
            params.catalogResources,
          ),
        )
      : getPublishedPreparedModelCatalogOwnerSnapshot(catalogParams);
    if (!published) {
      return undefined;
    }
    await published.recheckNativeLogin?.();
    let nativeCatalog: ModelCatalogSnapshot | undefined;
    const nativeOwner = published.pluginRegistry?.agentHarnesses.find(({ harness }) =>
      isNativeModelProviderOwner(harness, params.provider),
    )?.harness;
    let nativeLoadAttempted = false;
    if (params.prepareNativeCatalog) {
      const configuredEntry = findModelInCatalog(
        published.modelCatalog.entries,
        params.provider,
        params.model,
      );
      let selectedRuntimeId =
        params.runtimeId ??
        params.preferredRuntimeId ??
        resolveAgentHarnessPolicy({
          config: published.config,
          agentId: params.agentId,
          provider: params.provider,
          modelId: params.model,
          modelApi: configuredEntry?.api,
          modelBaseUrl: configuredEntry?.baseUrl,
        }).runtime;
      if (params.useConfiguredRuntime && selectedRuntimeId === "auto" && configuredEntry) {
        const { createModelCatalogSnapshotView } = await import("./model-catalog-view.js");
        selectedRuntimeId =
          createModelCatalogSnapshotView(
            published.config,
            published.modelCatalog,
            published.pluginRegistry ?? undefined,
          ).implicitNativeRuntime(configuredEntry) ?? selectedRuntimeId;
      }
      if (selectedRuntimeId === "auto" && !configuredEntry && nativeOwner) {
        selectedRuntimeId = nativeOwner.id;
      }
      const nativeRuntime = published.pluginRegistry?.agentHarnesses.some(
        (registration) =>
          registration.harness.id === selectedRuntimeId &&
          typeof registration.harness.loadModelCatalog === "function",
      );
      if (nativeRuntime) {
        nativeLoadAttempted = true;
        nativeCatalog = await params.prepareNativeCatalog(async () =>
          published
            .loadNativeModelCatalog?.({
              provider: params.provider,
              modelId: params.model,
              runtime: selectedRuntimeId,
            })
            .catch((error: unknown) => {
              if (error instanceof PreparedModelRuntimePublicationSupersededError) {
                const replacement = allowReplacementRetry
                  ? getPublishedPreparedModelCatalogOwnerSnapshot(catalogParams)
                  : undefined;
                if (
                  !replacement ||
                  !hasCurrentPreparedModelCatalogReplacement(published, replacement)
                ) {
                  throw error;
                }
              }
              if (isAbortError(error) && !isTimeoutError(error)) {
                throw error;
              }
              return undefined;
            }),
        );
      }
    }
    return { published, nativeCatalog, nativeOwner, nativeLoadAttempted };
  };
  const unavailableSubject = `${params.runtimeId ? `Runtime "${params.runtimeId}"` : "A runtime"} is not available for ${params.provider}/${params.model}`;
  const unavailable = `${unavailableSubject}. Refresh the model catalog and choose again.`;
  const incompatibleAccount = `The selected account cannot use ${params.provider}/${params.model}. Choose another account or model.`;
  let acquired = await acquireOwner();
  if (acquired?.nativeLoadAttempted && !acquired.published.isCurrent()) {
    acquired = await acquireOwner(false);
  }
  if (!acquired) {
    return { kind: "unavailable", message: unavailable };
  }
  const { published, nativeCatalog, nativeOwner } = acquired;
  const owner = materializePreparedModelCatalogOwner(published, nativeCatalog);
  const authStore = getPreparedModelRuntimeAuthStore(owner);
  if (!authStore) {
    return { kind: "unavailable", message: unavailable };
  }
  const decisionParams = (candidate: typeof owner, store: AuthProfileStore) => ({
    cfg: candidate.config,
    agentId: candidate.agentId ?? params.agentId,
    agentDir: candidate.agentDir,
    workspaceDir: candidate.workspaceDir,
    snapshot: candidate.modelCatalog,
    metadataSnapshot: candidate.metadataSnapshot,
    preparedAuthStore: store,
    preparedRuntimeAuthModes: candidate.authModes,
    pluginRegistry: candidate.pluginRegistry,
    observationConfig: candidate.observationConfig,
    isCurrent: candidate.isCurrent,
    preferredProfileId: params.sessionEntry?.authProfileOverride,
    pinnedProfileId:
      resolveCollapsedSessionAuthPinSource(params.sessionEntry) === "user"
        ? params.sessionEntry?.authProfileOverride
        : undefined,
    profileProvider: params.sessionEntry?.providerOverride ?? params.sessionEntry?.modelProvider,
  });
  const decisions = await prepareModelCatalogDecisions(decisionParams(owner, authStore));
  const { resolveCatalogDecisionRuntime } = await loadCatalogDecisionRuntime();
  const configuredRuntime = (entry: ModelCatalogEntry, variants?: readonly ModelCatalogEntry[]) =>
    resolveCatalogDecisionRuntime({
      cfg: owner.config,
      agentId: owner.agentId ?? params.agentId,
      entry,
      evaluation: decisions.evaluateNative(entry, decisions.evaluateEntry(entry, variants)),
      pluginRegistry: owner.pluginRegistry,
      resolveOpenAIProviderRoutes: decisions.resolveOpenAIProviderRoutes,
    })?.id ?? "openclaw";
  const describeUnavailable = async (
    row: ModelCatalogEntry,
    evaluation: ModelAuthAvailabilityEvaluation,
    runtimeId: string | undefined,
  ): Promise<string> => {
    const reason = evaluation.availability === true ? undefined : evaluation.unavailableReason;
    if (!reason) {
      return unavailable;
    }
    if (
      (reason === "missing-auth" || reason === "auth-failed") &&
      evaluation.selectedProfileId &&
      !evaluation.runtimeAuth
    ) {
      const account = isUserModelAuthProfileId(evaluation.selectedProfileId)
        ? "personal account"
        : `account "${evaluation.selectedProfileId}"`;
      return `${unavailableSubject}: selected ${account} is unavailable. Restore that account, or change the explicit or default account selection.`;
    }
    const routeRuntimeId =
      runtimeId ??
      resolveCatalogDecisionRuntime({
        cfg: owner.config,
        agentId: owner.agentId ?? params.agentId,
        entry: row,
        evaluation,
        pluginRegistry: owner.pluginRegistry,
        resolveOpenAIProviderRoutes: decisions.resolveOpenAIProviderRoutes,
      })?.id;
    const claudeCli = resolveModelRuntimeRoute(params.provider, routeRuntimeId) === "claudeCli";
    switch (reason) {
      case "missing-auth":
        return `${unavailableSubject}: sign-in needed. ${claudeCli ? CLAUDE_CLI_SETUP_GUIDANCE : "Connect its provider account, or choose another model."}`;
      case "auth-failed":
        return `${unavailableSubject}: sign-in failed. ${claudeCli ? CLAUDE_CLI_SETUP_GUIDANCE : "Sign in to its provider again, or choose another model."}`;
      case "cooldown":
        return `${unavailableSubject}: temporarily unavailable. Try again later or choose another model.`;
      default:
        return unavailable;
    }
  };
  const selectedEntry = (snapshot: ModelCatalogSnapshot) =>
    findModelInCatalog(snapshot.entries, params.provider, params.model) ??
    snapshot.entries.find(
      (row) => modelKey(row.provider, row.id) === modelKey(params.provider, params.model),
    );
  let entry = selectedEntry(decisions.snapshot);
  if (!entry) {
    const { resolveModelAsync } = await loadModelResolver();
    const { modelCatalogRowToEntry } = await loadModelCatalogEntry();
    const requestedEntry = { provider: params.provider, id: params.model, name: params.model };
    const materializationRuntime =
      params.runtimeId ??
      (params.useConfiguredRuntime ? configuredRuntime(requestedEntry) : undefined) ??
      (params.preferredRuntimeId &&
      decisions
        .runtimeChoices(requestedEntry, [requestedEntry])
        ?.includes(params.preferredRuntimeId)
        ? params.preferredRuntimeId
        : undefined);
    const selectedAuth = decisions.evaluateEntry(requestedEntry, undefined, materializationRuntime);
    if (
      params.requiredAuthProfileId &&
      selectedAuth.selectedProfileId !== params.requiredAuthProfileId
    ) {
      return { kind: "unavailable", message: incompatibleAccount };
    }
    const authProfileMode = resolveProviderModelMaterializationAuthMode(
      selectedAuth.selectedAuthMode,
    );
    if (selectedAuth.availability !== true || !authProfileMode) {
      if (
        nativeOwner &&
        (params.runtimeId ?? nativeOwner.id) === nativeOwner.id &&
        !owner.modelCatalog.nativeProviderOutcomes?.[nativeOwner.id]?.some(
          ({ provider, status }) =>
            status === "auth-rejected" &&
            normalizeProviderId(provider) === normalizeProviderId(params.provider),
        )
      ) {
        return { kind: "unavailable", message: unavailable };
      }
      return {
        kind: "unavailable",
        message: await describeUnavailable(requestedEntry, selectedAuth, materializationRuntime),
      };
    }
    const resolved = await resolveModelAsync(
      params.provider,
      params.model,
      owner.agentDir,
      owner.config,
      {
        agentId: owner.agentId ?? params.agentId,
        workspaceDir: owner.workspaceDir,
        preparedModelRuntime: owner,
        agentRuntimeId: materializationRuntime,
        allowBundledStaticCatalogFallback: true,
        assertCurrent: decisions.assertCurrent,
        authProfileMode,
        ...(selectedAuth.selectedProfileId
          ? { authProfileId: selectedAuth.selectedProfileId }
          : {}),
      },
    ).catch(async (error: unknown) => {
      const code = extractErrorCode(error);
      if (!code || (isAbortError(error) && !isTimeoutError(error))) {
        throw error;
      }
      const { readDynamicModelRefusalOwner } = await loadProviderRuntime();
      decisions.assertCurrent();
      const provider = readDynamicModelRefusalOwner(error);
      const classification = normalizeProviderFailoverReason(
        provider?.classifyFailoverReason?.({
          provider: provider.id,
          modelId: params.model,
          code,
          errorMessage: "",
        }),
      );
      const reason = typeof classification === "string" ? classification : classification?.reason;
      if (reason === "route_unavailable") {
        return {
          kind: "unavailable",
          retryable: true,
          message:
            "The provider cannot serve this model right now. Try again later or choose another model.",
        } as const;
      }
      if (reason === "model_not_found") {
        return {
          kind: "unavailable",
          message: "The provider does not offer this model. Choose another model.",
        } as const;
      }
      throw error;
    });
    if ("kind" in resolved) {
      return resolved;
    }
    if (!resolved.model) {
      return { kind: "unavailable", message: unavailable };
    }
    entry = modelCatalogRowToEntry(resolved.model);
  }
  const identityKey = createModelCatalogIdentityKeyResolver();
  const variantsOf = (snapshot: ModelCatalogSnapshot, row: ModelCatalogEntry) => {
    const identity = identityKey(row);
    const variants = snapshot.routeVariants.filter((variant) => identityKey(variant) === identity);
    return variants.length ? variants : [row];
  };
  const entryVariants = variantsOf(decisions.snapshot, entry);
  const choices = decisions.runtimeChoices(entry, entryVariants);
  const runtimeId =
    params.runtimeId ??
    (params.useConfiguredRuntime ? configuredRuntime(entry, entryVariants) : undefined) ??
    (params.preferredRuntimeId && choices?.includes(params.preferredRuntimeId)
      ? params.preferredRuntimeId
      : choices?.find((candidate) => {
          if (candidate === configuredRuntime(entry, entryVariants)) {
            return true;
          }
          const harness = decisions.pluginRegistry?.agentHarnesses.find(
            (registration) => registration.harness.id === candidate,
          )?.harness;
          return (
            !harness ||
            resolveAgentHarnessAutoSelectionHint({ harness, provider: entry.provider }) ===
              undefined
          );
        }));
  // The logical row may belong to a different runtime. Select the
  // capability donor on both the original and replacement catalogs.
  const { selectModelCatalogRuntimeEntry } = await import("./model-catalog-view.js");
  const supportsChat = (snapshot: ModelCatalogSnapshot, row: ModelCatalogEntry) => {
    const selected = runtimeId
      ? selectModelCatalogRuntimeEntry({
          entry: row,
          routeVariants: snapshot.routeVariants,
          runtimeId,
        }).entry
      : row;
    return selected.inference?.chat !== false;
  };
  if (!supportsChat(decisions.snapshot, entry)) {
    return { kind: "unavailable", message: MODEL_CHAT_UNSUPPORTED_TEXT };
  }
  if (!runtimeId || !choices?.includes(runtimeId)) {
    const requestedRuntimeId = params.runtimeId ?? params.preferredRuntimeId;
    const evaluation = decisions.evaluateNative(
      entry,
      decisions.evaluateEntry(entry, entryVariants, requestedRuntimeId),
      requestedRuntimeId,
    );
    return {
      kind: "unavailable",
      message: await describeUnavailable(entry, evaluation, requestedRuntimeId),
    };
  }
  const host = decisions.evaluateEntry(entry, entryVariants, runtimeId);
  const validate = () => {
    if (decisions.isCurrent()) {
      const evaluation = decisions.evaluateNative(entry, host, runtimeId);
      if (
        params.requiredAuthProfileId &&
        evaluation.selectedProfileId !== params.requiredAuthProfileId
      ) {
        return incompatibleAccount;
      }
      return evaluation.availability === true ? undefined : unavailable;
    }
    if (params.requiredAuthProfileId || !params.runtimeId || !decisions.isAuthCurrent()) {
      return unavailable;
    }
    const successor = getPublishedPreparedModelCatalogOwnerSnapshot(catalogParams);
    if (!successor || !hasCurrentPreparedModelCatalogReplacement(owner, successor)) {
      return unavailable;
    }
    const replacement = materializePreparedModelCatalogOwner(successor);
    const replacementAuth = getPreparedModelRuntimeAuthStore(replacement);
    if (!replacementAuth) {
      return unavailable;
    }
    const current = createModelCatalogDecisions({
      ...decisionParams(replacement, replacementAuth),
      preparedPersonalCatalog: decisions.preparedPersonalCatalog,
    });
    const row = selectedEntry(current.snapshot);
    return row &&
      supportsChat(current.snapshot, row) &&
      current.runtimeChoices(row, variantsOf(current.snapshot, row))?.includes(runtimeId) &&
      current.isCurrent()
      ? undefined
      : unavailable;
  };

  const harness = owner.pluginRegistry?.agentHarnesses.find(
    (registration) => registration.harness.id === runtimeId,
  )?.harness;
  return {
    kind: "ready",
    runtimeId,
    validate,
    harness,
  };
}

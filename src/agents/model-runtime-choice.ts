import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { findProviderRuntimeRegistrationInRegistry } from "../plugins/provider-registry-selection.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { createLazyPromise } from "../shared/lazy-promise.js";
import {
  CLAUDE_CLI_SETUP_GUIDANCE,
  resolveModelRuntimeRoute,
} from "../shared/model-runtime-route.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveNativeOwnedRuntimeModel, DEFAULT_PROVIDER } from "./defaults.js";
import { FailoverError } from "./failover/error.js";
import { normalizeProviderFailoverReason } from "./failover/signal.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import type { AgentHarnessImplementation } from "./harness/types.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { modelKey, type ModelRef } from "./model-ref-shared.js";
import { resolveConfiguredModelPolicyAllow } from "./model-selection-shared.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { hasCurrentPreparedModelCatalogReplacement } from "./prepared-model-runtime.lifecycle.js";
import { resolveProviderModelMaterializationAuthMode } from "./provider-model-route-auth.js";

// Cache process-stable modules, not the catalog/auth facts read from each request's owner.
const loadPreparedModelCatalog = createLazyPromise(() => import("./prepared-model-catalog.js"));
const loadModelResolver = createLazyPromise(() => import("./embedded-agent-runner/model.js"));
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

type PreparedModelChoice =
  | { kind: "resolved"; ref: ModelRef; model: ProviderRuntimeModel }
  | { kind: "pending"; ref: ModelRef }
  | { kind: "automatic"; ref: ModelRef }
  | { kind: "unavailable"; error: string };

/** Resolve support independently of whether this request needs manual-override permission. */
export async function prepareModelChoice(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  raw: string;
  source: "override" | "automatic";
  resolvedRef?: ModelRef;
  fallbacks?: string[];
}): Promise<PreparedModelChoice> {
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
        const authOwner = (provider: string) =>
          resolveProviderIdForAuth(provider, {
            config: owner.config,
            workspaceDir: owner.workspaceDir,
            metadataSnapshot: owner.metadataSnapshot,
          });
        const requestedAuthOwner = authOwner(requested.provider);
        const prepare = async (ref: ModelRef): Promise<PreparedModelChoice> => {
          const authStore = getPreparedModelRuntimeAuthStore(owner);
          if (!authStore) {
            return {
              kind: "unavailable",
              error:
                "Model account facts are not prepared. Retry after configuration finishes loading.",
            };
          }
          const profileId =
            authOwner(ref.provider) === requestedAuthOwner
              ? splitTrailingAuthProfile(params.raw).profile
              : undefined;
          const key = modelKey(ref.provider, ref.model);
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
            const entry = decisions.snapshot.entries.find(
              (row) => modelKey(row.provider, row.id) === key,
            ) ?? {
              provider: ref.provider,
              id: ref.model,
              name: ref.model,
            };
            const variants = decisions.snapshot.routeVariants.filter(
              (row) => modelKey(row.provider, row.id) === key,
            );
            const host = decisions.evaluateEntry(entry, variants);
            return { decisions, entry, auth: decisions.evaluateNative(entry, host) };
          };
          let { decisions, entry, auth } = await decide(owner.modelCatalog);
          let renewalError: unknown;
          if (auth.runtimeAuth?.source === "native" && auth.availability !== true) {
            await owner.recheckNativeLogin?.({ force: true });
            owner = materializePreparedModelCatalogOwner(owner);
            ({ decisions, entry, auth } = await decide(owner.modelCatalog));
          }
          // Native readiness can be unknown before discovery or after its client retires.
          // Acquire it once through the owner's native load before admitting the choice.
          if (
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
              if (!renewed.entries.some((row) => modelKey(row.provider, row.id) === key)) {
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
            // A failed renewal left the old observation in place; it says nothing about the account.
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
          // Same ownership rule as the turn path: a harness-listed model has no host transport.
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
              // A retired final route rejects this candidate, not its remaining fallbacks.
              if (error instanceof FailoverError && error.reason === "model_not_found") {
                return { kind: "unavailable", error: error.message };
              }
              throw error;
            }
          }
          // Automatic choices defer unobserved dynamic model preparation instead of probing here.
          // A native rejection above still renews once through loadNativeModelCatalog for every
          // source, including each automatic fallback, like the turn path does.
          return resolution.deferred === "provider-dynamic-model"
            ? { kind: "pending", ref }
            : { kind: "unavailable", error: resolution.error };
        };
        const choice = await prepare(requested);
        if (params.source !== "automatic" || choice.kind !== "unavailable") {
          return choice;
        }
        const fallbacks = resolveModelCandidateChain({
          cfg: owner.config,
          agentId: params.agentId,
          provider: requested.provider,
          model: requested.model,
          requestedRouteResolution: "resolved",
          allowPluginNormalization: false,
          manifestPlugins: owner.metadataSnapshot.plugins,
          fallbacksOverride: params.fallbacks ?? [],
        }).slice(1);
        const choices = await Promise.all(fallbacks.map(prepare));
        if (!owner.isCurrent()) {
          return {
            kind: "unavailable",
            error: "Model configuration changed during selection. Retry the request.",
          };
        }
        return choices.some((fallback) => fallback.kind !== "unavailable")
          ? { kind: "automatic", ref: requested }
          : choice;
      });
    },
  );
}

/** Bind runtime selection and its commit check to the current published model owner. */
export async function preparePublishedModelRuntimeChoice(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  provider: string;
  model: string;
  runtimeId?: string;
  preferredRuntimeId?: string;
  /** Preflight the turn's own runtime, not an available alternative offered by the picker. */
  useConfiguredRuntime?: true;
  /** Session creation supplies its bounded wait; config mutations remain passive. */
  prepareNativeCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  sessionEntry?: Pick<
    SessionEntry,
    "authProfileOverride" | "authProfileOverrideSource" | "providerOverride" | "modelProvider"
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
  const published = params.prepareNativeCatalog
    ? await params.prepareNativeCatalog(() =>
        catalog.loadPublishedPreparedModelCatalogOwnerSnapshot(catalogParams),
      )
    : getPublishedPreparedModelCatalogOwnerSnapshot(catalogParams);
  const unavailableSubject = `${params.runtimeId ? `Runtime "${params.runtimeId}"` : "A runtime"} is not available for ${params.provider}/${params.model}`;
  const unavailable = `${unavailableSubject}. Refresh the model catalog and choose again.`;
  if (!published) {
    return { kind: "unavailable", message: unavailable };
  }
  // A sign-in after Gateway start must reach selection without a model-list read first.
  await published.recheckNativeLogin?.();
  let nativeCatalog: ModelCatalogSnapshot | undefined;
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
        ).implicitNativeRuntime(configuredEntry) ?? selectedRuntimeId;
    }
    const nativeRuntime = published.pluginRegistry?.agentHarnesses.some(
      (registration) =>
        registration.harness.id === selectedRuntimeId &&
        typeof registration.harness.loadModelCatalog === "function",
    );
    // The native owner caches current observations and reacquires retired ones.
    // Creation cannot depend on a prior model-picker request to populate its catalog.
    if (nativeRuntime) {
      nativeCatalog = await params.prepareNativeCatalog(async () =>
        published.loadNativeModelCatalog?.({
          provider: params.provider,
          modelId: params.model,
          runtime: selectedRuntimeId,
        }),
      );
    }
  }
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
      params.sessionEntry?.authProfileOverrideSource === "user"
        ? params.sessionEntry.authProfileOverride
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
  // Recovery belongs to the failed account, which may differ from the runtime's native login.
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
      // Shared replies must not expose the owner/account locator of a personal credential.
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
    // Explicit selections may be outside finite browse inventory. The normal
    // resolver still owns the requested model's provider and physical route.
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
    const authProfileMode = resolveProviderModelMaterializationAuthMode(
      selectedAuth.selectedAuthMode,
    );
    if (selectedAuth.availability !== true || !authProfileMode) {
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
        // Discovery must retain the prepared account instead of rereading live auth stores.
        authProfileMode,
        ...(selectedAuth.selectedProfileId
          ? { authProfileId: selectedAuth.selectedProfileId }
          : {}),
      },
    ).catch((error: unknown) => {
      const code = extractErrorCode(error);
      if (!code || !owner.pluginRegistry) {
        throw error;
      }
      decisions.assertCurrent();
      const registration = findProviderRuntimeRegistrationInRegistry({
        registry: owner.pluginRegistry,
        provider: params.provider,
        ownerRefs: [],
      });
      const classification = normalizeProviderFailoverReason(
        registration?.provider.classifyFailoverReason?.({
          provider: params.provider,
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
      : choices?.[0]);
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
      return decisions.evaluateNative(entry, host, runtimeId).availability === true
        ? undefined
        : unavailable;
    }
    if (!params.runtimeId || !decisions.isAuthCurrent()) {
      return unavailable;
    }
    const successor = getPublishedPreparedModelCatalogOwnerSnapshot(catalogParams);
    if (!successor || !hasCurrentPreparedModelCatalogReplacement(owner, successor)) {
      return unavailable;
    }
    // Hosted publication can retire the owner without changing the admitted selection.
    // Use only committed rows and paired auth; never run discovery from a commit callback.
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

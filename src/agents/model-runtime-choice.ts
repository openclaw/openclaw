import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { createLazyPromise } from "../shared/lazy-promise.js";
import {
  CLAUDE_CLI_SETUP_GUIDANCE,
  resolveModelRuntimeRoute,
} from "../shared/model-runtime-route.js";
import { resolveSkillRuntimeConfig } from "../skills/loading/runtime-config.js";
import { resolveSkillKey } from "../skills/skill-key.js";
import type { SkillSnapshot } from "../skills/types.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { CLAUDE_CLI_PROFILE_ID } from "./auth-profiles/profile-ids.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveBundledCliBackendForNativeProfile } from "./cli-runner/cli-backend-auth-policy.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { FailoverError, isTimeoutFailover, MODEL_CHAT_UNSUPPORTED_TEXT } from "./failover/error.js";
import { normalizeProviderFailoverReason } from "./failover/signal.js";
import {
  isNativeModelProviderOwner,
  resolveAgentHarnessAutoSelectionHint,
} from "./harness/auto-selection.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import type { AgentHarnessImplementation } from "./harness/types.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { ModelFallbackCandidate } from "./model-fallback.types.js";
import { modelKey, type ModelRef } from "./model-ref-shared.js";
import { resolveConfiguredModelPolicyAllow } from "./model-selection-shared.js";
import { resolveNativeOwnedRuntimeModel } from "./native-owned-model.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { hasCurrentPreparedModelCatalogReplacement } from "./prepared-model-runtime.lifecycle.js";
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
  | { kind: "unavailable"; error: string };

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
        const isRequestedModel = (ref: ModelRef) =>
          ref.provider === requested.provider && ref.model === requested.model;
        const authOwner = (provider: string) =>
          resolveProviderIdForAuth(provider, {
            config: owner.config,
            workspaceDir: owner.workspaceDir,
            metadataSnapshot: owner.metadataSnapshot,
          });
        const requestedAuthOwner = authOwner(requested.provider);
        const resolveChoice = async (ref: ChoiceCandidate): Promise<PreparedModelChoice> => {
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
            return { decisions, entry, auth: decisions.evaluateNative(entry, host) };
          };
          let { decisions, entry, auth } = await decide(owner.modelCatalog);
          let renewalError: unknown;
          if (auth.runtimeAuth?.source === "native" && auth.availability !== true) {
            await owner.recheckNativeLogin?.({ force: true });
            owner = materializePreparedModelCatalogOwner(owner);
            ({ decisions, entry, auth } = await decide(owner.modelCatalog));
          }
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
          return resolution.deferred === "provider-dynamic-model"
            ? { kind: "pending", ref }
            : { kind: "unavailable", error: resolution.error };
        };
        const prepare = (ref: ChoiceCandidate) =>
          resolveChoice(ref).catch((error: unknown): PreparedModelChoice => {
            if (error instanceof FailoverError && error.code === "model_chat_unsupported") {
              return { kind: "unavailable", error: error.message };
            }
            throw error;
          });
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
        return choice;
      });
    },
  );
}

async function skillMayChangeClaudeLogin(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  sessionEntry?: Pick<
    SessionEntry,
    "skillsSnapshot" | "skillLibrarySelections" | "worktree" | "spawnedCwd" | "projectId"
  >;
}) {
  const unset = new Set(
    ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"].filter(
      (key) => resolveEnvironmentValue(process.env, key) === undefined,
    ),
  );
  if (unset.size === 0) {
    return false;
  }
  const changesHome = (raw?: string) => {
    const key = raw?.trim() ?? "";
    return unset.has(process.platform === "win32" ? key.toUpperCase() : key);
  };
  const keyedSkills = new Set<string>();
  for (const [key, skill] of Object.entries(
    resolveSkillRuntimeConfig(params.cfg)?.skills?.entries ?? {},
  )) {
    if (skill.enabled === false) {
      continue;
    }
    if (Object.entries(skill.env ?? {}).some(([name, value]) => value && changesHome(name))) {
      return true;
    }
    if (skill.apiKey) {
      keyedSkills.add(key);
    }
  }
  if (!keyedSkills.size) {
    return false;
  }
  const snapshot: SkillSnapshot | undefined = params.sessionEntry?.skillsSnapshot;
  if (
    snapshot?.skills.some(
      (skill) => keyedSkills.has(skill.skillKey ?? skill.name) && changesHome(skill.primaryEnv),
    )
  ) {
    return true;
  }
  try {
    const { prepareWorkspaceSkillEntries } =
      await import("../skills/loading/workspace-skill-loader.js");
    const { resolveSessionSkillExecutionWorkspace } =
      await import("../skills/loading/workspace-skill-roots.js");
    const { resolveAgentWorkspaceDir } = await import("./agent-scope-config.js");
    const { entries } = await prepareWorkspaceSkillEntries(
      params.workspaceDir ?? resolveAgentWorkspaceDir(params.cfg, params.agentId),
      {
        config: params.cfg,
        agentId: params.agentId,
        watch: false,
        librarySelections:
          params.sessionEntry?.skillLibrarySelections ?? snapshot?.librarySelections,
        ...resolveSessionSkillExecutionWorkspace(
          params.sessionEntry,
          snapshot?.skillRoots?.executionWorkspaceDir,
        ),
      },
    );
    return entries.some(
      (entry) => keyedSkills.has(resolveSkillKey(entry)) && changesHome(entry.metadata?.primaryEnv),
    );
  } catch {
    return true;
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
    | "skillsSnapshot"
    | "skillLibrarySelections"
    | "worktree"
    | "spawnedCwd"
    | "projectId"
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
  const required = params.requiredAuthProfileId;
  const native = required && resolveBundledCliBackendForNativeProfile(required);
  const requestedNative =
    native && (!params.runtimeId || params.runtimeId === native) ? native : undefined;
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
    const recheck = requestedNative
      ? await published.recheckNativeLogin?.({ reason: "account-switch" })
      : await published.recheckNativeLogin?.();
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
              if (isAbortError(error) && !isTimeoutFailover(error)) {
                throw error;
              }
              return undefined;
            }),
        );
      }
    }
    return { published, nativeCatalog, nativeOwner, nativeLoadAttempted, recheck };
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
  const nativeProfileRefusal = async (runtimeId?: string) => {
    if (required === CLAUDE_CLI_PROFILE_ID && runtimeId !== native) {
      return {
        kind: "unavailable",
        message: `Profile "${required}" is retired for API keys. Save the key under a different profile ID or choose the claude-cli runtime for native sign-in.`,
      } as const;
    }
    if (!native || runtimeId !== native) {
      return undefined;
    }
    if (required === CLAUDE_CLI_PROFILE_ID && (await skillMayChangeClaudeLogin(params))) {
      return {
        kind: "unavailable",
        message:
          "A skill may change the Claude CLI sign-in. Choose another account or ask the Gateway operator to align Claude's credential directories.",
      } as const;
    }
    const mode = owner.authModes?.[native];
    if (
      acquired.recheck !== false &&
      typeof mode === "object" &&
      mode?.source === "native" &&
      mode.loginConfirmed === true
    ) {
      return undefined;
    }
    return {
      kind: "unavailable",
      message: `Could not confirm the ${native} sign-in. Sign in on the Gateway host and retry, or choose another account.`,
    } as const;
  };
  const matchesRequiredAccount = (
    evaluation: ModelAuthAvailabilityEvaluation,
    runtimeId?: string,
  ) => {
    if (!native || runtimeId !== native) {
      return !required || evaluation.selectedProfileId === required;
    }
    return (
      (evaluation.selectedProfileId === undefined || evaluation.selectedProfileId === required) &&
      evaluation.runtimeAuth?.id === native &&
      evaluation.availability === true
    );
  };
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
      (requestedNative
        ? (params.preferredRuntimeId ?? configuredRuntime(requestedEntry))
        : undefined) ??
      (params.useConfiguredRuntime ? configuredRuntime(requestedEntry) : undefined) ??
      (params.preferredRuntimeId &&
      decisions
        .runtimeChoices(requestedEntry, [requestedEntry], requestedNative)
        ?.includes(params.preferredRuntimeId)
        ? params.preferredRuntimeId
        : undefined);
    const refusal = await nativeProfileRefusal(materializationRuntime);
    if (refusal) {
      return refusal;
    }
    const selectedAuth = decisions.evaluateEntry(requestedEntry, undefined, materializationRuntime);
    if (!matchesRequiredAccount(selectedAuth, materializationRuntime)) {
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
      if (!code || (isAbortError(error) && !isTimeoutFailover(error))) {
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
  const choices = decisions.runtimeChoices(entry, entryVariants, requestedNative);
  const runtimeId =
    params.runtimeId ??
    (requestedNative
      ? (params.preferredRuntimeId ?? configuredRuntime(entry, entryVariants))
      : undefined) ??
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
  const refusal = await nativeProfileRefusal(runtimeId);
  if (refusal) {
    return refusal;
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
      if (!matchesRequiredAccount(evaluation, runtimeId)) {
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

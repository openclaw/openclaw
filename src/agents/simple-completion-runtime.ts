import { prepareModelForSimpleCompletion } from "@openclaw/ai/transports";
import { requiredWorkerHelperError } from "../config/required-worker-profile.js";
import { formatErrorMessage } from "../infra/errors.js";
import { bindModelCompletionOwner, bindModelLlmRuntime } from "../llm/model-runtime-binding.js";
import type { Model } from "../llm/types.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import {
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import { resolveProviderAuthScope } from "../plugins/provider-auth-scope.js";
import {
  attachModelProviderRuntimePluginHandle,
  resolveProviderRuntimePluginHandle,
} from "../plugins/provider-hook-runtime.js";
import { prepareProviderRuntimeAuth } from "../plugins/provider-runtime.runtime.js";
import {
  runOutsidePluginRuntimeGenerationScope,
  withPluginRuntimeGenerationScope,
} from "../plugins/runtime/generation-scope.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { createDeferredCore } from "../shared/deferred.js";
import { captureAgentDatabaseAdmission } from "../state/agent-database-admission.js";
import { resolveAgentDir, resolveAgentWorkspaceDir, resolveDefaultAgentId } from "./agent-scope.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { reconcileAuthProfileQuotaBlocks } from "./auth-profiles/usage.js";
import {
  fingerprintAuthProfileCredential,
  fingerprintResolvedProviderAuth,
} from "./execution-auth-binding.js";
import { createAgentRuntimeMetadataPluginIdScope } from "./harness/runtime-plugin-load-plan.js";
import { resolveProviderModelAuthPolicy } from "./model-auth-policy.js";
import { resolveSelectedModelCredential } from "./model-auth-selected-credential.js";
import {
  applyAuthHeaderOverride,
  applyLocalNoAuthHeaderOverride,
  formatMissingAuthError,
  getApiKeyForModelCore,
  type ResolvedProviderAuth,
} from "./model-auth.js";
import { applyAccountModelServiceTiers } from "./model-catalog-service-tiers.js";
import { resolveModelRouteIntent } from "./model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "./model-selection.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "./prepared-model-runtime-generation-scope.js";
import {
  acquireAgentRunPreparedModelRuntime,
  type PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.js";
import { resolveProviderModelAuthRoutes } from "./provider-model-route-fence.js";
import { applyPreparedRuntimeAuthToModel } from "./provider-request-config.js";
import { protectPreparedProviderRuntimeAuth } from "./provider-runtime-auth-protection.js";
import { materializePreparedRuntimeModel } from "./runtime-plan/materialize-model.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";
import {
  resolvePreparedRuntimeAuthAttempts,
  resolvePreparedRuntimeModelAuth,
} from "./runtime-plan/resolve-auth.js";
import type { AgentRuntimeAuthPlan } from "./runtime-plan/types.js";
import { getModelRegistryRuntime } from "./sessions/model-registry-runtime.js";
import {
  resolveModelForSelectedCredential,
  resolveSimpleCompletionAuthStore,
} from "./simple-completion-credential-model.js";
import type { SimpleCompletionAuthProfiles } from "./simple-completion-profile-failover.js";
import {
  createPreparedSimpleCompletionResolverContext,
  type PreparedSimpleCompletionResolverContext,
} from "./simple-completion-scope.js";
import { resolveSimpleCompletionSelectionRequest } from "./simple-completion-selection.js";
import type {
  AgentSimpleCompletionSelection,
  PrepareModelWithCredentialsParams,
  PreparedSimpleCompletionModel,
  PreparedSimpleCompletionModelForAgent,
  PrepareSimpleCompletionModelParams,
  PrepareSimpleCompletionModelForAgentParams,
} from "./simple-completion.types.js";
export { resolveSimpleCompletionSelectionForAgent } from "./simple-completion-selection.js";
export type { PrepareSimpleCompletionModelParams } from "./simple-completion.types.js";

type PreparedStreamCompletionModel =
  | (Extract<PreparedSimpleCompletionModel, { model: Model }> & {
      recordServiceTierObservation?: ReturnType<
        NonNullable<PreparedModelRuntimeSnapshot["accountCatalog"]>["prepareServiceTierObserver"]
      >;
    })
  | Extract<PreparedSimpleCompletionModel, { error: string }>;

function resolveSimpleCompletionWorkerBlock(
  params: PrepareSimpleCompletionModelParams,
  runtime: PreparedModelRuntimeSnapshot,
) {
  return (
    requiredWorkerHelperError(runtime.config, Boolean(params.workerInferenceAuthority)) ??
    requiredWorkerHelperError(params.cfg ?? {}, Boolean(params.workerInferenceAuthority))
  );
}

/** Prepares a model within the exact generation already held by its caller. */
export async function prepareSimpleCompletionModel(
  params: PrepareSimpleCompletionModelParams & {
    preparedModelRuntime: PreparedModelRuntimeSnapshot;
  },
  assertCurrent?: () => void,
): Promise<PreparedStreamCompletionModel> {
  params.signal?.throwIfAborted();
  const blocked = resolveSimpleCompletionWorkerBlock(params, params.preparedModelRuntime);
  if (blocked) {
    return blocked;
  }
  params.workerInferenceAuthority?.assertCurrent();
  const prepared = await prepareModelWithCredentials(params, () => {
    assertCurrent?.();
    params.workerInferenceAuthority?.assertCurrent();
  });
  params.workerInferenceAuthority?.assertCurrent();
  params.signal?.throwIfAborted();
  return prepared;
}

/**
 * Shares credential routing and materialization, not sessionless-helper admission. Image
 * operations retain their existing entry-point policy; completion helpers use the gate above.
 */
export async function prepareModelWithCredentials(
  params: PrepareModelWithCredentialsParams & {
    preparedModelRuntime: PreparedModelRuntimeSnapshot;
  },
  assertCurrent?: () => void,
): Promise<PreparedStreamCompletionModel> {
  params.signal?.throwIfAborted();
  const config = params.cfg ?? {};
  const preparedModelRuntime = params.preparedModelRuntime;
  const context = createPreparedSimpleCompletionResolverContext({
    preparedModelRuntime,
    workspaceDir:
      params.workspaceDir ??
      preparedModelRuntime.workspaceDir ??
      resolveAgentWorkspaceDir(config, params.agentId ?? resolveDefaultAgentId(config)),
    modelResolver: params.modelResolver,
    selectedModelStores:
      params.selectedModelStores ??
      (params.transport !== "provider-stream" && !params.modelResolver),
    agentRuntimeId: params.agentRuntimeId,
  });
  const prepared = await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
    prepareModelWithCredentialsCore(
      { ...params, agentDir: preparedModelRuntime.agentDir },
      context,
      assertCurrent,
    ),
  );
  params.signal?.throwIfAborted();
  return prepared;
}

async function prepareSimpleCompletionModelCore(
  params: PrepareSimpleCompletionModelParams & {
    onAuthProfiles?: (store: AuthProfileStore, profileIds: string[]) => void;
  },
  context: PreparedSimpleCompletionResolverContext,
  assertCurrent?: () => void,
): Promise<PreparedStreamCompletionModel> {
  const blocked = resolveSimpleCompletionWorkerBlock(params, context.preparedModelRuntime);
  if (blocked) {
    return blocked;
  }
  params.workerInferenceAuthority?.assertCurrent();
  return await prepareModelWithCredentialsCore(params, context, assertCurrent);
}

async function prepareModelWithCredentialsCore(
  params: PrepareModelWithCredentialsParams & {
    onAuthProfiles?: (store: AuthProfileStore, profileIds: string[]) => void;
  },
  context: PreparedSimpleCompletionResolverContext,
  assertCurrent?: () => void,
): Promise<PreparedStreamCompletionModel> {
  const assertAgentAdmitted = params.agentId
    ? captureAgentDatabaseAdmission(params.agentId, { access: "read" })
    : undefined;
  const { modelResolver, workspaceDir } = context;
  const resolved = await modelResolver(
    params.provider,
    params.modelId,
    params.agentDir,
    params.cfg,
    {
      abortSignal: params.signal,
      assertCurrent,
      modelIdSource: params.modelIdSource,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.allowBundledStaticCatalogFallback !== undefined
        ? { allowBundledStaticCatalogFallback: params.allowBundledStaticCatalogFallback }
        : {}),
      ...(params.skipAgentDiscovery ? { skipAgentDiscovery: true } : {}),
      authProfileId: params.profileId,
      preferredProfile: params.preferredProfile,
    },
  );
  if (!resolved.model) {
    return {
      error: resolved.error ?? `Unknown model: ${params.provider}/${params.modelId}`,
    };
  }
  assertCurrent?.();
  params.signal?.throwIfAborted();
  const initialModel = resolved.model;
  let resolvedModel = initialModel;
  let authStore: AuthProfileStore | undefined;
  let auth: ResolvedProviderAuth;
  try {
    const pluginOwnedAuth =
      resolveProviderAuthScope({
        provider: initialModel.provider,
        config: params.cfg,
        workspaceDir,
        pluginMetadataSnapshot: context.preparedModelRuntime.metadataSnapshot,
      }) === "plugin";
    // Plugin-owned credentials must not depend on opening an agent store or its health state.
    authStore = await resolveSimpleCompletionAuthStore({
      ...params,
      pluginOwnedAuth,
      provider: initialModel.provider,
    });

    const authParams = {
      provider: initialModel.provider,
      modelId: initialModel.id,
      modelApi: initialModel.api,
      modelBaseUrl: initialModel.baseUrl,
      config: params.cfg,
      agentId: params.agentId,
      agentDir: params.agentDir,
      workspaceDir,
      authProfileStore: authStore,
      metadataSnapshot: context.preparedModelRuntime.metadataSnapshot,
      sessionAuthProfileId: params.profileId ?? params.preferredProfile,
      sessionAuthProfileSource: params.profileId ? "user" : "auto",
      ...((params.onAuthProfiles || params.bindAuthOwner) && params.profileId
        ? { allowAuthProfileFallback: false }
        : {}),
    } satisfies Parameters<typeof prepareAgentRuntimeAuth>[0];
    if (!pluginOwnedAuth) {
      await reconcileAuthProfileQuotaBlocks(authParams);
    }
    assertCurrent?.();
    params.signal?.throwIfAborted();

    const primaryModel = params.cfg
      ? resolveDefaultModelForAgent({
          cfg: params.cfg,
          agentId: params.agentId,
          allowManifestNormalization: false,
          allowPluginNormalization: false,
        })
      : undefined;
    const resolveProfileAuthMode = (profileId: string) => authStore?.profiles[profileId]?.type;
    const resolveProfileAuthFlow = (profileId: string) => {
      const credential = authStore?.profiles[profileId];
      return credential?.type === "oauth" ? credential.authFlow : undefined;
    };
    const routeIntent = params.agentRuntimeId
      ? { runtimeId: params.agentRuntimeId, source: "explicit" as const }
      : resolveModelRouteIntent({
          config: params.cfg,
          provider: initialModel.provider,
          modelId: initialModel.id,
          agentId: params.agentId,
          primaryModel,
          resolveProfileAuthMode,
          resolveProfileAuthFlow,
        });
    const routeResolution = resolveProviderModelAuthRoutes({
      provider: initialModel.provider,
      modelId: initialModel.id,
      api: initialModel.api,
      baseUrl: initialModel.baseUrl,
      config: params.cfg,
      agentId: params.agentId,
      routeIntent,
      resolveProfileAuthMode,
      resolveProfileAuthFlow,
      pinnedAuthRequirement: params.profileId
        ? (resolveProviderModelAuthPolicy({
            provider: initialModel.provider,
            mode: resolveProfileAuthMode(params.profileId),
            authFlow: resolveProfileAuthFlow(params.profileId),
          }).authRequirement ?? undefined)
        : undefined,
      env: process.env,
    });
    const preparedAuth =
      pluginOwnedAuth || routeResolution?.kind === "routes" || params.onAuthProfiles
        ? prepareAgentRuntimeAuth({ ...authParams, routeIntent })
        : undefined;
    const materializeModel = async ({
      plan,
      model,
      forceResolve,
    }: {
      plan: AgentRuntimeAuthPlan;
      model: Model;
      forceResolve?: boolean;
    }) =>
      (await materializePreparedRuntimeModel({
        plan,
        provider: initialModel.provider,
        modelId: initialModel.id,
        config: params.cfg,
        workspaceDir,
        metadataSnapshot: context.preparedModelRuntime.metadataSnapshot,
        model,
        forceResolve,
        resolveModel: ({ config, authProfileId, authProfileMode }) =>
          modelResolver(initialModel.provider, initialModel.id, params.agentDir, config, {
            abortSignal: params.signal,
            assertCurrent,
            modelIdSource: "selected",
            ...(params.agentId ? { agentId: params.agentId } : {}),
            skipAgentDiscovery: true,
            allowBundledStaticCatalogFallback: true,
            authProfileId,
            authProfileMode,
          }),
      })) ?? model;
    if (preparedAuth && (authStore || pluginOwnedAuth)) {
      const resolvedAuth = await resolvePreparedRuntimeAuthAttempts({
        attempts: preparedAuth.attempts,
        store: authStore,
        modelId: initialModel.id,
        model: initialModel,
        materializeModel,
        resolveAuth: ({ attempt, model }) =>
          resolvePreparedRuntimeModelAuth({
            plan: attempt.plan,
            model,
            cfg: params.cfg,
            agentDir: params.agentDir,
            workspaceDir,
            store: authStore,
            allowAuthProfileFallback: attempt.allowAuthProfileFallback,
            secretSentinels: true,
          }),
        errorMessage: "Simple completion auth attempts could not be resolved.",
      });
      auth = resolvedAuth.auth;
      resolvedModel = await applyAccountModelServiceTiers({
        model: resolvedAuth.model,
        runtime: context.preparedModelRuntime,
        profileId: auth.profileId,
        credential: auth.profileId ? authStore?.profiles[auth.profileId] : undefined,
        route: resolvedAuth.plan.modelRoute,
      });
      if (authStore) {
        params.onAuthProfiles?.(authStore, [
          ...new Set(
            preparedAuth.attempts.flatMap((attempt) =>
              attempt.kind === "profile" ? [attempt.profileId] : [],
            ),
          ),
        ]);
      }
    } else {
      auth = await getApiKeyForModelCore({
        model: initialModel,
        cfg: params.cfg,
        agentDir: params.agentDir,
        workspaceDir,
        profileId: params.profileId,
        preferredProfile: params.preferredProfile,
        ...(authStore ? { store: authStore } : {}),
        ...(params.bindAuthOwner && params.profileId ? { lockedProfile: true } : {}),
        secretSentinels: true,
      });
      if (params.credentialScopedModelMetadata) {
        resolvedModel = await resolveModelForSelectedCredential({
          ...params,
          model: initialModel,
          auth,
          workspaceDir,
          modelResolver,
          assertCurrent,
        });
      }
    }
  } catch (err) {
    return {
      error: `Auth lookup failed for provider "${initialModel.provider}": ${formatErrorMessage(err)}`,
      cause: err,
    };
  }
  assertCurrent?.();
  params.signal?.throwIfAborted();
  const rawApiKey = auth.apiKey?.trim();
  if (!rawApiKey && !params.allowMissingApiKeyModes?.includes(auth.mode)) {
    return {
      error: formatMissingAuthError(auth, resolvedModel.provider),
      auth,
    };
  }

  resolvedModel = attachProviderAuthAuthority(resolvedModel, getProviderAuthAuthority(auth));
  let authValue = rawApiKey;
  let hasRuntimeAuthExchange = false;
  if (rawApiKey) {
    const runtimeAuth = await prepareProviderRuntimeAuth({
      provider: resolvedModel.provider,
      config: params.cfg,
      workspaceDir,
      env: process.env,
      assertCurrent,
      context: {
        config: params.cfg,
        workspaceDir,
        env: process.env,
        provider: resolvedModel.provider,
        modelId: resolvedModel.id,
        model: resolvedModel,
        apiKey: rawApiKey,
        authMode: auth.mode,
        profileId: auth.profileId,
      },
    });
    assertCurrent?.();
    params.signal?.throwIfAborted();
    const preparedAuth = protectPreparedProviderRuntimeAuth({
      provider: resolvedModel.provider,
      preparedAuth: runtimeAuth,
    });
    hasRuntimeAuthExchange = Boolean(preparedAuth?.apiKey);
    authValue = preparedAuth?.apiKey?.trim() || rawApiKey;
    resolved.authStorage.setRuntimeApiKey(resolvedModel.provider, authValue);
    resolvedModel = applyPreparedRuntimeAuthToModel(resolvedModel, preparedAuth);
  }

  let resolvedAuth: ResolvedProviderAuth = {
    ...auth,
    apiKey: authValue,
  };
  if (assertAgentAdmitted) {
    const assertCredentialCurrent = getProviderAuthAuthority(auth);
    const assertRuntimeCredentialCurrent = getProviderAuthAuthority(resolvedModel);
    // Request-scoped copies retain live agent admission through every transport projection.
    resolvedAuth = attachProviderAuthAuthority(resolvedAuth, () => {
      assertAgentAdmitted();
      assertCredentialCurrent?.();
      if (assertRuntimeCredentialCurrent !== assertCredentialCurrent) {
        assertRuntimeCredentialCurrent?.();
      }
    });
    resolvedModel = attachProviderAuthAuthority(
      resolvedModel,
      getProviderAuthAuthority(resolvedAuth),
    );
  }
  const profileCredential = params.profileId ? authStore?.profiles[params.profileId] : undefined;
  const sourceAuthFingerprint = params.bindAuthOwner
    ? profileCredential?.type === "oauth" && params.profileId
      ? fingerprintAuthProfileCredential({
          profileId: params.profileId,
          credential: profileCredential,
        })
      : fingerprintResolvedProviderAuth(auth)
    : undefined;
  const { configureAiTransportRuntimeHost } = await import("./ai-transport-runtime-host.js");
  configureAiTransportRuntimeHost();
  assertCurrent?.();
  params.signal?.throwIfAborted();
  const modelRuntime = getModelRegistryRuntime(resolved.modelRegistry);
  // Same header contract as agent runs and compaction: `authHeader` providers get
  // a Bearer header, except when runtime auth exchanged the credential (the SDK
  // reads the exchanged token from authStorage).
  const model = applyAuthHeaderOverride(
    applyLocalNoAuthHeaderOverride(resolvedModel, resolvedAuth),
    hasRuntimeAuthExchange ? null : resolvedAuth,
    params.cfg,
  );
  const providerRuntimeHandle = resolveProviderRuntimePluginHandle({
    provider: model.provider,
    modelId: model.id,
    config: params.cfg,
    workspaceDir,
    env: process.env,
    pluginMetadataSnapshot: context.preparedModelRuntime.metadataSnapshot,
  });
  const preparedModel = attachModelProviderRuntimePluginHandle(model, providerRuntimeHandle);
  // Direct completions retain this generation's transport. Embedded stream callers
  // construct their own transport and must not run direct-completion factories.
  const completionTransport =
    params.transport === "provider-stream"
      ? undefined
      : attachModelProviderRuntimePluginHandle(
          prepareModelForSimpleCompletion({
            apiRegistry: modelRuntime.apiRegistry,
            model: preparedModel,
            cfg: params.cfg,
            auth: { mode: resolvedAuth.mode, authFlow: resolvedAuth.authFlow },
            agentId: params.agentId,
            agentDir: params.agentDir,
          }),
          providerRuntimeHandle,
        );
  const selectedCredential = resolveSelectedModelCredential({
    provider: model.provider,
    profileId: auth.profileId,
    mode: auth.mode,
  });
  const recordServiceTierObservation =
    params.transport === "provider-stream" &&
    selectedCredential &&
    selectedCredential.source !== "harness" &&
    selectedCredential.requirement === "api-key" &&
    model.provider === "openai" &&
    model.api === "openai-responses"
      ? context.preparedModelRuntime.accountCatalog?.prepareServiceTierObserver({
          selectedCredential,
          credential: auth.profileId ? authStore?.profiles[auth.profileId] : undefined,
        })
      : undefined;

  return {
    model: bindModelLlmRuntime(preparedModel, modelRuntime.llmRuntime, completionTransport),
    auth: resolvedAuth,
    ...(sourceAuthFingerprint ? { sourceAuthFingerprint } : {}),
    ...(recordServiceTierObservation ? { recordServiceTierObservation } : {}),
  };
}

type AcquiredSimpleCompletionModelForAgent =
  | (Extract<PreparedSimpleCompletionModelForAgent, { model: Model }> &
      AsyncDisposable & { authProfiles?: SimpleCompletionAuthProfiles })
  | Extract<PreparedSimpleCompletionModelForAgent, { error: string }>;

/** Keeps prepared facts in use until the internal completion owner releases its lease. */
export async function acquireSimpleCompletionModelForAgent(
  params: PrepareSimpleCompletionModelForAgentParams &
    Pick<SimpleCompletionAcquisitionParams, "profileFailover" | "assertSelectionAllowed">,
): Promise<AcquiredSimpleCompletionModelForAgent> {
  return await acquireSimpleCompletionModelWithSelection(params, (manifestPlugins) =>
    resolveSimpleCompletionSelectionRequest({ ...params, manifestPlugins }),
  );
}

type SimpleCompletionAcquisitionParams = Omit<
  PrepareSimpleCompletionModelForAgentParams,
  "agentId" | "modelRef" | "useUtilityModel" | "useAsyncModelResolution"
> & {
  agentId?: string;
  profileFailover?: boolean;
  assertSelectionAllowed?: (selection: AgentSimpleCompletionSelection) => void;
};

type SimpleCompletionRequestResolver = (
  manifestPlugins?: PluginMetadataSnapshot,
) => ReturnType<typeof resolveSimpleCompletionSelectionRequest>;

/**
 * Captures metadata before the caller selects the model to materialize.
 * Each acquisition is new work: retained callers, such as context engines that restore a
 * predecessor turn's context, select from the committed inventory instead of a retired one.
 */
export async function acquireSimpleCompletionModelWithSelection(
  params: SimpleCompletionAcquisitionParams,
  resolveRequest: SimpleCompletionRequestResolver,
): Promise<AcquiredSimpleCompletionModelForAgent> {
  return await runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(() =>
      acquireCommittedSimpleCompletionModel(params, resolveRequest),
    ),
  );
}

// Selection, metadata, and the prepared lease all come from the caller's current inventory.
async function acquireCommittedSimpleCompletionModel(
  params: SimpleCompletionAcquisitionParams,
  resolveRequest: SimpleCompletionRequestResolver,
): Promise<AcquiredSimpleCompletionModelForAgent> {
  const blocked = requiredWorkerHelperError(params.cfg);
  if (blocked) {
    return blocked;
  }
  const agentId = params.agentId ?? resolveDefaultAgentId(params.cfg);
  const agentDir = params.agentDir?.trim() || resolveAgentDir(params.cfg, agentId);
  const tentativeRequest = resolveRequest();
  if (!tentativeRequest) {
    return { error: `No model configured for agent ${agentId}.` };
  }
  const tentativeSelection = tentativeRequest.selection;
  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
  const resolvePluginIdScope = (
    selection: Pick<AgentSimpleCompletionSelection, "provider" | "modelId">,
    shorthandModelId?: string,
  ) =>
    createAgentRuntimeMetadataPluginIdScope({
      config: params.cfg,
      workspaceDir,
      selections: [{ provider: selection.provider, modelId: selection.modelId, agentId }],
      ...(shorthandModelId ? { shorthandModelIds: [shorthandModelId] } : {}),
    });
  const pluginIdScope = resolvePluginIdScope(tentativeSelection, tentativeRequest.shorthandModelId);
  const resolveMetadata = (scope: ReturnType<typeof createAgentRuntimeMetadataPluginIdScope>) =>
    resolvePluginMetadataSnapshot({
      config: params.cfg,
      env: process.env,
      workspaceDir,
      pluginIdScope: scope,
      allowWorkspaceScopedCurrent: true,
    });
  let metadataSnapshot = resolveMetadata(pluginIdScope);
  const resolveSelection = () => {
    const request = resolveRequest(metadataSnapshot);
    return request ? { ...request.selection, agentDir } : null;
  };
  let selection = resolveSelection();
  if (!selection) {
    return { error: `No model configured for agent ${agentId}.` };
  }
  const canonicalPluginIdScope = resolvePluginIdScope(
    selection,
    selection.provider === tentativeSelection.provider &&
      selection.modelId === tentativeSelection.modelId
      ? tentativeRequest.shorthandModelId
      : undefined,
  );
  if (canonicalPluginIdScope.key !== pluginIdScope.key) {
    metadataSnapshot = resolveMetadata(canonicalPluginIdScope);
    selection = resolveSelection();
    if (!selection) {
      return { error: `No model configured for agent ${agentId}.` };
    }
  }
  params.assertSelectionAllowed?.(selection);
  const { cfg: config, signal, modelResolver } = params;
  const requestedWorkspaceDir = resolveAgentWorkspaceDir(config, agentId);
  let releaseRuntime: (() => Promise<void>) | undefined;
  let setupSettled = false;
  let callerReleased = true;
  let releaseCompletion: Promise<void> | undefined;
  const setupCompletion = createDeferredCore();
  const releaseWhenUnused = () => {
    if (setupSettled && callerReleased) {
      releaseCompletion ??= Promise.resolve().then(() => releaseRuntime?.());
    }
    return releaseCompletion;
  };
  const acquired = await runWithAsyncWorkResources(async (onAcquired, captureWorkContext) => {
    // Host work includes setup only; host close releases adopted model claims after drainage.
    onAcquired({
      release: () => {
        setupSettled = true;
        setupCompletion.resolve();
        return releaseWhenUnused();
      },
    });
    const lease = await acquireAgentRunPreparedModelRuntime(
      {
        config,
        agentId,
        agentDir,
        workspaceDir: requestedWorkspaceDir,
        loadRuntimePlugins: true,
        runtimePluginPurpose: "isolated-completion",
        runtimePluginSelections: [
          { provider: selection.provider, modelId: selection.modelId, agentId },
        ],
      },
      {
        catalogMode: "static",
        abortSignal: signal,
        pluginMetadataSnapshot: metadataSnapshot,
      },
    );
    releaseRuntime = () => lease[Symbol.asyncDispose]();
    const runPrepared = <T>(run: () => T): T =>
      lease.run(() => withPluginRuntimeGenerationScope(lease.snapshot, run));
    const ownModel = (model: Model) =>
      bindModelCompletionOwner(model, {
        run: runPrepared,
        assertCurrent: () => {
          if (callerReleased) {
            throw new Error("Prepared completion model has been released");
          }
        },
      });
    const context = createPreparedSimpleCompletionResolverContext({
      preparedModelRuntime: lease.snapshot,
      workspaceDir: lease.snapshot.workspaceDir ?? requestedWorkspaceDir,
      modelResolver,
      selectedModelStores: !modelResolver,
    });
    const preparationParams: PrepareSimpleCompletionModelParams = {
      ...params,
      agentId,
      transport: "simple-completion",
      provider: selection.provider,
      modelId: selection.modelId,
      modelIdSource: "selected",
      agentDir: selection.agentDir,
      profileId: selection.profileId,
    };
    let authProfiles: SimpleCompletionAuthProfiles | undefined;
    const prepared = await runPrepared(() => {
      captureWorkContext();
      return prepareSimpleCompletionModelCore(
        {
          ...preparationParams,
          onAuthProfiles: params.profileFailover
            ? (store, profileIds) => {
                authProfiles = {
                  store,
                  profileIds,
                  prepare: async (profileId, assertCurrent) => {
                    const next = await runPrepared(() =>
                      prepareSimpleCompletionModelCore(
                        {
                          ...preparationParams,
                          profileId,
                          preferredProfile: undefined,
                          bindAuthOwner: true,
                        },
                        context,
                        assertCurrent,
                      ),
                    );
                    return "model" in next ? { ...next, model: ownModel(next.model) } : next;
                  },
                };
              }
            : undefined,
        },
        context,
      );
    });
    signal?.throwIfAborted();
    if ("error" in prepared) {
      return prepared;
    }
    callerReleased = false;
    return {
      ...prepared,
      model: ownModel(prepared.model),
      ...(authProfiles ? { authProfiles } : {}),
      async [Symbol.asyncDispose]() {
        callerReleased = true;
        // Caller disposal joins setup tails; setup drainage never waits for an unreleased caller.
        await setupCompletion.promise;
        await releaseWhenUnused();
      },
    };
  });
  return { ...acquired, selection };
}

export { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";

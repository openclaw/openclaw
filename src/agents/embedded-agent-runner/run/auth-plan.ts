import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ProviderModelRouteSource } from "../../../plugin-sdk/provider-model-types.js";
import {
  providerOwnsDynamicModelPreparation,
  resolveProviderAuthProfileId,
} from "../../../plugins/provider-runtime.js";
import type { AuthProfileStore } from "../../auth-profiles.js";
import { resolveExternalCliAuthOverlayScopeFromSelection } from "../../auth-profiles/external-cli-auth-selection.js";
import { refreshAuthProfileQuotaReserves } from "../../auth-profiles/quota-reserve-refresh.js";
import { resolveSharedNativeLoginRoute } from "../../harness/support.js";
import type { AgentHarnessImplementation } from "../../harness/types.js";
import { hasSyntheticLocalProviderAuthConfig } from "../../model-auth-provider-config.js";
import {
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
} from "../../model-auth.js";
import { OPENAI_PROVIDER_ID } from "../../openai-routing.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import { isConfiguredKeyAuthSource } from "../../provider-model-auth-source-plan.js";
import { buildAgentRuntimeAuthPlan } from "../../runtime-plan/auth.js";
import {
  createPreparedRuntimeModelMaterializer,
  providerUsesCredentialScopedModelMetadata,
} from "../../runtime-plan/credential-scoped-model.js";
import { prepareAgentRuntimeAuth } from "../../runtime-plan/prepare-auth.js";
import type {
  PreparedAgentRuntimeAuth,
  PreparedAgentRuntimeAuthAttempt,
} from "../../runtime-plan/types.js";
import { resolveModelAsync } from "../model.js";
import type { PreparedNativeSessionRuntime } from "./model-setup.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import type { ProviderRetryState } from "./retry-budget.js";

type ModelResolution = Awaited<ReturnType<typeof resolveModelAsync>>;
type RuntimeModel = NonNullable<ModelResolution["model"]>;

export async function loadRunAuthProfileStore(params: {
  provider: string;
  modelId: string;
  modelApi: RuntimeModel["api"];
  config: OpenClawConfig | undefined;
  agentId?: string;
  agentDir: string;
  workspaceDir?: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  inheritedAuthDir?: string;
  pluginHarnessOwnsTransport: boolean;
  harnessId?: string;
  usesNativeLogin?: boolean;
  signal?: AbortSignal;
}): Promise<{
  store: AuthProfileStore;
  lockedProfileId?: string;
  preferredProfileId?: string;
}> {
  const requestedProfileId = params.authProfileId?.trim() || undefined;
  const lockedProfileId = params.authProfileIdSource === "user" ? requestedProfileId : undefined;
  const usesOpenAIAuthRouting = params.provider === OPENAI_PROVIDER_ID;
  const canLoadOpenAIOverlayDirectly =
    usesOpenAIAuthRouting &&
    (params.modelApi === "openai-chatgpt-responses" ||
      !requestedProfileId ||
      lockedProfileId !== undefined);
  const resolveExternalCliAuthScope = (store?: AuthProfileStore) =>
    resolveExternalCliAuthOverlayScopeFromSelection({
      provider: params.provider,
      modelId: params.modelId,
      workspaceDir: params.workspaceDir,
      cfg: params.config,
      agentId: params.agentId,
      ...(store ? { store } : {}),
      userPinnedAuthProfileId:
        params.authProfileIdSource === "user" ? params.authProfileId : undefined,
    });
  let externalCliAuthScope = params.pluginHarnessOwnsTransport
    ? { ignoreAutoPreferredProfile: false }
    : canLoadOpenAIOverlayDirectly
      ? {
          providerIds: [OPENAI_PROVIDER_ID],
          ignoreAutoPreferredProfile: false,
        }
      : resolveExternalCliAuthScope();
  const authStoreOptions = {
    migrationProvider: params.provider,
    config: params.config,
    inheritedAuthDir: params.inheritedAuthDir,
    profileId: params.authProfileId,
    allowKeychainPrompt: false,
  };
  let noExternalAuthStore: AuthProfileStore | undefined;
  if (!params.pluginHarnessOwnsTransport && !externalCliAuthScope.providerIds) {
    noExternalAuthStore = await ensureAuthProfileStoreWithoutExternalProfilesAsync(
      params.agentDir,
      authStoreOptions,
    );
    externalCliAuthScope = resolveExternalCliAuthScope(noExternalAuthStore);
  }

  const externalCliProviderIds = usesOpenAIAuthRouting
    ? [OPENAI_PROVIDER_ID]
    : params.pluginHarnessOwnsTransport
      ? undefined
      : externalCliAuthScope.providerIds;
  const store = externalCliProviderIds
    ? await ensureAuthProfileStoreAsync(params.agentDir, {
        ...authStoreOptions,
        externalCliProviderIds,
      })
    : (noExternalAuthStore ??
      (await ensureAuthProfileStoreWithoutExternalProfilesAsync(
        params.agentDir,
        authStoreOptions,
      )));
  if (!lockedProfileId && !params.usesNativeLogin) {
    const { harnessAuthProvider } = buildAgentRuntimeAuthPlan({
      provider: params.provider,
      harnessId: params.harnessId,
      config: params.config,
      workspaceDir: params.workspaceDir,
    });
    await refreshAuthProfileQuotaReserves({
      cfg: params.config,
      store,
      agentDir: params.agentDir,
      providers: [params.provider, ...(harnessAuthProvider ? [harnessAuthProvider] : [])],
      route: {
        signal: params.signal,
        modelId: params.modelId,
        modelApi: params.modelApi,
      },
    });
  }

  const preferredProfileId =
    externalCliAuthScope.ignoreAutoPreferredProfile && !lockedProfileId
      ? undefined
      : requestedProfileId;
  return { store, lockedProfileId, preferredProfileId };
}

export function prepareSharedNativeLoginAuth(params: {
  harness: AgentHarnessImplementation;
  provider: string;
  modelId: string;
  config?: RunEmbeddedAgentParams["config"];
  agentId?: string;
  workspaceDir: string;
  metadataSnapshot?: PreparedModelRuntimeSnapshot["metadataSnapshot"];
}): PreparedAgentRuntimeAuth | undefined {
  const route = resolveSharedNativeLoginRoute(params);
  if (!route) {
    return undefined;
  }
  const plan = buildAgentRuntimeAuthPlan({
    provider: params.provider,
    modelId: params.modelId,
    harnessId: params.harness.id,
    ...(route.runtimePolicy && {
      deferredRouteSupport: {
        requestTransportOverrides: route.requestTransportOverrides ?? "none",
        runtimePolicy: route.runtimePolicy,
      },
    }),
    allowHarnessAuthProfileForwarding: false,
    metadataSnapshot: params.metadataSnapshot,
    config: params.config,
    workspaceDir: params.workspaceDir,
  });
  return { plan, attempts: [{ kind: "implicit", plan }] };
}

export async function prepareEmbeddedRunAuthPlan(params: {
  assertCurrent: () => void;
  rateLimitRotation?: ProviderRetryState["rateLimitRotation"];
  runParams: RunEmbeddedAgentParams;
  provider: string;
  modelId: string;
  model: RuntimeModel;
  agentDir: string;
  workspaceDir: string;
  requestStreamTransportOverrides?: "present";
  nativeModelOwned: boolean;
  observedRoutes?: readonly ProviderModelRouteSource[];
  nativeSessionRuntime?: PreparedNativeSessionRuntime;
  authStorage: ModelResolution["authStorage"];
  modelRegistry: ModelResolution["modelRegistry"];
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  requireConfiguredTransportAuth?: boolean;
  getAgentHarness: () => AgentHarnessImplementation;
  setAgentHarness: (harness: AgentHarnessImplementation) => void;
  getRuntimeModel: () => RuntimeModel;
  getEffectiveModel: () => RuntimeModel;
  applyResolvedRuntimeModel: (model: RuntimeModel) => void;
  selectHarnessForPreparedAttempts: (
    model: RuntimeModel,
    attempts: readonly PreparedAgentRuntimeAuthAttempt[],
  ) => AgentHarnessImplementation;
}) {
  const runParams = params.runParams;
  const {
    store: attemptAuthProfileStore,
    lockedProfileId,
    preferredProfileId,
  } = await loadRunAuthProfileStore({
    provider: params.provider,
    modelId: params.modelId,
    modelApi: params.getEffectiveModel().api,
    config: runParams.config,
    agentId: runParams.agentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    authProfileId: runParams.authProfileId,
    authProfileIdSource: runParams.authProfileIdSource,
    inheritedAuthDir: params.preparedModelRuntime?.inheritedAuthDir,
    pluginHarnessOwnsTransport: params.getAgentHarness().id !== "openclaw",
    harnessId: params.getAgentHarness().id,
    signal: runParams.abortSignal,
    usesNativeLogin:
      params.nativeSessionRuntime?.auth === "native" ||
      (params.nativeModelOwned &&
        resolveSharedNativeLoginRoute({
          harness: params.getAgentHarness(),
          provider: params.provider,
          modelId: params.modelId,
          config: runParams.config,
          agentId: runParams.agentId,
        }) !== undefined),
  });
  let savedSubscription = runParams.savedSubscription;
  if (
    savedSubscription &&
    !lockedProfileId &&
    attemptAuthProfileStore.profiles[savedSubscription.profileId]?.type === "token"
  ) {
    const { canUseSavedSubscription } = await import("../../auth-profiles/oauth.js");
    const usable = await canUseSavedSubscription({
      cfg: runParams.config,
      agentDir: params.agentDir,
      store: attemptAuthProfileStore,
      profileId: savedSubscription.profileId,
      signal: runParams.abortSignal,
    });
    if (!usable) {
      savedSubscription = undefined;
    }
  }
  const createAuthPreparation = (): PreparedAgentRuntimeAuth => {
    const harness = params.getAgentHarness();
    const shared =
      params.nativeModelOwned && !lockedProfileId
        ? prepareSharedNativeLoginAuth({
            harness,
            provider: params.provider,
            modelId: params.modelId,
            config: runParams.config,
            agentId: runParams.agentId,
            workspaceDir: params.workspaceDir,
            metadataSnapshot: params.preparedModelRuntime?.metadataSnapshot,
          })
        : undefined;
    if (shared) {
      return shared;
    }
    if (params.nativeSessionRuntime?.auth === "native") {
      const plan = buildAgentRuntimeAuthPlan({
        provider: params.provider,
        modelId: params.modelId,
        harnessId: harness.id,
        allowHarnessAuthProfileForwarding: false,
        metadataSnapshot: params.preparedModelRuntime?.metadataSnapshot,
        config: runParams.config,
        workspaceDir: params.workspaceDir,
      });
      return { plan, attempts: [{ kind: "implicit", plan }] };
    }
    const prepared = prepareAgentRuntimeAuth({
      provider: params.provider,
      modelId: params.modelId,
      ...(params.observedRoutes
        ? { observedRoutes: params.observedRoutes }
        : { modelApi: params.model.api, modelBaseUrl: params.model.baseUrl }),
      requestTransportOverrides: params.requestStreamTransportOverrides,
      config: runParams.config,
      env: process.env,
      agentId: runParams.agentId,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      metadataSnapshot: params.preparedModelRuntime?.metadataSnapshot,
      authProfileStore: attemptAuthProfileStore,
      sessionAuthProfileId: preferredProfileId,
      savedSubscription,
      sessionAuthProfileSource: runParams.authProfileIdSource,
      allowAuthProfileFallback: runParams.allowAuthProfileFallback,
      harnessId: harness.id,
      harnessRuntime: harness.id,
      harnessAuthBootstrap: harness.authBootstrap,
      allowHarnessAuthProfileForwarding: true,
      allowTransientCooldownProbe: runParams.allowTransientCooldownProbe === true,
      rateLimitRotation: params.rateLimitRotation,
      resolveProviderPreferredProfileId: (context) =>
        resolveProviderAuthProfileId({
          provider: params.provider,
          config: runParams.config,
          workspaceDir: params.workspaceDir,
          env: process.env,
          context,
        }),
    });
    if (
      params.requireConfiguredTransportAuth &&
      prepared.attempts.some((attempt) => {
        if (
          attempt.kind === "implicit" &&
          attempt.plan.credentialSource?.kind === "none" &&
          attempt.plan.forwardedAuthProfileId === undefined &&
          hasSyntheticLocalProviderAuthConfig({ cfg: runParams.config, provider: params.provider })
        ) {
          return false;
        }
        return (
          attempt.kind !== "direct" ||
          attempt.plan.forwardedAuthProfileId !== undefined ||
          !isConfiguredKeyAuthSource(attempt.plan.credentialSource) ||
          (attempt.plan.credentialSource?.kind === "direct" &&
            attempt.plan.credentialSource.authorization !== "declared")
        );
      })
    ) {
      throw new Error(
        "Connection recovery requires configured direct auth or a local no-auth transport.",
      );
    }
    return prepared;
  };
  const providerUsesProfileScopedModelMetadata = providerUsesCredentialScopedModelMetadata({
    ...params,
    config: runParams.config,
  });
  const providerOwnsDynamicModelRefresh = providerOwnsDynamicModelPreparation({
    provider: params.provider,
    config: runParams.config,
    workspaceDir: params.workspaceDir,
  });
  const { materialize: materializeAuthPlan, materializeUncached: materializeAuthPlanUncached } =
    createPreparedRuntimeModelMaterializer({
      ...params,
      config: runParams.config,
      metadataSnapshot: params.preparedModelRuntime?.metadataSnapshot,
      getModel: params.getRuntimeModel,
      requestedProfileId: runParams.authProfileId,
      providerUsesProfileScopedModelMetadata,
      providerOwnsDynamicModelRefresh,
      generationRouteModelMemo: params.preparedModelRuntime?.routeModelResolutionMemo,
      resolveModel: ({ config, authProfileId, authProfileMode }) =>
        resolveModelAsync(params.provider, params.modelId, params.agentDir, config, {
          abortSignal: runParams.abortSignal,
          assertCurrent: params.assertCurrent,
          modelIdSource: "selected",
          authStorage: params.authStorage,
          modelRegistry: params.modelRegistry,
          skipAgentDiscovery: true,
          allowBundledStaticCatalogFallback: true,
          preparedModelRuntime: params.preparedModelRuntime,
          workspaceDir: params.workspaceDir,
          authProfileId,
          authProfileMode,
        }),
    });

  let resolvedAuthPreparation = createAuthPreparation();
  for (let preparation = 0; ; preparation += 1) {
    params.applyResolvedRuntimeModel(await materializeAuthPlan(resolvedAuthPreparation.plan));
    const selectedHarness = params.selectHarnessForPreparedAttempts(
      params.getEffectiveModel(),
      resolvedAuthPreparation.attempts,
    );
    if (selectedHarness.id === params.getAgentHarness().id) {
      break;
    }
    if (preparation > 0) {
      throw new Error(
        `Prepared auth route did not converge on one agent harness for ${params.provider}/${params.modelId}.`,
      );
    }
    params.setAgentHarness(selectedHarness);
    resolvedAuthPreparation = createAuthPreparation();
  }

  return {
    attemptAuthProfileStore,
    lockedProfileId,
    preferredProfileId,
    providerUsesProfileScopedModelMetadata,
    materializeAuthPlan,
    materializeAuthPlanUncached,
    preparedAuthAttempts: resolvedAuthPreparation.attempts,
    resumedRotation: resolvedAuthPreparation.resumedRotation !== undefined,
    priorProfileAttempted: resolvedAuthPreparation.resumedRotation?.priorProfileAttempted === true,
    activePreparedAuthPlan: resolvedAuthPreparation.plan,
  };
}

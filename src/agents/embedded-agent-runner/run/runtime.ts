import { isDeepStrictEqual } from "node:util";
import { resolveCompletionsRequestWindow } from "@openclaw/ai/internal/openai-completions-compat";
import { readSourceReplyDeliveryRuntime } from "../../../auto-reply/reply/source-reply-delivery-runtime.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.shared.js";
import { resolveMergedModelProviderConfig } from "../../../config/model-provider-config.js";
import type { ProviderRuntimeModel } from "../../../plugins/provider-runtime-model.types.js";
import { providerOwnsDynamicModelPreparation } from "../../../plugins/provider-runtime.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import {
  resolveAdmittedRunActiveAssertion,
  resolvePreparedRunAdmission,
} from "../../admitted-run-context.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../../model-auth-markers.js";
import { hasSyntheticLocalProviderAuthConfig } from "../../model-auth-provider-config.js";
import { readModelServingContextWindow } from "../../model-serving-context.js";
import { withPreparedModelRuntimePluginGenerationScope } from "../../prepared-model-runtime-generation-scope.js";
import {
  acquirePreparedModelRuntimeSnapshot,
  getPreparedModelRuntimeSnapshot,
  type PreparedModelRuntimeLease,
} from "../../prepared-model-runtime.js";
import { getModelProviderLocalServiceReconciler } from "../../provider-local-service-reconcile.js";
import { getModelProviderLocalService } from "../../provider-local-service.js";
import { isConfiguredKeyAuthSource } from "../../provider-model-auth-source-plan.js";
import {
  attachModelProviderRequestTransport,
  getModelProviderRequestTransport,
  inheritModelProviderRequestRouteFacts,
} from "../../provider-request-config.js";
import { runAgentCleanupStep } from "../../run-cleanup-timeout.js";
import { providerUsesCredentialScopedModelMetadata } from "../../runtime-plan/credential-scoped-model.js";
import { log } from "../logger.js";
import { prepareEmbeddedRunTransport } from "./runtime-preparation.js";
import { resolveRequestStreamTransportOverrides } from "./runtime-resolution.js";

export async function prepareEmbeddedRunRuntime(
  input: Parameters<typeof prepareEmbeddedRunTransport>[0],
) {
  const params = input.runParams;
  const initial = await prepareEmbeddedRunTransport(input);
  let transport = initial;
  const leases: PreparedModelRuntimeLease[] = [];
  const disposeLease = (lease: PreparedModelRuntimeLease) =>
    runAgentCleanupStep({
      runId: params.runId,
      sessionId: params.sessionId,
      step: "transport-lease-dispose",
      log,
      cleanup: async () => await lease[Symbol.asyncDispose](),
    });
  const releaseTransport = async () => {
    transport.stopRuntimeAuthRefreshTimer();
    await Promise.all(leases.splice(0).map(disposeLease));
  };
  try {
    const initialSnapshot = initial.snapshot();
    let transportModel = initialSnapshot.effectiveModel;
    let transportConfig = params.config;
    let publication = input.preparedModelRuntime;
    const admittedRunContext = await resolvePreparedRunAdmission({
      runId: params.runId,
      runtimeKind: initialSnapshot.pluginHarnessOwnsTransport ? "plugin-harness" : "embedded",
      admittedRunContext: params.admittedRunContext,
      preparedRunAdmission: params.preparedRunAdmission,
    });
    const assertActive = resolveAdmittedRunActiveAssertion(admittedRunContext, params.abortSignal);
    const sourceReplyDeliveryRuntime = readSourceReplyDeliveryRuntime(params);
    if (sourceReplyDeliveryRuntime?.origin === "runtime_default") {
      const visibleReplies =
        initialSnapshot.agentHarness.deliveryDefaults?.visibleReplies ??
        initialSnapshot.agentHarness.deliveryDefaults?.sourceVisibleReplies;
      const mode = visibleReplies === "message_tool" ? "message_tool_only" : "automatic";
      sourceReplyDeliveryRuntime.applyPreparedMode(params, mode);
      params.forceMessageTool = mode === "message_tool_only";
    }
    let attemptedEndpoint = initialSnapshot.effectiveModel.baseUrl;
    let attemptedProfile = initialSnapshot.lastProfileId;
    let attemptedThinking = new Set<ThinkLevel>();
    type ServingRoute = Pick<ProviderRuntimeModel, "id" | "api" | "baseUrl">;
    const isSameRoute = (left: ServingRoute, right: ServingRoute) =>
      left.id === right.id && left.api === right.api && left.baseUrl === right.baseUrl;
    const initialServingWindow = readModelServingContextWindow(initialSnapshot.effectiveModel);
    let servingWindow: { route: ServingRoute; tokens: number; inputTokens?: number } | undefined =
      initialServingWindow === undefined
        ? undefined
        : { route: initialSnapshot.effectiveModel, tokens: initialServingWindow };
    const snapshot = () => {
      const current = transport.snapshot();
      const admitted = transport === initial ? current : initial.snapshot();
      const effectiveModel = transport === initial ? admitted.effectiveModel : transportModel;
      // An in-flight response still belongs to its original account and endpoint.
      // Leave that set intact. Token-only renewals keep using the same set.
      if (
        effectiveModel.baseUrl !== attemptedEndpoint ||
        current.lastProfileId !== attemptedProfile
      ) {
        attemptedThinking = new Set();
        attemptedEndpoint = effectiveModel.baseUrl;
        attemptedProfile = current.lastProfileId;
      }
      const result = {
        ...current,
        effectiveModel,
        attemptedThinking,
        transportConfig,
        preparedModelProfile: admitted.preparedModelProfile,
        modelContextWindow: admitted.modelContextWindow,
        contextTokenBudget: admitted.contextTokenBudget,
        authoredContextTokenCap: admitted.authoredContextTokenCap,
        contextWindowInfo: admitted.contextWindowInfo,
        outerContextTokenMeta: admitted.outerContextTokenMeta,
      };
      if (
        servingWindow === undefined ||
        !isSameRoute(servingWindow.route, effectiveModel) ||
        admitted.contextTokenBudget === undefined
      ) {
        return result;
      }
      const { tokens } = servingWindow;
      return {
        ...result,
        effectiveModel: {
          ...effectiveModel,
          contextWindow: Math.min(effectiveModel.contextWindow ?? Infinity, tokens),
          ...(effectiveModel.contextTokens !== undefined && {
            contextTokens: Math.min(effectiveModel.contextTokens, tokens),
          }),
        },
        ...(tokens < admitted.contextTokenBudget && {
          contextTokenBudget: tokens,
          contextWindowInfo: { tokens, source: "model" as const },
          outerContextTokenMeta: { contextTokens: tokens, contextTokensSource: undefined },
        }),
      };
    };
    const hasStaticConfiguredTransport = (config: typeof params.config) =>
      !providerOwnsDynamicModelPreparation({
        provider: initial.provider,
        config,
        workspaceDir: input.workspaceDir,
      }) &&
      !providerUsesCredentialScopedModelMetadata({
        provider: initial.provider,
        modelId: initial.modelId,
        config,
        agentDir: input.agentDir,
        workspaceDir: input.workspaceDir,
      });
    return {
      ...initial,
      admittedRunContext,
      setThinkLevel: (level: ThinkLevel | undefined, attempt: ReturnType<typeof snapshot>) => {
        // A refresh during a request can move to a route that also supports
        // the suggestion. Only the rejecting route should adopt it.
        if (level !== undefined && attempt.attemptedThinking === snapshot().attemptedThinking) {
          transport.setThinkLevel(level);
        }
      },
      get authStorage() {
        return transport.authStorage;
      },
      get modelRegistry() {
        return transport.modelRegistry;
      },
      get attemptAuthProfileStore() {
        return transport.attemptAuthProfileStore;
      },
      get profileFailureStore() {
        return transport.profileFailureStore;
      },
      advanceAttemptAuthProfile: () => transport.advanceAttemptAuthProfile(),
      maybeRefreshRuntimeAuthForAuthError: (
        ...args: Parameters<typeof initial.maybeRefreshRuntimeAuthForAuthError>
      ) => transport.maybeRefreshRuntimeAuthForAuthError(...args),
      getApiKeyInfo: () => transport.getApiKeyInfo(),
      resolveRunAttemptAuthProfileStore: () => transport.resolveRunAttemptAuthProfileStore(),
      snapshot,
      adoptServingContextWindow: (route: ServingRoute, tokens: number, inputTokens = 0) => {
        const { contextTokenBudget, effectiveModel } = snapshot();
        const requestWindow = resolveCompletionsRequestWindow(effectiveModel);
        // At an unchanged window, only a higher server count can shrink the reply.
        const previousInputTokens =
          servingWindow && isSameRoute(servingWindow.route, route)
            ? (servingWindow.inputTokens ?? 0)
            : 0;
        if (
          !isSameRoute(route, effectiveModel) ||
          contextTokenBudget === undefined ||
          requestWindow === undefined ||
          (tokens >= requestWindow && inputTokens <= previousInputTokens)
        ) {
          return false;
        }
        servingWindow = { route, tokens: Math.min(tokens, requestWindow), inputTokens };
        return true;
      },
      refreshTransportForConnectionError: async () => {
        const current = snapshot();
        const source = current.activePreparedAuthPlan.credentialSource;
        const localNoAuth =
          source?.kind === "none" &&
          transport.getApiKeyInfo()?.apiKey === CUSTOM_LOCAL_AUTH_MARKER &&
          hasSyntheticLocalProviderAuthConfig({ cfg: transportConfig, provider: initial.provider });
        if (
          !publication ||
          initialSnapshot.pluginHarnessOwnsTransport ||
          initial.nativeModelOwned ||
          params.preparedModelRuntimeMode === "isolated-read-only" ||
          params.authProfileId ||
          resolveRequestStreamTransportOverrides(params.streamParams) ||
          initial.profileCandidates.some((profileId) => profileId !== undefined) ||
          current.lastProfileId ||
          current.runtimeAuthState ||
          getModelProviderLocalService(initialSnapshot.effectiveModel) ||
          getModelProviderLocalServiceReconciler(initialSnapshot.effectiveModel) ||
          (!localNoAuth &&
            (!isConfiguredKeyAuthSource(source) ||
              source?.kind !== "direct" ||
              source.authorization !== "declared")) ||
          !hasStaticConfiguredTransport(transportConfig)
        ) {
          return;
        }
        const preparedModelProfile = initialSnapshot.preparedModelProfile;
        if (!preparedModelProfile) {
          throw new Error("Connection recovery requires the admitted transport model profile.");
        }
        const ownerInput = {
          config: publication.config,
          agentId: publication.agentId ?? params.agentId,
          agentDir: publication.agentDir,
          inheritedAuthDir: publication.inheritedAuthDir,
          workspaceDir: publication.workspaceDir,
        };
        const published = getPreparedModelRuntimeSnapshot(ownerInput);
        if (
          !published ||
          published.metadataSnapshot !== publication.metadataSnapshot ||
          !resolveMergedModelProviderConfig(published.config, initial.provider) ||
          resolveMergedModelProviderConfig(published.config, initial.provider)?.localService ||
          isDeepStrictEqual(
            resolveMergedModelProviderConfig(transportConfig, initial.provider),
            resolveMergedModelProviderConfig(published.config, initial.provider),
          )
        ) {
          return;
        }
        let candidate: typeof initial | undefined;
        let lease: PreparedModelRuntimeLease | undefined;
        try {
          lease = await acquirePreparedModelRuntimeSnapshot(ownerInput);
          const fresh = lease.snapshot;
          if (
            fresh.config !== published.config ||
            fresh.metadataSnapshot !== published.metadataSnapshot
          ) {
            return;
          }
          input.assertCurrent();
          assertActive?.();
          candidate = await withPreparedModelRuntimePluginGenerationScope(
            lease.pluginGeneration,
            () =>
              withPluginRuntimeGenerationScope(fresh, async () => {
                if (!hasStaticConfiguredTransport(fresh.config)) {
                  return undefined;
                }
                return await prepareEmbeddedRunTransport({
                  ...input,
                  refreshTransport: {
                    provider: initial.provider,
                    modelId: initial.modelId,
                    api: initialSnapshot.effectiveModel.api,
                    harnessId: initialSnapshot.agentHarness.id,
                    preparedModelProfile,
                    thinkingDecision: initialSnapshot,
                  },
                  preparedModelRuntime: fresh,
                  runParams: {
                    ...params,
                    config: fresh.config,
                    admittedRunContext,
                    preparedRunAdmission: undefined,
                    resolvedModelSelection: {
                      provider: initial.provider,
                      modelId: initial.modelId,
                    },
                    agentHarnessRuntimeOverride: initialSnapshot.agentHarness.id,
                  },
                  markStartupStage: () => {},
                  notifyExecutionPhase: () => {},
                });
              }),
          );
          input.assertCurrent();
          assertActive?.();
          if (!candidate) {
            return;
          }
          const next = candidate.snapshot();
          if (
            getPreparedModelRuntimeSnapshot(ownerInput) !== published ||
            next.lastProfileId ||
            next.runtimeAuthState ||
            (next.activePreparedAuthPlan.credentialSource?.kind === "none" &&
              candidate.getApiKeyInfo()?.apiKey !== CUSTOM_LOCAL_AUTH_MARKER) ||
            getModelProviderLocalService(next.effectiveModel) ||
            getModelProviderLocalServiceReconciler(next.effectiveModel)
          ) {
            return;
          }
          const nextModel: ProviderRuntimeModel = next.effectiveModel;
          // A transport-only refresh keeps the admitted model policy. Only
          // a renewal on the same endpoint may keep its negotiated retry.
          if (nextModel.baseUrl === current.effectiveModel.baseUrl) {
            candidate.setThinkLevel(current.thinkLevel);
          }
          transportModel = inheritModelProviderRequestRouteFacts(
            nextModel,
            attachModelProviderRequestTransport(
              {
                ...initialSnapshot.effectiveModel,
                baseUrl: nextModel.baseUrl,
                headers: nextModel.headers,
                authHeader: nextModel.authHeader,
                requestTimeoutMs: nextModel.requestTimeoutMs,
              },
              getModelProviderRequestTransport(nextModel) ?? {},
            ),
          );
          transport.stopRuntimeAuthRefreshTimer();
          transport = candidate;
          transportConfig = fresh.config;
          publication = fresh;
          leases.push(lease);
        } catch (error) {
          input.assertCurrent();
          assertActive?.();
          log.warn(`connection retry transport refresh failed: ${String(error)}`);
        } finally {
          if (candidate !== transport) {
            candidate?.stopRuntimeAuthRefreshTimer();
            if (lease) {
              await disposeLease(lease);
            }
          }
        }
      },
      stopRuntimeAuthRefreshTimer: () => transport.stopRuntimeAuthRefreshTimer(),
      releaseTransport,
    };
  } catch (error) {
    await releaseTransport();
    throw error;
  }
}

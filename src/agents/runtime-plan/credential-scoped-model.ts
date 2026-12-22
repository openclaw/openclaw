import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { shouldPreferProviderRuntimeResolvedModel } from "../../plugins/provider-runtime.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import {
  resolveProviderModelMaterializationAuthMode,
  type ProviderModelRouteMaterializationAuthMode,
} from "../provider-model-route-auth.js";
import { materializePreparedRuntimeModel, type RuntimeRouteModel } from "./materialize-model.js";
import { agentRuntimeAuthPlanMatchesTarget } from "./prepare-auth.js";
import type { PreparedAgentRuntimeAuthAttempt, AgentRuntimeAuthPlan } from "./types.js";

export function providerUsesCredentialScopedModelMetadata(params: {
  provider: string;
  modelId: string;
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return shouldPreferProviderRuntimeResolvedModel({
    provider: params.provider,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
    context: {
      config: params.config,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      provider: params.provider,
      modelId: params.modelId,
    },
  });
}

export function resolveReusableRuntimeModelAuth(params: {
  plan?: AgentRuntimeAuthPlan;
  provider: string;
  modelId: string;
  authProfileId?: string;
}): {
  plan?: AgentRuntimeAuthPlan;
  authProfileId?: string;
  modelAuth:
    | { authProfileId: string }
    | { authProfileMode: ProviderModelRouteMaterializationAuthMode }
    | undefined;
} {
  const plan =
    params.plan &&
    agentRuntimeAuthPlanMatchesTarget(params.plan, {
      provider: params.provider,
      modelId: params.modelId,
    })
      ? params.plan
      : undefined;
  const authProfileId = params.authProfileId ?? plan?.forwardedAuthProfileId;
  const authProfileMode = resolveProviderModelMaterializationAuthMode(plan?.selectedAuthMode);
  const modelAuth =
    authProfileId !== undefined
      ? { authProfileId }
      : authProfileMode !== undefined
        ? { authProfileMode }
        : undefined;
  return { plan, authProfileId, modelAuth };
}

export function shouldForceDirectAuthFallbackModelResolve(params: {
  attempt: PreparedAgentRuntimeAuthAttempt;
  priorProfileAttempted: boolean;
}): boolean {
  return params.attempt.kind === "direct" && params.priorProfileAttempted;
}

function shouldForceCredentialScopedModelResolve(
  plan: Pick<AgentRuntimeAuthPlan, "forwardedAuthProfileId" | "selectedAuthMode">,
  requestedProfileId?: string,
  providerUsesProfileScopedModelMetadata = false,
): boolean {
  return Boolean(
    plan.forwardedAuthProfileId ||
    requestedProfileId ||
    (providerUsesProfileScopedModelMetadata && plan.selectedAuthMode),
  );
}

export function resolveCredentialScopedAuthAttemptModelDecision(params: {
  attempt: PreparedAgentRuntimeAuthAttempt;
  priorProfileAttempted: boolean;
  requestedProfileId?: string;
  providerUsesProfileScopedModelMetadata: boolean;
}) {
  const forceResolve = shouldForceDirectAuthFallbackModelResolve(params);
  const shouldMaterialize =
    Boolean(params.attempt.plan.modelRoute) ||
    shouldForceCredentialScopedModelResolve(
      params.attempt.plan,
      params.requestedProfileId,
      params.providerUsesProfileScopedModelMetadata,
    ) ||
    forceResolve;
  return {
    forceResolve,
    shouldMaterialize,
    authRequirement:
      params.attempt.plan.modelRoute?.authRequirement ??
      (shouldMaterialize && params.providerUsesProfileScopedModelMetadata
        ? (resolveProviderModelAuthPolicy({
            provider: params.attempt.plan.providerForAuth,
            mode: params.attempt.plan.selectedAuthMode,
            authFlow: params.attempt.plan.selectedAuthFlow,
          }).authRequirement ?? undefined)
        : undefined),
  };
}

export function hasPreparedAuthAttemptModelMetadata(params: {
  attempts: readonly PreparedAgentRuntimeAuthAttempt[];
  providerUsesProfileScopedModelMetadata: boolean;
}): boolean {
  return params.attempts.some(
    (attempt) =>
      (params.providerUsesProfileScopedModelMetadata &&
        (attempt.kind === "profile" || Boolean(attempt.plan.forwardedAuthProfileId))) ||
      Boolean(attempt.plan.modelRoute) ||
      attempt.allowAuthProfileFallback !== undefined,
  );
}

const ROUTE_MODEL_MEMO_MAX_ENTRIES = 64;

export function createPreparedRuntimeModelMaterializer<Model extends RuntimeRouteModel>(params: {
  provider: string;
  modelId: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  metadataSnapshot?: PluginMetadataSnapshot;
  getModel(): Model;
  nativeModelOwned: boolean;
  requestedProfileId?: string;
  providerUsesProfileScopedModelMetadata: boolean;
  providerOwnsDynamicModelRefresh?: boolean;
  generationRouteModelMemo?: Map<string, Promise<Model>>;
  resolveModel: Parameters<typeof materializePreparedRuntimeModel<Model>>[0]["resolveModel"];
}) {
  const materializedRouteModels = new WeakMap<AgentRuntimeAuthPlan, Promise<Model>>();
  const materializeUncached = async (
    plan: AgentRuntimeAuthPlan,
    forceResolve = false,
  ): Promise<Model> => {
    const model = params.getModel();
    if (params.nativeModelOwned) {
      return model;
    }
    return (
      (await materializePreparedRuntimeModel({
        plan,
        provider: params.provider,
        modelId: params.modelId,
        config: params.config,
        workspaceDir: params.workspaceDir,
        metadataSnapshot: params.metadataSnapshot,
        model,
        forceResolve:
          forceResolve ||
          shouldForceCredentialScopedModelResolve(
            plan,
            params.requestedProfileId,
            params.providerUsesProfileScopedModelMetadata,
          ),
        resolveModel: (request) => params.resolveModel(request),
      })) ?? model
    );
  };
  const materialize = (plan: AgentRuntimeAuthPlan): Promise<Model> => {
    const willResolve = shouldForceCredentialScopedModelResolve(
      plan,
      params.requestedProfileId,
      params.providerUsesProfileScopedModelMetadata,
    );
    const memo =
      params.nativeModelOwned || !willResolve || params.providerOwnsDynamicModelRefresh
        ? undefined
        : params.generationRouteModelMemo;
    if (!plan.modelRoute && !memo) {
      return materializeUncached(plan);
    }
    if (plan.modelRoute) {
      const cached = materializedRouteModels.get(plan);
      if (cached) {
        return cached;
      }
    }
    const route = memo ? plan.modelRoute : undefined;
    const materialized = memo
      ? getOrCreatePromise(
          memo,
          JSON.stringify([
            params.provider,
            params.modelId,
            plan.forwardedAuthProfileId ?? "",
            plan.selectedAuthMode ?? "",
            plan.selectedAuthFlow ?? "",
            route?.api ?? "",
            route?.baseUrl ?? "",
            route?.authRequirement ?? "",
            params.requestedProfileId?.trim() ?? "",
            params.providerUsesProfileScopedModelMetadata,
          ]),
          () => {
            pruneMapToMaxSize(memo, ROUTE_MODEL_MEMO_MAX_ENTRIES - 1);
            return materializeUncached(plan);
          },
          { cacheRejections: false },
        )
      : materializeUncached(plan);
    if (plan.modelRoute) {
      materializedRouteModels.set(plan, materialized);
    }
    return materialized;
  };
  return { materialize, materializeUncached };
}

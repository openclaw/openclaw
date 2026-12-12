import { isDeepStrictEqual } from "node:util";
import { supportsNativeOpenAIResponsesEndpoint } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { Model } from "../llm/types.js";
import type { ProviderModelRouteCandidate } from "../plugin-sdk/provider-model-types.js";
import type { AuthProfileCredential } from "./auth-profiles/types.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { getPreparedModelFullCatalogAuth } from "./prepared-model-runtime-auth.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { modelMatchesProviderModelRoute } from "./provider-model-route.js";

export function readAccountModelServiceTiers(
  snapshot: Pick<ModelCatalogSnapshot, "providerOutcomes" | "pendingProviders" | "refreshFailed">,
  provider: string,
  modelId: string,
  runtimeId: string,
  profileId: string | undefined,
  route: ProviderModelRouteCandidate,
) {
  if (
    route.requestTransportOverrides === "present" ||
    snapshot.refreshFailed ||
    snapshot.pendingProviders?.some(
      (pending) => normalizeProviderId(pending) === normalizeProviderId(provider),
    )
  ) {
    return undefined;
  }
  const outcome = snapshot.providerOutcomes?.find(
    (candidate) =>
      normalizeProviderId(candidate.provider) === normalizeProviderId(provider) &&
      candidate.profileId === profileId,
  );
  if (outcome?.status !== "ready") {
    return undefined;
  }
  const observation = outcome.modelServiceTiers?.find(
    (candidate) =>
      candidate.modelId === modelId &&
      candidate.runtimeId === runtimeId &&
      modelMatchesProviderModelRoute({
        provider,
        api: candidate.api,
        baseUrl: candidate.baseUrl,
        route,
      }),
  );
  return observation ? [...observation.serviceTiers] : undefined;
}

export function limitModelServiceTiers(
  modelTiers: readonly string[] | undefined,
  accountTiers: string[] | undefined,
) {
  return accountTiers && modelTiers
    ? accountTiers.filter((tier) => modelTiers.includes(tier))
    : (accountTiers ?? modelTiers);
}

export async function applyAccountModelServiceTiers(params: {
  model: Model;
  runtime:
    | Pick<
        PreparedModelRuntimeSnapshot,
        | "isCurrent"
        | "modelCatalog"
        | "capturedModelCatalog"
        | "readFullModelCatalog"
        | "accountCatalog"
      >
    | undefined;
  profileId: string | undefined;
  credential: AuthProfileCredential | undefined;
  route: ProviderModelRouteCandidate | undefined;
}): Promise<Model> {
  const { model, runtime, profileId, credential, route } = params;
  if (
    !runtime ||
    !route ||
    route.authRequirement !== "api-key" ||
    !supportsNativeOpenAIResponsesEndpoint(model) ||
    !modelMatchesProviderModelRoute({ ...model, route }) ||
    !runtime.isCurrent()
  ) {
    return model;
  }
  const privateCatalog =
    profileId && credential
      ? await runtime.accountCatalog?.acquire({
          profileId,
          credential,
          allowDiscovery: false,
          load: async () => [],
        })
      : undefined;
  if (!runtime.isCurrent() || privateCatalog?.isCurrent() === false) {
    return model;
  }
  const snapshot =
    runtime.capturedModelCatalog?.published ??
    runtime.readFullModelCatalog?.() ??
    runtime.modelCatalog;
  if (!snapshot && !privateCatalog?.hasPublishedCatalog) {
    return model;
  }
  if (
    profileId &&
    !privateCatalog?.hasPublishedCatalog &&
    (!snapshot ||
      !credential ||
      !isDeepStrictEqual(
        getPreparedModelFullCatalogAuth(snapshot)?.authStore.profiles[profileId],
        credential,
      ))
  ) {
    return model;
  }
  const account = readAccountModelServiceTiers(
    privateCatalog?.hasPublishedCatalog
      ? { providerOutcomes: privateCatalog.outcomes }
      : (snapshot ?? {}),
    model.provider,
    model.id,
    "openclaw",
    profileId,
    route,
  );
  if (!account) {
    return model;
  }
  const declared =
    model.compat && "supportedServiceTiers" in model.compat
      ? model.compat.supportedServiceTiers
      : undefined;
  return {
    ...model,
    compat: {
      ...model.compat,
      supportedServiceTiers: [...(limitModelServiceTiers(declared, account) ?? [])],
    },
  };
}

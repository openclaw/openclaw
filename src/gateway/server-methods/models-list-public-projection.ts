import { normalizeModelFamily } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asPositiveSafeInteger as resolvePositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import type {
  ModelCatalogProviderOutcome,
  ModelChoice,
  ModelsListResult,
} from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { ModelAuthAvailabilityEvaluation } from "../../agents/model-auth-availability.js";
import { isLocalBaseUrl } from "../../agents/model-catalog-route.js";
import {
  limitModelServiceTiers,
  readAccountModelServiceTiers,
} from "../../agents/model-catalog-service-tiers.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { supportsOpenAIResponsesFastMode } from "../../llm/providers/openai-fast-mode.js";
import type { ProviderCatalogOutcome } from "../../plugins/provider-catalog.types.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";

const pinnedAccountChoices = new WeakSet<ModelChoice>();

export function retainModelChoiceAccountPin(choice: ModelChoice, pinned: boolean): ModelChoice {
  if (pinned) {
    pinnedAccountChoices.add(choice);
  }
  return choice;
}

export function hasModelChoiceAccountPin(choice: ModelChoice): boolean {
  return pinnedAccountChoices.has(choice);
}

function resolveModelCatalogServiceTiers(params: {
  snapshot: ModelCatalogSnapshot;
  entry: Pick<ModelCatalogEntry, "provider" | "id">;
  evaluation: ModelAuthAvailabilityEvaluation;
  runtimeId?: string;
  modelServiceTiers?: readonly string[];
  isCurrent: () => boolean;
}): string[] | undefined {
  const { snapshot, entry, evaluation, runtimeId } = params;
  const route = evaluation.selectedRoute;
  const credential = evaluation.selectedCredential;
  if (
    !params.isCurrent() ||
    evaluation.availability !== true ||
    !credential ||
    credential.source === "harness" ||
    !route ||
    !runtimeId
  ) {
    return undefined;
  }
  const accountTiers = readAccountModelServiceTiers(
    snapshot,
    entry.provider,
    entry.id,
    runtimeId,
    credential.source === "profile" ? credential.profileId : undefined,
    route,
  );
  if (
    runtimeId === "openclaw" &&
    normalizeProviderId(entry.provider) === "openai" &&
    credential.requirement === "api-key" &&
    route.authRequirement === "api-key" &&
    route.api === "openai-responses" &&
    supportsOpenAIResponsesFastMode({ provider: "openai", ...route })
  ) {
    return [
      ...(limitModelServiceTiers(params.modelServiceTiers, accountTiers) ?? [
        "priority",
        "ultrafast",
      ]),
    ];
  }
  if (credential.source !== "profile") {
    return undefined;
  }
  if (
    runtimeId === "codex" &&
    normalizeProviderId(entry.provider) === "openai" &&
    credential.requirement === "api-key" &&
    route.authRequirement === "api-key" &&
    route.api === "openai-responses" &&
    supportsOpenAIResponsesFastMode({ provider: "openai", ...route })
  ) {
    const nativeTiers = readAccountModelServiceTiers(
      { ...snapshot, providerOutcomes: snapshot.nativeProviderOutcomes?.[runtimeId] },
      entry.provider,
      entry.id,
      runtimeId,
      credential.profileId,
      route,
    );
    const platformTiers = readAccountModelServiceTiers(
      snapshot,
      entry.provider,
      entry.id,
      "openclaw",
      credential.profileId,
      route,
    );
    return nativeTiers && platformTiers?.filter((tier) => nativeTiers.includes(tier));
  }
  return accountTiers;
}

export function projectModelServiceTiers(
  params: Parameters<typeof resolveModelCatalogServiceTiers>[0] & {
    config: OpenClawConfig;
    agentId?: string;
    pluginRegistry?: Pick<PluginRegistry, "agentHarnesses">;
  },
): string[] | undefined {
  const serviceTiers = resolveModelCatalogServiceTiers(params);
  if (serviceTiers === undefined) {
    return undefined;
  }
  const harness = params.pluginRegistry?.agentHarnesses.find(
    (registration) => registration.harness.id === params.runtimeId,
  )?.harness;
  if (!harness?.filterModelServiceTiers) {
    return serviceTiers;
  }
  const allowedTiers = new Set(
    harness.filterModelServiceTiers({
      config: params.config,
      agentId: params.agentId,
      provider: params.entry.provider,
      modelId: params.entry.id,
      serviceTiers,
    }),
  );
  return serviceTiers.filter((tier) => allowedTiers.has(tier));
}

export function buildPublicModelProjection(
  entry: ModelCatalogEntry,
  options: { includeDetails?: boolean } = {},
): ModelChoice {
  const contextWindow = resolvePositiveSafeInteger(entry.contextWindow);
  const contextTokens = resolvePositiveSafeInteger(entry.contextTokens);
  const family = normalizeModelFamily(entry.family);
  return {
    id: entry.id,
    name: entry.name,
    provider: entry.provider,
    ...(entry.alias ? { alias: entry.alias } : {}),
    ...(family ? { family } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    ...(entry.baseUrl ? { local: isLocalBaseUrl(entry.baseUrl) } : {}),
    ...(options.includeDetails && entry.input?.length ? { input: entry.input } : {}),
    ...(entry.contextWindows ? { contextWindows: entry.contextWindows } : {}),
    ...(entry.contextWindowDefault ? { contextWindowDefault: entry.contextWindowDefault } : {}),
    ...(typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {}),
    ...(typeof entry.compat?.supportsTools === "boolean"
      ? { supportsTools: entry.compat.supportsTools }
      : {}),
  };
}

export function projectModelCatalogRefreshStatus(params: {
  snapshot: ModelCatalogSnapshot;
  failedListingProviders?: ReadonlySet<string>;
  pendingProviders: readonly string[] | undefined;
  isVisibleProvider: (provider: string) => boolean;
}): Pick<ModelsListResult, "pendingProviders" | "refreshFailed" | "refreshFailures"> {
  const { snapshot, isVisibleProvider } = params;
  const pendingProviders = params.pendingProviders?.filter(isVisibleProvider);
  const failures = [...(snapshot.refreshFailures ?? [])];
  if (!snapshot.refreshFailed || failures.length) {
    for (const provider of params.failedListingProviders ?? []) {
      if (
        !failures.some(
          (failure) => failure.acquisition === "provider" && failure.provider === provider,
        )
      ) {
        failures.push({ acquisition: "provider", provider });
      }
    }
  }
  const refreshFailures = failures.map(({ acquisition, provider }) =>
    provider && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(provider) && isVisibleProvider(provider)
      ? { acquisition, provider }
      : { acquisition },
  );
  return {
    ...(pendingProviders?.length ? { pendingProviders } : {}),
    ...(snapshot.refreshFailed || params.failedListingProviders?.size
      ? { refreshFailed: true }
      : {}),
    ...(refreshFailures?.length ? { refreshFailures } : {}),
  };
}

export function projectProviderCatalogOutcomes(
  outcomes: readonly ProviderCatalogOutcome[] | undefined,
): ModelCatalogProviderOutcome[] | undefined {
  return outcomes?.map(({ provider, profileId, status, unlistedConfiguredModelIds }) => ({
    provider,
    ...(profileId ? { profileId } : {}),
    status,
    ...(status === "ready" && unlistedConfiguredModelIds?.length
      ? { unlistedConfiguredModelIds: [...unlistedConfiguredModelIds] }
      : {}),
  }));
}

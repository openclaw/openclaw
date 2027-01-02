import type { ModelProviderConfig } from "../config/types.js";
import type { ProviderCatalogOutcome, ProviderCatalogResult } from "./types.js";

function copyModelIds(value: readonly string[]): string[] {
  return [...new Set(value.map((id) => id.trim()).filter(Boolean))];
}

export function copyProviderCatalogOutcomes(
  result: { outcomes?: readonly ProviderCatalogOutcome[] } | null | undefined,
): ProviderCatalogOutcome[] {
  return (result?.outcomes ?? []).map((entry) => {
    const outcome: ProviderCatalogOutcome = {
      provider: entry.provider.trim(),
      status: entry.status,
    };
    if (entry.profileId) {
      outcome.profileId = entry.profileId.trim();
    }
    if (entry.rejectionScope) {
      outcome.rejectionScope = entry.rejectionScope;
    }
    if (entry.status === "ready") {
      if (entry.modelAccessPrograms) {
        outcome.modelAccessPrograms = entry.modelAccessPrograms.map((model) => ({
          ...model,
          cyber: [...model.cyber],
        }));
      }
      if (entry.modelServiceTiers) {
        outcome.modelServiceTiers = entry.modelServiceTiers.map((model) => ({
          modelId: model.modelId.trim(),
          runtimeId: model.runtimeId.trim(),
          api: model.api.trim(),
          baseUrl: model.baseUrl.trim(),
          serviceTiers: copyModelIds(model.serviceTiers),
        }));
      }
      const modelOrder = entry.modelOrder ? copyModelIds(entry.modelOrder) : [];
      if (modelOrder.length > 0) {
        outcome.modelOrder = modelOrder;
      }
      if (
        entry.listedModelIds &&
        (entry.listingScope !== "discovery-only" || Number.isFinite(entry.listingValidUntil))
      ) {
        outcome.listedModelIds = copyModelIds(entry.listedModelIds);
        if (Number.isFinite(entry.listingValidUntil)) {
          outcome.listingValidUntil = entry.listingValidUntil;
        }
      }
      if (entry.modelIdCatalog) {
        outcome.modelIdCatalog = {
          baseUrl: entry.modelIdCatalog.baseUrl,
          modelIds: copyModelIds(entry.modelIdCatalog.modelIds),
        };
        const exclusions = entry.modelIdCatalog.chatExclusions;
        if (exclusions) {
          outcome.modelIdCatalog.chatExclusions = {
            requestScope: exclusions.requestScope,
            modelIds: copyModelIds(exclusions.modelIds),
          };
        }
        if (entry.modelIdCatalog.aliases) {
          outcome.modelIdCatalog.aliases = copyModelIds(entry.modelIdCatalog.aliases);
        }
      }
    }
    return outcome;
  });
}

export function readProviderCatalogResultEntries(params: {
  providerId: string;
  aliases?: readonly string[];
  result: ProviderCatalogResult;
}): Array<[string, ModelProviderConfig]> {
  const result = params.result;
  if (!result) {
    return [];
  }
  return "provider" in result
    ? [params.providerId, ...(params.aliases ?? [])].map((id) => [id, result.provider])
    : Object.entries(result.providers);
}

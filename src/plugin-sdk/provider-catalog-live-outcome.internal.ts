import { resolveProviderCatalogFailure } from "../plugins/provider-catalog-outcome.js";
import type { ProviderCatalogResult } from "../plugins/types.js";

export class LiveModelCatalogHttpError extends Error {
  readonly status: number;

  constructor(providerId: string, status: number) {
    super(`${providerId} model discovery failed: HTTP ${status}`);
    this.name = "LiveModelCatalogHttpError";
    this.status = status;
  }
}

export async function runLiveProviderCatalog(params: {
  providerId: string;
  profileId?: string;
  run: () => Promise<ProviderCatalogResult>;
}): Promise<ProviderCatalogResult> {
  const identity = {
    provider: params.providerId,
    ...(params.profileId ? { profileId: params.profileId } : {}),
  };
  try {
    const result = await params.run();
    if (
      !result ||
      result.outcomes?.some(
        (outcome) =>
          outcome.provider === identity.provider && outcome.profileId === params.profileId,
      )
    ) {
      return result;
    }
    return { ...result, outcomes: [...(result.outcomes ?? []), { ...identity, status: "ready" }] };
  } catch (error) {
    const outcome = resolveProviderCatalogFailure(
      identity,
      error instanceof LiveModelCatalogHttpError ? error.status : undefined,
    );
    return { providers: {}, outcomes: [outcome] };
  }
}

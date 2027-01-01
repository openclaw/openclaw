import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

export type ProviderCatalogOutcome = {
  provider: string;
  profileId?: string;
  rejectionScope?: "catalog";
  status: "ready" | "auth-rejected" | "unavailable";
  modelAudioInput?: { api: string; baseUrl: string; byModel: Readonly<Record<string, boolean>> };
  modelAccessPrograms?: readonly {
    modelId: string;
    runtimeId: string;
    api?: string;
    baseUrl?: string;
    cyber: readonly CyberAccessProgram[];
  }[];
  modelServiceTiers?: readonly {
    modelId: string;
    runtimeId: string;
    api: string;
    baseUrl: string;
    serviceTiers: readonly string[];
  }[];
  modelOrder?: readonly string[];
  listedModelIds?: readonly string[];
  modelIdCatalog?: {
    baseUrl: string;
    modelIds: readonly string[];
    aliases?: readonly string[];
    /** A listed model may have explicitly failed the provider's chat capability check. */
    chatExclusions?: { requestScope: string; modelIds: readonly string[] };
  };
  unlistedConfiguredModelIds?: readonly string[];
};

export function resolveProviderCatalogFailure(
  identity: Pick<ProviderCatalogOutcome, "provider" | "profileId">,
  httpStatus?: number,
): ProviderCatalogOutcome {
  return httpStatus === 401 || httpStatus === 403
    ? { ...identity, status: "auth-rejected", rejectionScope: "catalog" }
    : { ...identity, status: "unavailable" };
}

export function readListedModelIds(outcome: ProviderCatalogOutcome): readonly string[] | undefined {
  return outcome.status === "ready"
    ? (outcome.listedModelIds ?? outcome.modelIdCatalog?.modelIds)
    : undefined;
}

export function isModelInCredentialListing(
  outcomes: readonly ProviderCatalogOutcome[] | undefined,
  ref: { provider: string; modelId: string; profileId?: string },
): boolean {
  const provider = normalizeProviderId(ref.provider);
  return (outcomes ?? []).some(
    (outcome) =>
      outcome.profileId === ref.profileId &&
      normalizeProviderId(outcome.provider) === provider &&
      readListedModelIds(outcome)?.includes(ref.modelId),
  );
}

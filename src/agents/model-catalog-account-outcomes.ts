import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog-outcome.js";

const normalizedListings = new WeakMap<readonly string[], ReadonlySet<string>>();

function indexListing(ids: readonly string[]): ReadonlySet<string> {
  const existing = normalizedListings.get(ids);
  if (existing) {
    return existing;
  }
  const indexed = new Set<string>();
  for (const id of ids) {
    indexed.add(normalizeLowercaseStringOrEmpty(id));
  }
  normalizedListings.set(ids, indexed);
  return indexed;
}

export function retainFailedAudioScope(
  outcome: ProviderCatalogOutcome,
  previous: readonly ProviderCatalogOutcome[] | undefined,
): ProviderCatalogOutcome {
  if (outcome.status === "ready" || outcome.modelAudioInput) {
    return outcome;
  }
  const scope = previous?.find(
    (prior) =>
      prior.provider === outcome.provider &&
      (outcome.profileId === undefined || prior.profileId === outcome.profileId) &&
      prior.modelAudioInput,
  )?.modelAudioInput;
  return scope ? { ...outcome, modelAudioInput: { ...scope, byModel: {} } } : outcome;
}

export function createAccountCatalogOutcomes(initial: readonly ProviderCatalogOutcome[] = []) {
  const outcomes = [...initial];
  const accountListings = new Map<string, ReadonlySet<string>[]>();
  const keyOf = (provider: string, profileId: string | undefined) =>
    JSON.stringify([provider, profileId]);
  return {
    outcomes,
    accountListsModel: (provider: string, profileId: string | undefined, modelId: string) => {
      const key = keyOf(provider, profileId);
      let listings = accountListings.get(key);
      if (!listings) {
        listings = [];
        for (const outcome of outcomes) {
          if (
            outcome.status === "ready" &&
            outcome.listedModelIds &&
            outcome.profileId === profileId &&
            normalizeProviderId(outcome.provider) === provider
          ) {
            listings.push(indexListing(outcome.listedModelIds));
          }
        }
        accountListings.set(key, listings);
      }
      return listings.length ? listings.some((ids) => ids.has(modelId)) : undefined;
    },
    replace(provider: string, profileId: string, next: readonly ProviderCatalogOutcome[]): boolean {
      const matches = (outcome: ProviderCatalogOutcome) =>
        normalizeProviderId(outcome.provider) === provider && outcome.profileId === profileId;
      const previous = outcomes.filter(matches);
      if (previous.length === next.length && previous.every((outcome, i) => outcome === next[i])) {
        return false;
      }
      outcomes.splice(
        0,
        outcomes.length,
        ...outcomes.filter((outcome) => !matches(outcome)),
        ...next.map((outcome) => retainFailedAudioScope(outcome, previous)),
      );
      accountListings.delete(keyOf(provider, profileId));
      return true;
    },
  };
}

import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog-outcome.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.types.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";

const normalizedListings = new WeakMap<readonly string[], ReadonlySet<string>>();

export function createPickerListingPolicy(metadata: PluginMetadataSnapshot) {
  const required = new Map<string, Set<string>>();
  for (const plugin of metadata.plugins) {
    const ids = plugin.modelSupport?.discoveryOnlyModelIds;
    if (ids?.length) {
      for (const provider of plugin.providers ?? []) {
        required.set(
          normalizeProviderId(provider),
          new Set(ids.map((id) => normalizeLowercaseStringOrEmpty(id))),
        );
      }
    }
  }
  return (
    entry: Pick<ModelCatalogEntry, "provider" | "id">,
    snapshot?: ModelCatalogSnapshot,
    evaluation?: ModelAuthAvailabilityEvaluation,
    outcomes = snapshot?.providerOutcomes,
  ): { listingValidUntil?: number } | undefined => {
    const provider = normalizeProviderId(entry.provider);
    const id = normalizeLowercaseStringOrEmpty(entry.id);
    if (!required.get(provider)?.has(id)) {
      return {};
    }
    if (
      !snapshot ||
      evaluation?.availability !== true ||
      snapshot.pendingProviders?.some((p) => normalizeProviderId(p) === provider) ||
      (snapshot.refreshFailed && !snapshot.refreshFailures?.length) ||
      snapshot.refreshFailures?.some(
        (failure) =>
          failure.acquisition === "provider" &&
          (!failure.provider || normalizeProviderId(failure.provider) === provider),
      )
    ) {
      return undefined;
    }
    const listing = outcomes?.find(
      (outcome) =>
        outcome.status === "ready" &&
        normalizeProviderId(outcome.provider) === provider &&
        outcome.profileId === evaluation.selectedProfileId &&
        (outcome.listingValidUntil ?? 0) > Date.now() &&
        outcome.listedModelIds &&
        accountListingIncludesModel(outcome.listedModelIds, entry.id),
    );
    return listing ? { listingValidUntil: listing.listingValidUntil } : undefined;
  };
}

export function accountListingIncludesModel(ids: readonly string[], modelId: string): boolean {
  return indexListing(ids).has(normalizeLowercaseStringOrEmpty(modelId));
}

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

import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type ObservedProviderAuthResolution = {
  provider: string;
  source: string;
  profileId?: string;
};

type ObservedAuthResolutionSlot = {
  latest?: ObservedProviderAuthResolution;
};

const observedProviderAuthResolution = resolveGlobalSingleton(
  Symbol.for("openclaw.observedProviderAuthResolution"),
  () => new AsyncLocalStorage<ObservedAuthResolutionSlot>(),
);

export async function withObservedProviderAuthResolution<T>(
  fn: () => Promise<T>,
  onError: (
    error: unknown,
    observed: ObservedProviderAuthResolution | undefined,
  ) => Promise<unknown>,
): Promise<T> {
  const slot: ObservedAuthResolutionSlot = {};
  return await observedProviderAuthResolution.run(slot, async () => {
    try {
      return await fn();
    } catch (error) {
      throw await onError(error, slot.latest);
    }
  });
}

export function recordObservedProviderAuthResolution(
  resolution: ObservedProviderAuthResolution,
): void {
  const slot = observedProviderAuthResolution.getStore();
  if (!slot) {
    return;
  }
  const provider = normalizeProviderId(resolution.provider);
  const source = resolution.source.trim();
  if (!provider || !source) {
    return;
  }
  const profileId =
    resolution.profileId?.trim() ||
    (source.startsWith("profile:") ? source.slice("profile:".length).trim() : undefined) ||
    undefined;
  slot.latest = { provider, source, ...(profileId ? { profileId } : {}) };
}

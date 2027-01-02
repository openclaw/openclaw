import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  recordModelServingContextLimit,
  type ModelServingContextLimit,
  type ProviderModelObservations,
} from "../agents/model-serving-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type CatalogExpiryCapture = {
  providers: Map<string, number>;
  modelObservations: Map<string, ProviderModelObservations>;
  observed?: ProviderModelObservations;
  refresh?: { seen: Set<string>; retained: Set<string>; providerIds?: readonly string[] };
  expiresAt?: number;
  discoveryBudget?: {
    timeoutMs: number | null;
    deadlineMs: number;
    inheritedDeadlineMs?: number;
    providerTimeouts?: Readonly<Record<string, number>>;
  };
};

const capture = resolveGlobalSingleton(
  Symbol.for("openclaw.providerCatalogExpiryCapture"),
  () => new AsyncLocalStorage<CatalogExpiryCapture>(),
);

export async function withProviderCatalogDiscoveryBudget<T>(
  timeoutMs: number | null,
  load: () => Promise<T>,
  providerTimeouts?: Readonly<Record<string, number>>,
): Promise<T> {
  const parent = capture.getStore();
  const localDeadlineMs = timeoutMs === null ? Infinity : performance.now() + timeoutMs;
  const parentDeadlineMs = parent?.discoveryBudget?.deadlineMs ?? Infinity;
  const current: CatalogExpiryCapture = {
    ...(parent ?? {
      providers: new Map(),
      modelObservations: new Map(),
    }),
    discoveryBudget: {
      providerTimeouts: providerTimeouts ?? parent?.discoveryBudget?.providerTimeouts,
      timeoutMs:
        timeoutMs === null
          ? (parent?.discoveryBudget?.timeoutMs ?? null)
          : Math.min(timeoutMs, parent?.discoveryBudget?.timeoutMs ?? Infinity),
      deadlineMs: Math.min(localDeadlineMs, parentDeadlineMs),
      inheritedDeadlineMs: parentDeadlineMs <= localDeadlineMs ? parentDeadlineMs : undefined,
    },
  };
  const value = await capture.run(current, load);
  if (parent && current.expiresAt !== undefined) {
    parent.expiresAt = Math.min(parent.expiresAt ?? Infinity, current.expiresAt);
  }
  return value;
}

export function getProviderCatalogDiscoveryBudget() {
  return capture.getStore()?.discoveryBudget;
}

export function resolveProviderCatalogDiscoveryTimeoutMs(providerId: string, timeoutMs?: number) {
  if (timeoutMs === 0) {
    return 0;
  }
  const budget = getProviderCatalogDiscoveryBudget();
  return (
    budget?.providerTimeouts?.[normalizeProviderId(providerId)] ??
    timeoutMs ??
    budget?.timeoutMs ??
    5_000
  );
}

export async function captureProviderCatalogExpiries<T>(
  load: () => Promise<T>,
  options: {
    refresh?: boolean;
    providerIds?: readonly string[];
    normalizeProvider?: (provider: string) => string;
  } = {},
) {
  const providers = new Map<string, number>();
  const refresh = options.refresh
    ? {
        seen: new Set<string>(),
        retained: new Set<string>(),
        providerIds: options.providerIds,
      }
    : options.refresh === false
      ? undefined
      : capture.getStore()?.refresh;
  const modelObservations = new Map<string, ProviderModelObservations>();
  const value = await capture.run(
    {
      providers,
      refresh:
        refresh?.providerIds && options.normalizeProvider
          ? { ...refresh, providerIds: refresh.providerIds.map(options.normalizeProvider) }
          : refresh,
      modelObservations,
      discoveryBudget: capture.getStore()?.discoveryBudget,
    },
    load,
  );
  return {
    value,
    providerExpiries: providers,
    modelObservations,
    refreshedResponseKeys: refresh?.retained,
  };
}

export async function withProviderCatalogExpiry<T>(
  load: () => Promise<T>,
  providerIds: (value: T) => string[],
): Promise<T> {
  const parent = capture.getStore();
  if (!parent) {
    return load();
  }
  const current: CatalogExpiryCapture = {
    providers: parent.providers,
    modelObservations: parent.modelObservations,
    observed: { servingLimits: [] },
    refresh: parent.refresh,
    discoveryBudget: parent.discoveryBudget,
  };
  const value = await capture.run(current, load);
  for (const provider of providerIds(value)) {
    if (current.expiresAt !== undefined) {
      const previous = parent.providers.get(provider);
      parent.providers.set(provider, Math.min(previous ?? Infinity, current.expiresAt));
    }
    const { observed } = current;
    if (observed && (observed.servingLimits.length || observed.sizes)) {
      parent.modelObservations.set(provider, observed);
    }
  }
  return value;
}

export function capturedServingLimits(provider: string) {
  return capture.getStore()?.modelObservations.get(provider)?.servingLimits;
}

export function recordLiveModelSizes(sizes: NonNullable<ProviderModelObservations["sizes"]>) {
  const observed = capture.getStore()?.observed;
  if (observed) {
    observed.sizes = sizes;
  }
}

export function getProviderCatalogRefresh(): { providerIds?: readonly string[] } | undefined {
  return capture.getStore()?.refresh;
}

export function consumeLiveCatalogRefresh(key: string): boolean {
  const keys = capture.getStore()?.refresh?.seen;
  if (!keys || keys.has(key)) {
    return false;
  }
  keys.add(key);
  return true;
}

export function recordLiveServingContextLimit(
  limit: ModelServingContextLimit,
  provider?: string,
): void {
  if (provider === undefined) {
    capture.getStore()?.observed?.servingLimits.push(limit);
    return;
  }
  recordModelServingContextLimit(limit, provider);
}

export function recordLiveCatalogExpiry(expiresAt: number, key?: string): void {
  const current = capture.getStore();
  if (current) {
    current.expiresAt = Math.min(current.expiresAt ?? Infinity, expiresAt);
    if (key !== undefined) {
      current.refresh?.retained.add(key);
    }
  }
}

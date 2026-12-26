import { isDeepStrictEqual } from "node:util";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import type {
  PreparedModelCatalogAcquisitionKind,
  PreparedModelCatalogAttempt,
  PreparedModelRuntimeOwner,
} from "./prepared-model-runtime.types.js";

const log = createSubsystemLogger("agents/prepared-model-runtime");

type PreparedModelRuntimePublicationEvent =
  | { phase: "invalidated"; modelFactsChanged?: false; replacement?: Promise<void> }
  | { phase: "published"; modelFactsChanged?: false }
  | { phase: "failed"; error: Error }
  | { phase: "catalog-status"; modelFactsChanged: false }
  | { phase: "catalog-observation"; modelFactsChanged: false; agentId?: string }
  | {
      phase: "catalog-published";
      modelFactsChanged?: boolean;
      refreshStatusChanged?: boolean;
    }
  | { phase: "catalog-failed"; modelFactsChanged?: boolean };

type CatalogPublication = {
  catalog: ModelCatalogSnapshot | undefined;
};
type CatalogPublicationChange = {
  previous: CatalogPublication;
  current: CatalogPublication;
  staticCatalog: ModelCatalogSnapshot;
  readinessChanged?: boolean;
};

export function notifyPreparedModelCatalogPublication(
  change: CatalogPublicationChange | undefined,
  refreshStatusChanged = false,
): void {
  notifyPreparedModelRuntimePublication({
    phase: "catalog-published",
    modelFactsChanged:
      change !== undefined &&
      (change.readinessChanged === true ||
        (change.previous.catalog ?? change.staticCatalog) !==
          (change.current.catalog ?? change.staticCatalog)),
    ...(refreshStatusChanged ? { refreshStatusChanged: true } : {}),
  });
}

const publicationListeners = new Set<(event: PreparedModelRuntimePublicationEvent) => void>();
let modelFactsRevision = 0;
const fastModeSupportRevisions = new Map<string, number>();

export const getPreparedModelFactsRevision = () => modelFactsRevision;
export const getFastModeSupportRevision = (pluginIds: readonly string[]) =>
  pluginIds.reduce((sum, pluginId) => sum + (fastModeSupportRevisions.get(pluginId) ?? 0), 0);

export function notifyFastModeSupportChanged(pluginId: string): void {
  fastModeSupportRevisions.set(pluginId, (fastModeSupportRevisions.get(pluginId) ?? 0) + 1);
  notifyPreparedModelRuntimePublication({ phase: "catalog-observation", modelFactsChanged: false });
}

type PendingCatalogProviders = Partial<
  Record<PreparedModelCatalogAcquisitionKind | "replay", readonly string[]>
>;

function createPendingProvidersReader(pending: PendingCatalogProviders) {
  return () => {
    const { provider, native, replay } = pending;
    return provider?.length || native?.length || replay?.length
      ? [...new Set([...(provider ?? []), ...(native ?? []), ...(replay ?? [])])]
      : undefined;
  };
}

function withCatalogRefreshStatus(
  failed: PreparedModelCatalogAttempt["failedProviders"],
  readPendingProviders: () => readonly string[] | undefined,
  catalog: ModelCatalogSnapshot,
) {
  const nativeOutcomes = Object.values(catalog.nativeProviderOutcomes ?? {}).flat();
  const readRefreshFailures = (): ModelCatalogSnapshot["refreshFailures"] => {
    const failures = (["provider", "native"] as const).flatMap((acquisition) => {
      const providers = new Set(failed[acquisition]);
      const outcomes = acquisition === "native" ? nativeOutcomes : catalog.providerOutcomes;
      for (const outcome of outcomes ?? []) {
        if (outcome.status === "unavailable") {
          providers.add(outcome.provider);
        }
      }
      return [...providers].map((provider) =>
        provider === undefined ? { acquisition } : { acquisition, provider },
      );
    });
    return failures.length ? failures : undefined;
  };
  if (failed.native.size > 0 || nativeOutcomes.some((outcome) => outcome.status !== "ready")) {
    catalog.authoritative = false;
  }
  Object.defineProperty(catalog, "pendingProviders", {
    enumerable: true,
    configurable: true,
    get: readPendingProviders,
  });
  Object.defineProperty(catalog, "refreshFailures", {
    enumerable: true,
    configurable: true,
    get: readRefreshFailures,
  });
  Object.defineProperty(catalog, "refreshFailed", {
    enumerable: true,
    configurable: true,
    get: () => (readRefreshFailures()?.length ? true : undefined),
  });
  return catalog;
}

export function createCatalogAttemptReporter(
  owner: Pick<PreparedModelRuntimeOwner, "catalogAttempt">,
  source: PreparedModelCatalogAttempt["source"],
  isCurrent: () => boolean,
) {
  const attempt: PreparedModelCatalogAttempt =
    owner.catalogAttempt && isDeepStrictEqual(owner.catalogAttempt.source, source)
      ? owner.catalogAttempt
      : { source, failedProviders: { provider: new Set(), native: new Set() } };
  const pendingProviders: PendingCatalogProviders = {};
  const readPendingProviders = createPendingProvidersReader(pendingProviders);
  const failed = (
    error: unknown,
    providers?: readonly string[],
    kind: PreparedModelCatalogAcquisitionKind = "provider",
    publishedNativeCatalog?: ModelCatalogSnapshot,
  ) => {
    if (isCurrent() && !(error instanceof PreparedModelRuntimePublicationSupersededError)) {
      const pending = pendingProviders[kind];
      const scope = providers ?? pending ?? [];
      const failedScope = scope.length ? scope : [undefined];
      const readinessChanged =
        publishedNativeCatalog !== undefined && publishedNativeCatalog.authoritative !== false;
      if (
        pending === undefined &&
        !readinessChanged &&
        failedScope.every((provider) => attempt.failedProviders[kind].has(provider))
      ) {
        return;
      }
      for (const provider of failedScope) {
        attempt.failedProviders[kind].add(provider);
      }
      pendingProviders[kind] = undefined;
      owner.catalogAttempt = attempt;
      if (readinessChanged) {
        publishedNativeCatalog.authoritative = false;
      }
      notifyPreparedModelRuntimePublication({
        phase: "catalog-failed",
        modelFactsChanged: readinessChanged,
      });
    }
  };
  const failedProviderCount = () =>
    attempt.failedProviders.provider.size + attempt.failedProviders.native.size;
  return {
    setPending: (
      providers: readonly string[] | undefined,
      kind: keyof PendingCatalogProviders = "provider",
    ) => {
      const previous = readPendingProviders();
      pendingProviders[kind] = providers;
      owner.catalogAttempt = attempt;
      if (!isDeepStrictEqual(previous, readPendingProviders())) {
        if (kind === "replay" && !providers) {
          notifyPreparedModelCatalogPublication(undefined, true);
        } else {
          notifyPreparedModelRuntimePublication({
            phase: "catalog-status",
            modelFactsChanged: false,
          });
        }
      }
    },
    withRefreshStatus: withCatalogRefreshStatus.bind(
      undefined,
      attempt.failedProviders,
      readPendingProviders,
    ),
    published: (
      providers?: readonly string[],
      kind?: PreparedModelCatalogAcquisitionKind,
      publication?: () => CatalogPublicationChange,
    ) => {
      const previousFailureCount = failedProviderCount();
      const previouslyPending = readPendingProviders();
      const acquisitionKind = kind ?? "provider";
      const remaining = providers
        ? pendingProviders[acquisitionKind]?.filter((provider) => !providers.includes(provider))
        : undefined;
      pendingProviders[acquisitionKind] = remaining?.length ? remaining : undefined;
      if (providers) {
        for (const provider of providers) {
          attempt.failedProviders[acquisitionKind].delete(provider);
        }
      } else {
        attempt.failedProviders[acquisitionKind].clear();
      }
      owner.catalogAttempt = attempt;
      const change = publication?.();
      notifyPreparedModelCatalogPublication(
        change,
        !isDeepStrictEqual(previouslyPending, readPendingProviders()) ||
          previousFailureCount !== failedProviderCount(),
      );
    },
    failed,
  };
}

export function registerPreparedModelRuntimePublicationListener(
  listener: (event: PreparedModelRuntimePublicationEvent) => void,
): () => void {
  return registerListener(publicationListeners, listener);
}

export function notifyPreparedModelRuntimePublication(
  event: PreparedModelRuntimePublicationEvent,
): void {
  if (event.phase === "failed" || event.modelFactsChanged !== false) {
    modelFactsRevision++;
  }
  notifyListeners(publicationListeners, event, (error) => {
    log.warn(`prepared model runtime publication listener failed: ${String(error)}`);
  });
}

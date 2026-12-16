import pLimit from "p-limit";
import { withRemoteModelCatalogSnapshot } from "../model-catalog/remote-overlay.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createPreparedRuntimeAuthProfileUsageReader } from "./auth-profiles/runtime-snapshots.js";
import {
  augmentPreparedModelCatalogWithAgentHarness,
  isPreparedNativeModelCatalogReady,
} from "./harness/model-catalog.js";
import type { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { createPreparedModelCatalogWorker } from "./prepared-model-catalog-worker.js";
import {
  createPreparedModelCatalogUsageReader,
  getPreparedModelFullCatalogAuth,
  setPreparedModelFullCatalogAuth,
  type PreparedModelCatalogAuth,
} from "./prepared-model-runtime-auth.js";
import { getPreparedModelRuntimeBorrowedSnapshot } from "./prepared-model-runtime-generation-scope.js";
import { readCapturedPreparedModelRuntimeCatalog } from "./prepared-model-runtime.capture.js";
import {
  coversCatalogAcquisition,
  pendingNativeRefresh,
  type PendingCatalogAcquisition,
} from "./prepared-model-runtime.catalog-acquisition.js";
import {
  createNativeLoginRecheck,
  createPreparedAccountCatalogAccess,
  loadScopedModelCatalogAuth,
  replacePreparedModelCatalogAuth,
} from "./prepared-model-runtime.catalog-auth.js";
import type {
  PreparedModelCatalogCandidate,
  PreparedModelRuntimeCatalogAccess,
  PreparedModelRuntimeCatalogAccessParams,
} from "./prepared-model-runtime.catalog-contract.js";
import { createPreparedModelCatalogProjection } from "./prepared-model-runtime.catalog-projection.js";
import {
  filterPreparedProviderCatalog,
  mergePreparedModelCatalogInventory,
  mergePreparedNativeCatalog,
  prepareModelCatalogPublication,
  retainPreparedModelCatalogPublication,
  selectPreparedModelCatalogInventory,
} from "./prepared-model-runtime.catalog-publication.js";
import {
  createCatalogInventoryPublisher,
  listChangedPreparedCatalogProviders,
  preparedProviderCatalogCredentials,
  preparedProviderCatalogSource,
  prepareRetainedProviderCatalog,
} from "./prepared-model-runtime.catalog-source.js";
import {
  collectPreparedModelRuntimeProviderIds,
  customContextProviderIds,
} from "./prepared-model-runtime.configured.js";
import * as retry from "./prepared-model-runtime.discovery-retry.js";
import {
  assertPreparedModelRuntimeInputCurrent,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime.errors.js";
import { markPreparedModelCatalogFull } from "./prepared-model-runtime.full-catalog.js";
import { capturePreparedModelRuntimeLifetime } from "./prepared-model-runtime.lifecycle.js";
import { runWithPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import {
  createCatalogAttemptReporter,
  notifyPreparedModelCatalogPublication,
  notifyPreparedModelRuntimePublication,
} from "./prepared-model-runtime.publication-events.js";
import { preparedSyntheticAuthProviderScope } from "./prepared-model-runtime.synthetic-auth.js";
import type {
  PreparedModelCatalogInventory,
  PreparedModelCatalogRefreshOptions,
  PreparedNativeModelSelection,
} from "./prepared-model-runtime.types.js";

export const MAX_CONCURRENT_FULL_MODEL_CATALOG_BUILDS = 1;
const limitFullModelCatalogBuild = pLimit(MAX_CONCURRENT_FULL_MODEL_CATALOG_BUILDS);

export function createPersistentModelCatalogAccess(
  { seedInventory, ...params }: PreparedModelRuntimeCatalogAccessParams,
  normalizeProvider: ReturnType<typeof createPreparedModelCatalogProviderNormalizer>,
  eligibleProviders: readonly string[],
  initialAuth: PreparedModelCatalogAuth,
): PreparedModelRuntimeCatalogAccess {
  const custom = new Set(
    customContextProviderIds(
      params.agentFacts.input.config,
      params.pluginGeneration.pluginMetadataSnapshot,
    ),
  );
  const canRefreshInBackground = (id: string) => !custom.has(id);
  const accountCatalog = createPreparedAccountCatalogAccess(
    params.isCurrent,
    params.retirementSignal,
    params.agentFacts.input.config,
    () => {
      if (params.catalogOwner) {
        notifyPreparedModelRuntimePublication({
          phase: "catalog-observation",
          modelFactsChanged: false,
          agentId: params.catalogOwner.agentId,
        });
      }
    },
  );
  const readUsage = createPreparedRuntimeAuthProfileUsageReader(
    params.agentFacts.input.agentDir,
    params.agentFacts.input.inheritedAuthDir,
  );
  const readCurrentUsage = createPreparedModelCatalogUsageReader(params.isCurrent, readUsage);
  const setCatalogAuth = (catalog: ModelCatalogSnapshot, auth: PreparedModelCatalogAuth) =>
    setPreparedModelFullCatalogAuth(catalog, auth, readCurrentUsage);
  const projectInventory = createPreparedModelCatalogProjection({ ...params, normalizeProvider });
  const project = (...args: Parameters<typeof projectInventory>) =>
    attempt.withRefreshStatus(projectInventory(...args));
  const publishInventory = createCatalogInventoryPublisher(params.inventoryOwner);
  const {
    retainedInventory,
    retainedOAuthRefreshProviders,
    providerSources,
    unretainedProviders,
    inventoryKey,
    attemptKey,
    nativeSource,
    pluginFingerprint,
  } = prepareRetainedProviderCatalog(
    params,
    normalizeProvider,
    eligibleProviders,
    canRefreshInBackground,
    seedInventory,
  );
  const currentAuth = { ...initialAuth, oauthRefreshProviders: retainedOAuthRefreshProviders };
  const attempt = createCatalogAttemptReporter(
    params.inventoryOwner,
    { key: attemptKey, pluginFingerprint, credentials: params.agentFacts.credentials },
    params.isCurrent,
  );
  if (retainedInventory) {
    setCatalogAuth(retainedInventory.catalog, currentAuth);
  }
  const hasNativeCatalog = params.pluginGeneration.pluginRegistry?.agentHarnesses.some(
    ({ harness }) => typeof harness.loadModelCatalog === "function",
  );
  type Publication = PreparedModelCatalogCandidate & { catalog: ModelCatalogSnapshot | undefined };
  let published: Publication = {
    catalog: undefined,
    inventory: retainedInventory,
    configuredRuntimeModels: params.catalogFacts.configuredRuntimeModels,
    nativeCatalogAcquired: !hasNativeCatalog,
  };
  let pending: PendingCatalogAcquisition | undefined;
  type NativeAcquisition = {
    providers?: readonly string[];
    runtimes: Set<string>;
    settled: Set<string>;
    failures: Map<string, unknown>;
    pendingProviders: Set<string>;
    observers: Set<() => void>;
    catalog?: ModelCatalogSnapshot;
    promise: Promise<ModelCatalogSnapshot>;
  };
  const nativePending = new Set<NativeAcquisition>();
  const reportNativePending = () => {
    if (params.isCurrent()) {
      attempt.setPending(
        [
          ...new Set(
            [...nativePending].flatMap(({ pendingProviders }) => Array.from(pendingProviders)),
          ),
        ],
        "native",
      );
    }
  };
  const assertCurrent = () =>
    assertPreparedModelRuntimeInputCurrent(params.agentFacts.input, params.isCurrent);
  const worker = withRemoteModelCatalogSnapshot(params.pluginGeneration.remoteCatalog, () =>
    createPreparedModelCatalogWorker({
      pluginRegistry: params.pluginGeneration.pluginRegistry,
      agentFacts: {
        ...params.agentFacts,
        configuredRuntimeModels: params.catalogFacts.configuredRuntimeModels,
      },
      pluginMetadataSnapshot: params.pluginGeneration.pluginMetadataSnapshot,
      preferBuiltPluginArtifacts: params.pluginGeneration.preferBuiltPluginArtifacts,
      isCurrent: params.isCurrent,
      retirementSignal: params.retirementSignal,
    }),
  );
  const staticCatalog = project({ catalog: params.catalogFacts.modelCatalog });
  if (hasNativeCatalog) {
    staticCatalog.authoritative = false;
  }
  setCatalogAuth(staticCatalog, currentAuth);
  const preparePublication = (
    nextInventory: PreparedModelCatalogInventory,
    configuredRuntimeModels: Publication["configuredRuntimeModels"],
    acquiredNative: boolean,
  ): Publication => {
    const catalog = project(nextInventory, configuredRuntimeModels);
    setCatalogAuth(catalog, getPreparedModelFullCatalogAuth(nextInventory.catalog) ?? currentAuth);
    catalog.authoritative = acquiredNative && !catalog.refreshFailed && catalog.authoritative;
    if (
      acquiredNative &&
      eligibleProviders.every((provider) => nextInventory.providers.has(provider))
    ) {
      markPreparedModelCatalogFull(catalog);
    }
    return {
      catalog,
      inventory: nextInventory,
      configuredRuntimeModels,
      nativeCatalogAcquired: acquiredNative,
    };
  };
  if (retainedInventory) {
    published = preparePublication(
      retainedInventory,
      published.configuredRuntimeModels,
      published.nativeCatalogAcquired,
    );
  }
  const publishCatalog = (
    candidate: PreparedModelCatalogCandidate,
    source: "provider" | "native",
  ) => {
    assertCurrent();
    const previous = published;
    const wasAuthoritative = (previous.catalog ?? staticCatalog).authoritative !== false;
    let next: Publication = { ...candidate, catalog: previous.catalog };
    if (candidate.inventory) {
      const providers =
        source === "provider" ? candidate.inventory : (previous.inventory ?? candidate.inventory);
      const native =
        source === "native" ? candidate.inventory.catalog : previous.inventory?.catalog;
      const apiCatalog =
        source === "native" && !previous.inventory
          ? params.catalogFacts.modelCatalog
          : providers.catalog;
      const inventory = {
        ...providers,
        catalog: native ? mergePreparedNativeCatalog(native, apiCatalog) : apiCatalog,
      };
      setCatalogAuth(
        inventory.catalog,
        getPreparedModelFullCatalogAuth(candidate.inventory.catalog) ?? currentAuth,
      );
      next = preparePublication(
        inventory,
        source === "native" ? previous.configuredRuntimeModels : candidate.configuredRuntimeModels,
        source === "provider" ? previous.nativeCatalogAcquired : candidate.nativeCatalogAcquired,
      );
      assertCurrent();
    }
    published = {
      ...next,
      catalog: retainPreparedModelCatalogPublication(next.catalog, previous.catalog),
    };
    publishInventory(published.inventory);
    const authoritative = (published.catalog ?? staticCatalog).authoritative !== false;
    return {
      previous,
      current: published,
      staticCatalog,
      readinessChanged: wasAuthoritative !== authoritative,
    };
  };
  const acquireProviderCatalog = async (
    requestedProviderIds: readonly string[] | undefined,
    refresh: boolean,
    changedOnly: boolean,
    onFailure: (error: unknown, providers: readonly string[]) => void,
  ): Promise<PreparedModelCatalogCandidate> => {
    const providerIds = requestedProviderIds
      ? [...preparedSyntheticAuthProviderScope(requestedProviderIds)]
      : undefined;
    return limitFullModelCatalogBuild(async () => {
      assertCurrent();
      const providers = providerIds ?? eligibleProviders;
      let discoveryIds = providerIds;
      if (changedOnly && refresh && custom.size > 0) {
        const { input, credentials } = params.agentFacts;
        const live = collectPreparedModelRuntimeProviderIds(input.config, credentials, true, []);
        discoveryIds = (providerIds ?? [...new Set([...eligibleProviders, ...live])]).filter(
          canRefreshInBackground,
        );
      }
      const {
        modelCatalog: workerCatalog,
        configuredRuntimeModels,
        runtimeModels,
        providerExpiries,
      } = await worker.loadCatalog(discoveryIds, (error) => onFailure(error, providers), refresh);
      assertCurrent();
      const scope = new Set(
        (
          providerIds ?? [
            ...eligibleProviders,
            ...workerCatalog.entries.map((entry) => entry.provider),
            ...(workerCatalog.providerOutcomes ?? []).map((outcome) => outcome.provider),
          ]
        ).map(normalizeProvider),
      );
      const discoveredAuth = getPreparedModelFullCatalogAuth(workerCatalog);
      if (!discoveredAuth) {
        throw new Error("prepared model catalog worker omitted its auth generation");
      }
      const retained = published.inventory;
      const retainedCustom =
        retained && custom.size > 0 && (!refresh || changedOnly)
          ? selectPreparedModelCatalogInventory(
              retained,
              (id) => !canRefreshInBackground(normalizeProvider(id)),
            )
          : undefined;
      for (const id of retainedCustom?.providers.keys() ?? []) {
        scope.delete(id);
      }
      const partial = providerIds !== undefined || Boolean(retainedCustom?.providers.size);
      const retainedAuth =
        getPreparedModelFullCatalogAuth(published.catalog ?? staticCatalog) ?? currentAuth;
      const auth = providerIds
        ? replacePreparedModelCatalogAuth(retainedAuth, discoveredAuth, (provider) =>
            scope.has(normalizeProvider(provider)),
          )
        : discoveredAuth;
      const { legacyProviders, ...publication } = prepareModelCatalogPublication(
        partial
          ? filterPreparedProviderCatalog(workerCatalog, (provider) =>
              scope.has(normalizeProvider(provider)),
            )
          : workerCatalog,
        new Map([...runtimeModels].filter(([provider]) => scope.has(normalizeProvider(provider)))),
        retained,
        auth,
        normalizeProvider,
      );
      const completedProviders = new Map(
        [...scope].map((provider) => {
          const source =
            providerSources.get(provider) ??
            preparedProviderCatalogSource(
              params.agentFacts,
              params.pluginGeneration,
              provider,
              normalizeProvider,
              canRefreshInBackground,
            );
          providerSources.set(provider, source);
          const expiresAt = providerExpiries.get(provider);
          const failed = workerCatalog.providerOutcomes?.some(
            (outcome) =>
              normalizeProvider(outcome.provider) === provider && outcome.status !== "ready",
          );
          return [
            provider,
            {
              source,
              credentials: preparedProviderCatalogCredentials(
                params.agentFacts,
                provider,
                normalizeProvider,
              ),
              ...retry.discoveryDeadline(
                failed && canRefreshInBackground(provider),
                expiresAt,
                retained?.providers.get(provider),
              ),
              ...(legacyProviders.has(provider) ? { legacyAcquired: true } : {}),
            },
          ] as const;
        }),
      );
      const acquired = {
        ...publication,
        ...(!providerIds ? { fullProviderDiscovery: true as const } : {}),
        key: inventoryKey,
        pluginFingerprint,
        nativeSource,
        providers: completedProviders,
      };
      const inventory = partial
        ? mergePreparedModelCatalogInventory(
            providerIds ? retained : retainedCustom,
            acquired,
            scope,
            normalizeProvider,
          )
        : acquired;
      accountCatalog.reconcileAuth(discoveredAuth.authStore, (provider) =>
        scope.has(normalizeProvider(provider)),
      );
      setCatalogAuth(inventory.catalog, auth);
      return {
        inventory,
        configuredRuntimeModels,
        nativeCatalogAcquired: published.nativeCatalogAcquired,
      };
    });
  };

  const acquireNativeCatalog = (
    providerIds?: readonly string[],
    selection?: PreparedNativeModelSelection,
    refresh = false,
    requireProviderOwnership?: boolean,
  ): Promise<ModelCatalogSnapshot> => {
    const captured = selection
      ? getPreparedModelRuntimeBorrowedSnapshot(params.pluginGeneration)
      : undefined;
    const borrowed =
      captured?.loadNativeModelCatalog === loadNativeModelCatalog ? captured : undefined;
    const assertLifetime = capturePreparedModelRuntimeLifetime();
    const isObservationCurrent = () => {
      assertLifetime();
      return borrowed
        ? getPreparedModelRuntimeBorrowedSnapshot(params.pluginGeneration) === borrowed
        : params.isCurrent();
    };
    const input = borrowed
      ? { ...params.agentFacts.input, config: borrowed.config }
      : params.agentFacts.input;
    const capturedCatalog = borrowed
      ? (readCapturedPreparedModelRuntimeCatalog(borrowed) ?? borrowed.modelCatalog)
      : undefined;
    const readCatalog = () =>
      (!params.isCurrent() ? capturedCatalog : undefined) ?? published.catalog ?? staticCatalog;
    const assertObservationCurrent = () =>
      assertPreparedModelRuntimeInputCurrent(input, isObservationCurrent);
    const readReadyCatalog = (snapshot = readCatalog()) => {
      assertObservationCurrent();
      const ready =
        !refresh &&
        isPreparedNativeModelCatalogReady({
          input,
          pluginGeneration: params.pluginGeneration,
          snapshot,
          selection,
          catalogAcquired: published.nativeCatalogAcquired,
        });
      assertObservationCurrent();
      return ready ? snapshot : undefined;
    };
    const readyCatalog = readReadyCatalog();
    if (readyCatalog) {
      return Promise.resolve(readyCatalog);
    }
    const runtimes = new Set(
      selection
        ? [selection.runtime]
        : (params.pluginGeneration.pluginRegistry?.agentHarnesses ?? [])
            .filter(
              ({ harness }) =>
                harness.loadModelCatalog &&
                (!providerIds ||
                  !harness.modelCatalogProviderIds ||
                  harness.modelCatalogProviderIds.some((id) =>
                    providerIds.includes(normalizeProvider(id)),
                  )),
            )
            .map(({ harness }) => harness.id),
    );
    const waitForSelection = async (acquisition: NativeAcquisition) => {
      if (!selection) {
        return await acquisition.promise;
      }
      for (;;) {
        assertObservationCurrent();
        const catalog = acquisition.catalog ?? readCatalog();
        if (acquisition.failures.has(selection.runtime)) {
          throw acquisition.failures.get(selection.runtime);
        }
        if (readReadyCatalog(catalog) || acquisition.settled.has(selection.runtime)) {
          return catalog;
        }
        const changed = createDeferredCore();
        acquisition.observers.add(changed.resolve);
        try {
          const settled = await Promise.race([
            acquisition.promise.then((completedCatalog) => ({ catalog: completedCatalog })),
            changed.promise.then(() => undefined),
          ]);
          if (settled) {
            assertObservationCurrent();
            return settled.catalog;
          }
        } finally {
          acquisition.observers.delete(changed.resolve);
        }
      }
    };
    const covering = [...nativePending].find(
      (acquisition) =>
        [...runtimes].every((runtime) => acquisition.runtimes.has(runtime)) &&
        (!acquisition.providers || providerIds?.every((id) => acquisition.providers!.includes(id))),
    );
    if (!refresh && covering) {
      return waitForSelection(covering);
    }
    const previousNative = [...nativePending].filter((acquisition) =>
      [...runtimes].some((runtime) => acquisition.runtimes.has(runtime)),
    );
    const completion = createDeferredCore<ModelCatalogSnapshot>();
    void completion.promise.catch(() => undefined);
    const acquisition: NativeAcquisition = {
      providers: providerIds,
      runtimes,
      settled: new Set(),
      failures: new Map(),
      pendingProviders: new Set(),
      observers: new Set(),
      promise: completion.promise,
    };
    nativePending.add(acquisition);
    let failedProviders: readonly string[] | undefined;
    const promise = runWithPreparedPluginGeneration(params, async () => {
      await Promise.all(previousNative.map((previous) => previous.promise.catch(() => undefined)));
      const settledCatalog = readReadyCatalog();
      if (settledCatalog) {
        return settledCatalog;
      }
      reportNativePending();
      let discoveredProviders: string[] = [];
      let completed = false;
      const failures: Array<{ error: unknown; providers?: readonly string[] }> = [];
      const startupProviders = new Set(params.agentFacts.providerIds.map(normalizeProvider));
      const rawCatalog = await augmentPreparedModelCatalogWithAgentHarness({
        input,
        providerIds,
        nativeSelection: selection,
        requireProviderOwnership,
        snapshot: params.isCurrent()
          ? (published.inventory?.catalog ?? params.catalogFacts.modelCatalog)
          : readCatalog(),
        normalizeProvider,
        preparedSnapshot: readCatalog(),
        pluginRegistry: params.pluginGeneration.pluginRegistry,
        signal: borrowed ? undefined : params.retirementSignal,
        readSnapshot: () => {
          assertObservationCurrent();
          return params.isCurrent()
            ? (published.inventory?.catalog ?? params.catalogFacts.modelCatalog)
            : (acquisition.catalog ?? readCatalog());
        },
        onSnapshot: async (observedCatalog, runtime, settled, error) => {
          assertObservationCurrent();
          if (params.isCurrent()) {
            const latest = published;
            const inventory = {
              runtimeModels: new Map(),
              providers: new Map(),
              discoveryOrigins: [],
              ...latest.inventory,
              key: inventoryKey,
              pluginFingerprint,
              nativeSource,
              catalog: {
                ...observedCatalog,
                authoritative: (latest.inventory?.catalog ?? params.catalogFacts.modelCatalog)
                  .authoritative,
              },
            };
            setCatalogAuth(
              inventory.catalog,
              getPreparedModelFullCatalogAuth(latest.inventory?.catalog ?? staticCatalog) ??
                currentAuth,
            );
            notifyPreparedModelCatalogPublication(
              publishCatalog({ ...latest, inventory }, "native"),
            );
            acquisition.catalog = published.catalog ?? staticCatalog;
          } else {
            const catalog = projectInventory(
              {
                catalog: observedCatalog,
                discoveryOrigins: capturedCatalog?.acceptedDiscoveryOrigins ?? [],
              },
              params.catalogFacts.configuredRuntimeModels,
            );
            setCatalogAuth(
              catalog,
              getPreparedModelFullCatalogAuth(capturedCatalog ?? staticCatalog) ?? currentAuth,
            );
            acquisition.catalog = catalog;
          }
          if (settled) {
            acquisition.settled.add(runtime);
            if (error !== undefined) {
              acquisition.failures.set(runtime, error);
            }
          }
          for (const notify of acquisition.observers) {
            notify();
          }
        },
        includesProvider: providerIds
          ? (provider) => providerIds.includes(normalizeProvider(provider))
          : undefined,
        onDiscoveryStarted: (provider) => {
          acquisition.pendingProviders.add(normalizeProvider(provider));
          reportNativePending();
        },
        onError: (error, failedProviderIds) => {
          failures.push({ error, providers: failedProviderIds?.map(normalizeProvider) });
        },
        onDiscoveryCompleted: (rows) => {
          completed = true;
          discoveredProviders = [
            ...new Set(
              rows
                .map((entry) => normalizeProvider(entry.provider))
                .filter((provider) => !startupProviders.has(provider)),
            ),
          ];
        },
      });
      assertObservationCurrent();
      if (!params.isCurrent()) {
        if (!completed && failures.length) {
          throw failures[0]!.error;
        }
        const catalog = projectInventory(
          {
            catalog: rawCatalog,
            discoveryOrigins: capturedCatalog?.acceptedDiscoveryOrigins ?? [],
          },
          params.catalogFacts.configuredRuntimeModels,
        );
        setCatalogAuth(
          catalog,
          getPreparedModelFullCatalogAuth(capturedCatalog ?? staticCatalog) ?? currentAuth,
        );
        assertObservationCurrent();
        return catalog;
      }
      const nativeAuth =
        !selection && completed && discoveredProviders.length
          ? await worker.loadAuth({ providerIds: discoveredProviders })
          : undefined;
      assertCurrent();
      const latest = published;
      const latestInventory = latest.inventory;
      const auth =
        getPreparedModelFullCatalogAuth(latest.inventory?.catalog ?? staticCatalog) ?? currentAuth;
      const nativeScope = preparedSyntheticAuthProviderScope(discoveredProviders);
      const catalogAuth = nativeAuth
        ? replacePreparedModelCatalogAuth(auth, nativeAuth, (provider) =>
            nativeScope.has(normalizeProvider(provider)),
          )
        : auth;
      const acquiredNative = latest.nativeCatalogAcquired || (!selection && !providerIds);
      const nextInventory =
        completed || failures.length
          ? {
              catalog: {
                ...(latestInventory?.catalog ?? rawCatalog),
                authoritative: (latestInventory?.catalog ?? params.catalogFacts.modelCatalog)
                  .authoritative,
              },
              runtimeModels: latestInventory?.runtimeModels ?? new Map(),
              key: inventoryKey,
              pluginFingerprint,
              nativeSource,
              providers: latestInventory?.providers ?? new Map(),
              discoveryOrigins: latestInventory?.discoveryOrigins ?? [],
              ...(latestInventory?.fullProviderDiscovery
                ? { fullProviderDiscovery: true as const }
                : {}),
            }
          : latestInventory;
      if (nextInventory) {
        if (nativeAuth) {
          accountCatalog.reconcileAuth(nativeAuth.authStore, (provider) =>
            nativeScope.has(normalizeProvider(provider)),
          );
        }
        setCatalogAuth(nextInventory.catalog, catalogAuth);
      }
      if (completed) {
        attempt.published(providerIds, "native");
      } else {
        attempt.setPending(undefined, "native");
      }
      for (const failure of failures) {
        attempt.failed(failure.error, failure.providers, "native");
      }
      const change = publishCatalog(
        { ...latest, inventory: nextInventory, nativeCatalogAcquired: acquiredNative },
        "native",
      );
      notifyPreparedModelCatalogPublication(change);
      if (!completed && failures.length && (selection || refresh)) {
        failedProviders = failures.flatMap((failure) => failure.providers ?? []);
        throw failures[0]!.error;
      }
      return published.catalog ?? staticCatalog;
    })
      .catch((error: unknown) => {
        attempt.failed(error, failedProviders ?? providerIds, "native", published.catalog);
        throw error;
      })
      .finally(() => {
        nativePending.delete(acquisition);
        reportNativePending();
      });
    void promise.then(completion.resolve, completion.reject);
    return waitForSelection(acquisition);
  };

  const authOwner = {
    pluginGeneration: params.pluginGeneration,
    agentFacts: params.agentFacts,
    retirementSignal: params.retirementSignal,
    accountCatalog,
    normalizeProvider,
    assertCurrent,
    readAuth: () =>
      getPreparedModelFullCatalogAuth(published.catalog ?? staticCatalog) ?? currentAuth,
    refreshAuth: worker.loadAuth,
  };
  const recheckNativeLogin = createNativeLoginRecheck(authOwner, eligibleProviders, (auth) => {
    const inventory = {
      runtimeModels: new Map(),
      providers: new Map(),
      discoveryOrigins: [],
      ...published.inventory,
      key: inventoryKey,
      pluginFingerprint,
      nativeSource,
      catalog: { ...(published.inventory?.catalog ?? params.catalogFacts.modelCatalog) },
    };
    setCatalogAuth(inventory.catalog, auth);
    const change = publishCatalog({ ...published, inventory }, "native");
    notifyPreparedModelCatalogPublication(change);
  });
  const refreshExpiredModelCatalog = () => {
    assertCurrent();
    void recheckNativeLogin();
    if (pending || !published.inventory) {
      return;
    }
    const providers = [...published.inventory.providers]
      .filter(([, { expiresAt }]) => expiresAt !== undefined && expiresAt <= Date.now())
      .map(([provider]) => provider);
    if (providers.length) {
      void acquireCatalog({ providerIds: providers, refresh: true }, "expiry").catch(
        () => undefined,
      );
    }
  };
  const acquireCatalog = async (
    options: PreparedModelCatalogRefreshOptions = {},
    trigger: "request" | "expiry" = "request",
  ): Promise<ModelCatalogSnapshot> => {
    assertCurrent();
    const refreshResponses = options.refresh === true && trigger === "request";
    const requireNativeProviderOwnership = options.requireNativeProviderOwnership === true;
    if (
      !options.refresh &&
      !options.changedOnly &&
      published.catalog &&
      (options.providerIds || published.inventory?.fullProviderDiscovery) &&
      eligibleProviders.every((provider) => published.inventory?.providers.has(provider))
    ) {
      refreshExpiredModelCatalog();
      return options.includeNative === false ? published.catalog : await acquireNativeCatalog();
    }
    const requestedProviders = [
      ...new Set((options.providerIds ?? eligibleProviders).map(normalizeProvider)),
    ];
    const providers = options.changedOnly
      ? listChangedPreparedCatalogProviders(
          params.agentFacts,
          normalizeProvider,
          providerSources,
          unretainedProviders,
          published.inventory,
          options.providerIds,
        )
      : requestedProviders;
    const fullRefresh =
      !options.providerIds && (!options.changedOnly || !published.inventory?.fullProviderDiscovery);
    const includeNative =
      trigger === "request" &&
      hasNativeCatalog &&
      !options.changedOnly &&
      options.includeNative !== false;
    const demand = {
      providers: fullRefresh ? undefined : providers,
      nativeProviders: includeNative ? (options.providerIds ? requestedProviders : undefined) : [],
      refresh: refreshResponses,
      requireNativeProviderOwnership,
    };
    if (!providers.length && !includeNative && !fullRefresh) {
      return published.catalog ?? staticCatalog;
    }
    if (pending) {
      if (
        coversCatalogAcquisition(pending, demand) &&
        (options.includeNative !== false || pending.nativeProviders?.length === 0)
      ) {
        return pending.promise;
      }
      await pending.promise.catch(() => undefined);
      return acquireCatalog(options, trigger);
    }
    if (trigger === "request") {
      attempt.setPending(
        fullRefresh || providers.length ? providers : undefined,
        requireNativeProviderOwnership ? "replay" : "provider",
      );
    }
    let providerFailureRecorded = false;
    const failProvider = (error: unknown, scope: readonly string[]) => {
      if (
        !providerFailureRecorded &&
        params.isCurrent() &&
        !(error instanceof PreparedModelRuntimePublicationSupersededError)
      ) {
        providerFailureRecorded = true;
        if (published.inventory) {
          const inventory = retry.recordFailedDiscovery(
            published.inventory,
            (demand.providers ?? [...published.inventory.providers.keys()]).filter(
              canRefreshInBackground,
            ),
          );
          published = { ...published, inventory };
          params.inventoryOwner.catalogInventory = inventory;
        }
      }
      attempt.failed(error, scope, "provider");
    };
    const promise = runWithPreparedPluginGeneration(params, async () => {
      if (fullRefresh || providers.length) {
        const candidate = await acquireProviderCatalog(
          demand.providers,
          refreshResponses,
          options.changedOnly === true,
          failProvider,
        ).catch((error: unknown) => {
          failProvider(error, providers);
          throw error;
        });
        attempt.published(demand.providers, "provider", () =>
          publishCatalog(candidate, "provider"),
        );
      }
      const catalog = includeNative
        ? await acquireNativeCatalog(
            demand.nativeProviders,
            undefined,
            options.refresh,
            requireNativeProviderOwnership,
          )
        : (published.catalog ?? staticCatalog);
      if (pending) {
        pending.refresh = false;
      }
      return catalog;
    }).finally(() => {
      pending = undefined;
      if (requireNativeProviderOwnership) {
        attempt.setPending(undefined, "replay");
      }
      retryFailedDiscovery();
    });
    pending = { ...demand, promise };
    return promise;
  };
  const retryFailedDiscovery = retry.createFailedDiscoveryRetry(
    params.retirementSignal,
    () => (pending ? undefined : published.inventory),
    (options) => acquireCatalog(options, "expiry"),
  );
  const loadNativeModelCatalog = async (selection?: PreparedNativeModelSelection) =>
    await retry.waitForDiscovery(
      acquireNativeCatalog(
        selection ? [normalizeProvider(selection.provider)] : undefined,
        selection,
      ),
      () => published.catalog ?? staticCatalog,
      Boolean(selection),
    );
  return {
    accountCatalog,
    initialAuth: currentAuth,
    readUsage: readCurrentUsage,
    isCurrent: params.isCurrent,
    withRefreshStatus: attempt.withRefreshStatus,
    loadAuth: (scope) => loadScopedModelCatalogAuth(authOwner, scope),
    readFullModelCatalog: () => {
      assertCurrent();
      return published.catalog;
    },
    readPendingScopedNativeRefresh: () =>
      pendingNativeRefresh(pending, params.pluginGeneration.pluginRegistry, normalizeProvider),
    refreshExpiredModelCatalog,
    recheckNativeLogin,
    readPublishedModels: () => {
      assertCurrent();
      return published.inventory?.runtimeModels;
    },
    loadNativeModelCatalog,
    loadFullModelCatalog: (options) =>
      retry.waitForDiscovery(
        acquireCatalog(options),
        () => published.catalog ?? staticCatalog,
        options?.wait || (options?.refresh && params.inventoryOwner.provenance === "standalone"),
      ),
  };
}

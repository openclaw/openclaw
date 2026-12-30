import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { racePromiseWithAbortSignal, raceWithTimeout } from "@openclaw/retry";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runAbortableTimeout } from "../node-host/with-timeout.js";
import { getPluginMetadataSnapshotCache } from "../plugins/plugin-cache.js";
import {
  addPluginGenerationMetrics,
  createPluginGenerationMetrics,
} from "../plugins/plugin-generation-metrics.js";
import { settlePluginNativeAdmissions } from "../plugins/plugin-native-admission-state.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { prepareOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import {
  resolveAuthProfileDatabaseOwnerId,
  resolveAuthProfileDatabasePath,
} from "./auth-profiles/sqlite.js";
import { collectConfiguredAgentHarnessRuntimes } from "./harness-runtimes.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import {
  createPersistentModelCatalogAccess,
  MAX_CONCURRENT_FULL_MODEL_CATALOG_BUILDS,
} from "./prepared-model-runtime.catalog-access.js";
import { prepareInitialModelCatalogAuth } from "./prepared-model-runtime.catalog-auth.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogAccess,
  PreparedModelRuntimeCatalogAccessParams,
  PreparedModelRuntimeCatalogFacts,
  PreparedModelRuntimeCatalogSource,
} from "./prepared-model-runtime.catalog-contract.js";
import { prepareConfiguredModelFacts } from "./prepared-model-runtime.configured-facts.js";
import {
  assertPreparedModelRuntimeInputCurrent,
  assertPreparedModelRuntimeCandidatesCurrent,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime.errors.js";
import {
  prepareConfiguredRuntimeFactsBatch,
  prepareWorkspaceBuildGroup,
  type PreparedConfiguredModelRegistries,
} from "./prepared-model-runtime.facts.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import {
  createPreparedModelRuntimeSnapshot,
  prepareFullCatalogFacts,
} from "./prepared-model-runtime.full-catalog.js";
import {
  createPreparedInboundRegistryLoader,
  preparedModelRuntimeWorkspaceFactsKey,
} from "./prepared-model-runtime.inbound-registry.js";
import { registerPreparedModelRuntimeClose } from "./prepared-model-runtime.lifecycle.js";
import {
  discardPreparedPluginGeneration,
  registerPreparedPluginLifetime,
  retainPreparedPluginRegistry,
} from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import { prepareAgentCatalogSource } from "./prepared-model-runtime.scoped-catalog.js";
import type {
  PreparedModelRuntimeBuildStats,
  PreparedModelRuntimeCatalogMode,
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";

const MAX_CONCURRENT_MODEL_RUNTIME_AGENT_SOURCE_BUILDS = 2;

async function createFullModelCatalogAccess(
  params: PreparedModelRuntimeCatalogAccessParams,
  assertBuildCurrent: () => void,
): Promise<PreparedModelRuntimeCatalogAccess> {
  assertBuildCurrent();
  const normalizeProvider = createPreparedModelCatalogProviderNormalizer(
    params.pluginGeneration.pluginMetadataSnapshot,
    params.agentFacts.input.config,
    params.agentFacts.env,
  );
  const eligibleProviders = [
    ...new Set(
      [...params.agentFacts.providerIds, ...Object.keys(params.agentFacts.credentials)].map(
        normalizeProvider,
      ),
    ),
  ].toSorted();
  const currentAuth = await prepareInitialModelCatalogAuth(
    params,
    eligibleProviders,
    assertBuildCurrent,
  );
  assertBuildCurrent();
  return createPersistentModelCatalogAccess(
    params,
    normalizeProvider,
    eligibleProviders,
    currentAuth,
  );
}

export type PreparedModelRuntimeBuildCandidate = Readonly<{
  input: PreparedModelRuntimeInput;
  catalogOwner: PreparedModelRuntimeSnapshot["catalogOwner"];
  inventoryOwner?: Parameters<typeof createFullModelCatalogAccess>[0]["inventoryOwner"];
  seedInventory?: Parameters<typeof createFullModelCatalogAccess>[0]["seedInventory"];
  pluginGeneration?: PreparedModelRuntimePluginGeneration;
  prepareInboundPluginRegistry?: boolean;
  retainNativeInventory?: boolean;
  isGenerationCurrent?: () => boolean;
  retirementSignal: AbortSignal;
  isBuildCurrent?: () => boolean;
  onBeforeAuthCapture?: () => void;
  inspectRegistry?: boolean;
}>;

export type PreparedModelRuntimeBuildExtension = Readonly<{
  afterMs: number;
  signal: AbortSignal;
}>;

export type PreparedModelRuntimeBuildResult = Readonly<{
  snapshot: PreparedModelRuntimeSnapshot;
  pluginGeneration: PreparedModelRuntimePluginGeneration;
}>;

async function buildSnapshotBatch(
  requestedCandidates: readonly PreparedModelRuntimeBuildCandidate[],
  registryResources: PreparedModelRuntimeBuildResources,
  catalogMode: PreparedModelRuntimeCatalogMode,
  pluginMetadataSnapshot?: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"],
  onBuildStats?: (stats: PreparedModelRuntimeBuildStats) => void,
  includeCredentialProviders = catalogMode === "live",
  onStage?: (stage: string) => void,
  onPrepared?: (input: PreparedModelRuntimeInput, result: PreparedModelRuntimeBuildResult) => void,
  signal?: AbortSignal,
  providerDiscoveryTimeoutMs?: number,
): Promise<PreparedModelRuntimeBuildResult[]> {
  const configs = new Map<
    OpenClawConfig,
    { config: OpenClawConfig; nativeConfigFingerprint: string }
  >();
  const candidates = requestedCandidates.map((candidate) => {
    const source = candidate.input.config;
    let shared = configs.get(source);
    if (!shared) {
      const config = captureRuntimeConfig(source);
      shared = {
        config,
        nativeConfigFingerprint: fingerprintPreparedRuntimeFacts({
          agents: config.agents,
          plugins: config.plugins,
        }),
      };
      configs.set(source, shared);
    }
    return {
      ...candidate,
      requestedInput: candidate.input,
      input: { ...candidate.input, config: shared.config },
      nativeConfigFingerprint: shared.nativeConfigFingerprint,
    };
  });
  const candidateByInput = new Map(candidates.map((candidate) => [candidate.input, candidate]));
  const results = new Map<PreparedModelRuntimeInput, PreparedModelRuntimeBuildResult>();
  const prepareSnapshot = async (
    candidate: (typeof candidates)[number],
    agentFacts: PreparedModelRuntimeAgentFacts,
    pluginGeneration: PreparedModelRuntimePluginGeneration,
    catalogFacts: PreparedModelRuntimeCatalogFacts,
    initialConfiguredCatalog?: PreparedModelRuntimeCatalogFacts["modelCatalog"],
  ) => {
    const catalogAccess = await createFullModelCatalogAccess(
      {
        catalogOwner: candidate.catalogOwner,
        agentFacts,
        nativeConfigFingerprint: candidate.nativeConfigFingerprint,
        catalogFacts,
        initialConfiguredCatalog,
        pluginGeneration,
        isCurrent: candidate.isGenerationCurrent ?? (() => false),
        retirementSignal: candidate.retirementSignal,
        inventoryOwner: candidate.inventoryOwner ?? {},
        retainNativeInventory:
          candidate.retainNativeInventory &&
          pluginGeneration.pluginRegistry !== undefined &&
          candidate.pluginGeneration?.pluginRegistry === pluginGeneration.pluginRegistry,
        seedInventory: candidate.seedInventory,
      },
      () => assertBuildCurrent(candidate.input),
    );
    assertBuildCurrent(candidate.input);
    const snapshot = createPreparedModelRuntimeSnapshot(
      candidate.catalogOwner,
      agentFacts,
      pluginGeneration,
      catalogFacts,
      catalogAccess,
      candidate.requestedInput.config,
    );
    const result = { snapshot, pluginGeneration };
    results.set(candidate.input, result);
    onPrepared?.(candidate.requestedInput, result);
  };
  const assertBuildCurrent = (input: PreparedModelRuntimeInput) => {
    assertPreparedModelRuntimeInputCurrent(input, candidateByInput.get(input)!.isBuildCurrent);
    signal?.throwIfAborted();
  };
  const preparedGenerations = new Set<PreparedModelRuntimePluginGeneration>();
  try {
    const generations = groupRecords(candidates, (candidate) => candidate.pluginGeneration);
    const fresh = generations.get(undefined) ?? [];
    generations.delete(undefined);
    generations.set(undefined, fresh);
    const groups = [...generations].flatMap(([pluginGeneration, generationCandidates]) =>
      [
        ...groupRecords(generationCandidates, (candidate) => {
          const workspace = preparedModelRuntimeWorkspaceFactsKey(candidate.input);
          if (candidate.inspectRegistry) {
            return `inspection\0${workspace}`;
          }
          const kind = candidate.prepareInboundPluginRegistry ? "configured" : "dynamic";
          return pluginGeneration ? workspace : `${kind}\0${workspace}`;
        }).values(),
      ].map((groupCandidates) => ({ groupCandidates, pluginGeneration })),
    );
    const preparedInputs = new Map<
      PreparedModelRuntimeInput,
      {
        agentFacts: PreparedModelRuntimeAgentFacts;
        pluginGeneration: PreparedModelRuntimePluginGeneration;
      }
    >();
    const requirePreparedInput = (input: PreparedModelRuntimeInput) => {
      const prepared = preparedInputs.get(input);
      if (!prepared) {
        throw new Error(`prepared model runtime facts missing for ${input.agentDir}`);
      }
      return prepared;
    };
    const loadInboundPluginRegistry = createPreparedInboundRegistryLoader();
    const configuredModelRegistries: PreparedConfiguredModelRegistries = new Map();
    const configuredHarnessRuntimesByConfig = new Map<OpenClawConfig, readonly string[]>();
    const configuredModelFactsByConfig = new Map<
      OpenClawConfig,
      Map<
        PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"],
        ReturnType<typeof prepareConfiguredModelFacts>
      >
    >();
    const getConfiguredModelFacts: typeof prepareConfiguredModelFacts = (config, metadata) => {
      let factsByMetadata = configuredModelFactsByConfig.get(config);
      if (!factsByMetadata) {
        factsByMetadata = new Map();
        configuredModelFactsByConfig.set(config, factsByMetadata);
      }
      let facts = factsByMetadata.get(metadata);
      if (!facts) {
        facts = prepareConfiguredModelFacts(config, metadata);
        factsByMetadata.set(metadata, facts);
      }
      return facts;
    };
    const pluginPreparation = createPluginGenerationMetrics();
    let runtimePluginMs = 0;
    let pluginMetadataMs = 0;
    let staticProviderCatalogMs = 0;
    let ambientCredentialsMs = 0;
    let agentFactsMs = 0;
    let configuredProjectionMs = 0;
    let runtimeRegistryCount = 0;
    let registryMs = 0;
    const preparedCatalogs = new Map<PreparedModelRuntimeInput, PreparedModelRuntimeCatalogFacts>();
    const workspaceFactsStartedAt = performance.now();
    for (const { groupCandidates, pluginGeneration } of groups) {
      await nextTurn();
      for (const candidate of groupCandidates) {
        assertBuildCurrent(candidate.input);
        const { input, inventoryOwner } = candidate;
        if (
          inventoryOwner?.provenance === "configured" &&
          !input.readOnly &&
          (inventoryOwner.catalogInventory ||
            inventoryOwner.catalogAttempt ||
            input.config.gateway?.controlUi?.enabled !== false)
        ) {
          const agentId = input.agentId ?? resolveAuthProfileDatabaseOwnerId(input.agentDir);
          const env = input.env ?? process.env;
          if (!readAgentDatabaseAdmissionRefusal(agentId, { env })) {
            await prepareOpenClawAgentDatabaseExecution(
              { agentId, path: resolveAuthProfileDatabasePath(input.agentDir), env },
              () => assertBuildCurrent(input),
              signal,
            );
            assertBuildCurrent(input);
          }
        }
      }
      const prepareInboundPluginRegistry = groupCandidates.some(
        (candidate) => candidate.prepareInboundPluginRegistry,
      );
      const preferBuiltPluginArtifacts =
        pluginGeneration?.preferBuiltPluginArtifacts ?? prepareInboundPluginRegistry;
      const getConfiguredHarnessRuntimes = () => {
        const config = groupCandidates[0]!.input.config;
        let runtimes = configuredHarnessRuntimesByConfig.get(config);
        if (!runtimes) {
          runtimes = collectConfiguredAgentHarnessRuntimes(config);
          configuredHarnessRuntimesByConfig.set(config, runtimes);
        }
        return runtimes;
      };
      const prepared = await prepareWorkspaceBuildGroup(
        groupCandidates.map(({ input }) => input),
        catalogMode,
        {
          preferBuiltPluginArtifacts,
          includeCredentialProviders,
          getConfiguredHarnessRuntimes,
          getConfiguredModelFacts,
          assertCurrent: assertBuildCurrent,
          onBeforeAuthCapture: (input) => candidateByInput.get(input)!.onBeforeAuthCapture?.(),
          onStage,
          signal,
          registryResources,
          ...(groupCandidates.some((candidate) => candidate.inspectRegistry)
            ? { loadRuntimeRegistry: registryResources.load.bind(registryResources) }
            : {}),
        },
        prepareInboundPluginRegistry ? loadInboundPluginRegistry : undefined,
        pluginGeneration,
        pluginMetadataSnapshot,
      );
      preparedGenerations.add(prepared.pluginGeneration);
      assertPreparedModelRuntimeCandidatesCurrent(groupCandidates);
      runtimePluginMs += prepared.buildStats.runtimePluginMs;
      if (prepared.buildStats.pluginPreparation) {
        addPluginGenerationMetrics(pluginPreparation, prepared.buildStats.pluginPreparation);
      }
      pluginMetadataMs += prepared.buildStats.pluginMetadataMs;
      staticProviderCatalogMs += prepared.buildStats.staticProviderCatalogMs;
      ambientCredentialsMs += prepared.buildStats.ambientCredentialsMs;
      agentFactsMs += prepared.buildStats.agentFactsMs;
      configuredProjectionMs += prepared.buildStats.configuredProjectionMs;
      for (const agentFacts of prepared.agentFacts) {
        preparedInputs.set(agentFacts.input, {
          agentFacts,
          pluginGeneration: prepared.pluginGeneration,
        });
      }
      if (catalogMode === "static") {
        const startedAt = performance.now();
        const batch = await prepareConfiguredRuntimeFactsBatch({
          agentFacts: prepared.agentFacts,
          pluginGeneration: prepared.pluginGeneration,
          assertCurrent: assertBuildCurrent,
          registries: configuredModelRegistries,
          ownedCatalogProviders: new Map(
            groupCandidates.map(({ input, inventoryOwner, seedInventory }) => {
              const owned = new Set<string>();
              for (const inventory of [inventoryOwner?.catalogInventory, seedInventory]) {
                if (inventory) {
                  for (const provider of inventory.acquiredProviderIds ??
                    inventory.providers.keys()) {
                    owned.add(provider);
                  }
                }
              }
              return [input, [...owned].toSorted()];
            }),
          ),
        });
        runtimeRegistryCount += batch.registryCount;
        registryMs += performance.now() - startedAt;
        for (const candidate of groupCandidates) {
          await nextTurn();
          assertBuildCurrent(candidate.input);
          // Only this initial projection shares the capture. Later inventories own their model facts.
          const { configuredCatalog, ...facts } = batch.catalogs.get(candidate.input)!;
          preparedCatalogs.set(candidate.input, facts);
          await prepareSnapshot(
            candidate,
            requirePreparedInput(candidate.input).agentFacts,
            prepared.pluginGeneration,
            facts,
            configuredCatalog,
          );
        }
      }
      await settlePluginNativeAdmissions(
        getPluginMetadataSnapshotCache(prepared.pluginGeneration.pluginMetadataSnapshot),
      );
      assertPreparedModelRuntimeCandidatesCurrent(groupCandidates);
    }
    const workspaceFactsMs = performance.now() - workspaceFactsStartedAt;
    const catalogSourceStartedAt = performance.now();
    onStage?.("agent catalog sources");
    const catalogSources = new Map<PreparedModelRuntimeInput, PreparedModelRuntimeCatalogSource>();
    if (catalogMode === "live") {
      const sourceCandidatesByAgentDir = groupRecords(candidates, ({ input }) => input.agentDir);
      const sourceErrors: unknown[] = [];
      const sourceBuild = await runTasksWithConcurrency({
        limit: MAX_CONCURRENT_MODEL_RUNTIME_AGENT_SOURCE_BUILDS,
        errorMode: "stop",
        onTaskError: (error) => {
          sourceErrors.push(error);
        },
        tasks: [...sourceCandidatesByAgentDir.values()].map((sourceCandidates) => async () => {
          for (const candidate of sourceCandidates) {
            await nextTurn();
            const { input } = candidate;
            const { agentFacts, pluginGeneration } = requirePreparedInput(input);
            assertPreparedModelRuntimeInputCurrent(input, candidate.isBuildCurrent);
            const catalogSource = await prepareAgentCatalogSource(
              agentFacts,
              pluginGeneration,
              catalogMode,
              true,
              { providerDiscoveryTimeoutMs },
            );
            assertPreparedModelRuntimeInputCurrent(input, candidate.isBuildCurrent);
            catalogSources.set(input, catalogSource);
          }
        }),
      });
      if (sourceBuild.hasError) {
        throw toStringifiedError(
          sourceErrors.find(
            (error) => !(error instanceof PreparedModelRuntimePublicationSupersededError),
          ) ?? sourceBuild.firstError,
        );
      }
    }
    const catalogSourceMs = performance.now() - catalogSourceStartedAt;
    const registryStartedAt = performance.now();
    onStage?.("model registries");
    if (catalogMode === "live") {
      for (const candidate of candidates) {
        await nextTurn();
        const { input } = candidate;
        const { agentFacts, pluginGeneration } = requirePreparedInput(input);
        const catalogSource = catalogSources.get(input);
        if (!catalogSource) {
          throw new Error(`prepared model runtime catalog source missing for ${input.agentDir}`);
        }
        assertPreparedModelRuntimeInputCurrent(input, candidate.isBuildCurrent);
        preparedCatalogs.set(
          input,
          await prepareFullCatalogFacts(agentFacts, pluginGeneration, catalogMode, catalogSource, {
            assertCurrent: () =>
              assertPreparedModelRuntimeInputCurrent(input, candidate.isBuildCurrent),
          }),
        );
        assertPreparedModelRuntimeInputCurrent(input, candidate.isBuildCurrent);
        runtimeRegistryCount += 1;
      }
    }
    registryMs += performance.now() - registryStartedAt;
    const preparedAgentFacts = [...preparedInputs.values()].map(({ agentFacts }) => agentFacts);
    const configuredRuntimeModelCount = [...preparedCatalogs.values()].reduce(
      (count, facts) => count + facts.configuredRuntimeModels.length,
      0,
    );
    const generatedCatalogPluginCount = new Set(
      preparedAgentFacts.flatMap((facts) => facts.configuredGeneratedCatalogPluginIds),
    ).size;
    const generatedCatalogReadCount = preparedAgentFacts.reduce(
      (count, facts) => count + facts.configuredGeneratedCatalogPluginIds.length,
      0,
    );
    onBuildStats?.({
      agentCount: candidates.length,
      workspaceGroupCount: groups.length,
      configuredFactsGroupCount: groups.length,
      catalogSourceCount:
        catalogMode === "live"
          ? preparedAgentFacts.filter(({ input }) => !input.readOnly).length
          : 0,
      credentialGroupCount: new Set(
        preparedAgentFacts.map(({ credentials }) => fingerprintPreparedRuntimeFacts(credentials)),
      ).size,
      catalogGroupCount: catalogMode === "live" ? candidates.length : 0,
      runtimeRegistryCount,
      configuredRuntimeModelCount,
      generatedCatalogPluginCount,
      generatedCatalogReadCount,
      workspaceFactsMs,
      runtimePluginMs,
      pluginPreparation,
      pluginMetadataMs,
      staticProviderCatalogMs,
      ambientCredentialsMs,
      agentFactsMs,
      configuredProjectionMs,
      catalogSourceMs,
      registryMs,
      sourceConcurrencyLimit: MAX_CONCURRENT_MODEL_RUNTIME_AGENT_SOURCE_BUILDS,
      fullCatalogConcurrencyLimit: MAX_CONCURRENT_FULL_MODEL_CATALOG_BUILDS,
    });
    assertPreparedModelRuntimeCandidatesCurrent(candidates);
    for (const candidate of candidates) {
      if (results.has(candidate.input)) {
        continue;
      }
      await nextTurn();
      const { input } = candidate;
      assertBuildCurrent(input);
      const { agentFacts, pluginGeneration } = requirePreparedInput(input);
      const catalogFacts = preparedCatalogs.get(input);
      if (!catalogFacts) {
        throw new Error(`prepared model runtime snapshot facts missing for ${input.agentDir}`);
      }
      await prepareSnapshot(candidate, agentFacts, pluginGeneration, catalogFacts);
    }
    assertPreparedModelRuntimeCandidatesCurrent(candidates);
    return candidates.map(({ input }) => results.get(input)!);
  } catch (error) {
    const cleanup = await Promise.allSettled(
      [...preparedGenerations].map(discardPreparedPluginGeneration),
    );
    const failures = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) {
      throw new AggregateError([error, ...failures], "Prepared model build and cleanup failed", {
        cause: error,
      });
    }
    throw error;
  }
}

export function startSerializedSnapshotBuildBatch(
  candidates: readonly PreparedModelRuntimeBuildCandidate[],
  agentBuildCompletions: Map<string, Promise<void>>,
  buildTimeoutMs: number | undefined,
  catalogMode: PreparedModelRuntimeCatalogMode = "live",
  onBuildStats?: (stats: PreparedModelRuntimeBuildStats) => void,
  pluginMetadataSnapshot?: PreparedModelRuntimePluginGeneration["pluginMetadataSnapshot"],
  includeCredentialProviders = catalogMode === "live",
  progress?: {
    extension?: PreparedModelRuntimeBuildExtension;
    onStage: (stage: string) => void;
    onPrepared: (input: PreparedModelRuntimeInput, result: PreparedModelRuntimeBuildResult) => void;
  },
  acquisitionSignal?: AbortSignal,
  providerDiscoveryTimeoutMs?: number,
): {
  pending: Promise<PreparedModelRuntimeBuildResult[]>;
  completion: Promise<void>;
} {
  const cancellation = new AbortController();
  const signal = acquisitionSignal
    ? AbortSignal.any([acquisitionSignal, cancellation.signal])
    : cancellation.signal;
  const finished = createDeferredCore();
  const unregisterClose = registerPreparedModelRuntimeClose(async (error) => {
    cancellation.abort(error);
    await finished.promise;
  });
  const agentDirs = [...new Set(candidates.map(({ input }) => input.agentDir))];
  let stage = "previous generation completion";
  const previousBuildCompletions = agentDirs
    .map((agentDir) => agentBuildCompletions.get(agentDir))
    .filter((completion) => completion !== undefined);
  const agentCompletions = progress
    ? new Map(agentDirs.map((agentDir) => [agentDir, createDeferredCore()]))
    : undefined;
  const remainingByAgent = new Map(
    agentDirs.map((agentDir) => [
      agentDir,
      candidates.filter(({ input }) => input.agentDir === agentDir).length,
    ]),
  );
  const startBuild = (async () => {
    registerPreparedPluginLifetime();
    await using registryResources = new PreparedModelRuntimeBuildResources(
      retainPreparedPluginRegistry,
    );
    if (previousBuildCompletions.length > 0) {
      await Promise.all(previousBuildCompletions);
      assertPreparedModelRuntimeCandidatesCurrent(candidates);
    }
    signal.throwIfAborted();
    return await buildSnapshotBatch(
      candidates,
      registryResources,
      catalogMode,
      pluginMetadataSnapshot,
      onBuildStats,
      includeCredentialProviders,
      (nextStage) => {
        stage = nextStage;
        progress?.onStage(nextStage);
      },
      progress
        ? (input, result) => {
            progress.onPrepared(input, result);
            const remaining = remainingByAgent.get(input.agentDir)! - 1;
            remainingByAgent.set(input.agentDir, remaining);
            if (remaining === 0) {
              agentCompletions!.get(input.agentDir)!.resolve();
            }
          }
        : undefined,
      signal,
      providerDiscoveryTimeoutMs,
    );
  })();
  let abandoned = false;
  const extension = progress?.extension;
  const pending = runAbortableTimeout(
    async () => {
      if (!extension) {
        return startBuild;
      }
      // Startup grace includes queue time. Only revoke the extra time once this
      // batch has had the same budget as an ordinary refresh.
      const built = await raceWithTimeout(startBuild, extension.afterMs, () => undefined, {
        ref: false,
      });
      return (
        built ??
        racePromiseWithAbortSignal(
          startBuild,
          extension.signal,
          () =>
            new Error(
              `prepared model runtime publication (${stage}) timed out after a configuration change`,
            ),
        )
      );
    },
    buildTimeoutMs,
    () => `prepared model runtime publication (${stage})`,
  ).catch((error: unknown) => {
    abandoned = true;
    cancellation.abort(error);
    throw error;
  });
  const completion = startBuild
    .then(
      async (results) => {
        if (abandoned) {
          await Promise.all(
            results.map(({ pluginGeneration }) =>
              discardPreparedPluginGeneration(pluginGeneration),
            ),
          );
        }
      },
      () => {},
    )
    .then(
      () => {},
      () => {},
    );
  for (const agentDir of agentDirs) {
    const agentCompletion = agentCompletions?.get(agentDir);
    if (agentCompletion) {
      void completion.then(() => agentCompletion.resolve());
    }
    const ownedCompletion = agentCompletion?.promise ?? completion;
    agentBuildCompletions.set(agentDir, ownedCompletion);
    void ownedCompletion.then(() => {
      if (agentBuildCompletions.get(agentDir) === ownedCompletion) {
        agentBuildCompletions.delete(agentDir);
      }
    });
  }
  void completion.then(() => {
    unregisterClose();
    finished.resolve();
  });
  return { pending, completion };
}

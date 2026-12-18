import { isDeepStrictEqual } from "node:util";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderCatalogOutcome } from "../../plugins/provider-catalog-outcome.js";
import { copyProviderCatalogOutcomes } from "../../plugins/provider-catalog-result.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { dedupeByKey } from "../../shared/dedupe-by-key.js";
import { normalizeOptionalAgentRuntimeId, isDefaultAgentRuntimeId } from "../agent-runtime-id.js";
import {
  resolveNativeModelPrimary,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agent-scope.js";
import { resolveConfiguredModelEntries } from "../configured-model-entries.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { enrichHarnessRows, modelCatalogRouteVariantKey } from "../model-catalog-entry.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../model-catalog.types.js";
import type { ModelRef } from "../model-ref-shared.js";
import {
  buildConfiguredModelCatalog,
  resolveModelRefFromString,
} from "../model-selection-shared.js";
import {
  createModelCatalogIdentityKeyResolver,
  resolveModelCatalogIdentityKey,
} from "../openai-model-routes.js";
import { collectPreparedModelRuntimeConfiguredRefs } from "../prepared-model-runtime.configured.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
  PreparedNativeModelSelection,
} from "../prepared-model-runtime.types.js";
import { resolveDefaultAgentWorkspaceDir } from "../workspace-default-path.js";
import { resolveAgentHarnessPolicy } from "./policy.js";
import { getRegisteredAgentHarness } from "./registry.js";
import type { AgentHarnessModelCatalogParams, AgentHarnessModelCatalogResult } from "./types.js";

function isCatalogRowList(
  result: AgentHarnessModelCatalogResult,
): result is readonly ModelCatalogEntry[] {
  return Array.isArray(result);
}

function replaceRuntimeScope<T>(
  previous: Readonly<Record<string, readonly T[]>> | undefined,
  runtime: string,
  rows: readonly T[],
  retain: (row: T) => boolean,
) {
  const before = previous && Object.hasOwn(previous, runtime) ? (previous[runtime] ?? []) : [];
  const next = [...before.filter(retain), ...rows];
  if (isDeepStrictEqual(before, next)) {
    return previous;
  }
  const updated = { ...previous, [runtime]: next };
  if (!next.length) {
    delete updated[runtime];
  }
  return updated;
}

export async function augmentModelCatalogWithAgentHarness(params: {
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  defaultProvider: string;
  defaultModel?: string;
  agentRuntime?: string;
  nativeSelection?: PreparedNativeModelSelection;
  snapshot: ModelCatalogSnapshot;
  preparedSnapshot?: ModelCatalogSnapshot;
  includePickerRuntimes?: boolean;
  pluginRegistry?: PluginRegistry | null;
  observationConfig?: OpenClawConfig;
  providerIds?: readonly string[];
  requireProviderOwnership?: boolean;
  includesProvider?: (provider: string) => boolean;
  normalizeProvider?: (provider: string) => string;
  signal?: AbortSignal;
  readSnapshot?: () => ModelCatalogSnapshot | undefined;
  onSnapshot?: (snapshot: ModelCatalogSnapshot) => Promise<void>;
  runCatalog?: (runtime: string, observe: () => Promise<void>) => Promise<void>;
  onDiscoveryStarted?: (provider: string) => void;
  onDiscoveryCompleted?: (rows: readonly ModelCatalogEntry[]) => void;
  onError?: (error: unknown, providers?: readonly string[]) => void;
}): Promise<ModelCatalogSnapshot> {
  const prepared = params.preparedSnapshot ?? params.snapshot;
  const normalizeProvider = params.normalizeProvider ?? normalizeProviderId;
  const runtimeProviders = new Map<string, Set<string>>();
  const addRuntime = (value: string, provider: string) => {
    const runtime = normalizeOptionalAgentRuntimeId(value);
    if (!runtime || isDefaultAgentRuntimeId(runtime) || runtime === "openclaw") {
      return;
    }
    const providers = runtimeProviders.get(runtime) ?? new Set<string>();
    providers.add(provider);
    runtimeProviders.set(runtime, providers);
  };
  const rawDefaultModel = params.defaultModel?.trim();
  const ref = params.nativeSelection
    ? { provider: params.nativeSelection.provider, model: params.nativeSelection.modelId }
    : rawDefaultModel
      ? resolveModelRefFromString({
          cfg: params.cfg,
          raw: rawDefaultModel,
          defaultProvider: params.defaultProvider,
          allowManifestNormalization: true,
          allowPluginNormalization: true,
        })?.ref
      : undefined;
  let defaultRuntime: string | undefined;
  if (ref) {
    const routeKeyOf = createModelCatalogIdentityKeyResolver();
    const refKey = routeKeyOf({ provider: ref.provider, id: ref.model });
    const routeEntry = [...prepared.entries, ...(prepared.staticEntries ?? [])].find(
      (entry) => routeKeyOf(entry) === refKey,
    );
    defaultRuntime =
      params.nativeSelection?.runtime ??
      params.agentRuntime ??
      resolveAgentHarnessPolicy({
        provider: ref.provider,
        modelId: ref.model,
        modelApi: routeEntry?.api,
        modelBaseUrl: routeEntry?.baseUrl,
        config: params.cfg,
        agentId: params.agentId,
      }).runtime;
    addRuntime(defaultRuntime, ref.provider);
  }
  if (params.includePickerRuntimes) {
    for (const entry of resolveConfiguredModelEntries({
      cfg: params.cfg,
      agentId: params.agentId,
      defaultProvider: params.defaultProvider,
      defaultModel: params.defaultModel,
    }).entries) {
      for (const runtime of entry.pickerRuntimes ?? []) {
        addRuntime(runtime, entry.ref.provider);
      }
    }
  }
  const pluginRegistry = params.observationConfig
    ? params.pluginRegistry
    : (params.pluginRegistry ?? getActivePluginRegistry());
  if (!pluginRegistry) {
    return params.snapshot;
  }
  if (params.includePickerRuntimes) {
    for (const { harness } of pluginRegistry.agentHarnesses) {
      if (harness.loadModelCatalog && !runtimeProviders.has(harness.id)) {
        runtimeProviders.set(harness.id, new Set());
      }
    }
  }
  if (runtimeProviders.size === 0) {
    return params.snapshot;
  }
  let configuredModelRefs: ModelRef[];
  try {
    configuredModelRefs = collectPreparedModelRuntimeConfiguredRefs(
      params.cfg,
      params.agentId,
    ).flatMap(({ value }) => {
      const resolved = resolveModelRefFromString({
        cfg: params.cfg,
        agentId: params.agentId,
        raw: value,
        defaultProvider: params.defaultProvider,
        allowManifestNormalization: true,
        allowPluginNormalization: true,
      })?.ref;
      return resolved ? [resolved] : [];
    });
  } catch (error) {
    params.onError?.(error);
    return params.snapshot;
  }
  let result = params.snapshot;
  const completedRows: ModelCatalogEntry[] = [];
  let publication = Promise.resolve();
  const publish = (update: () => Promise<void>) => {
    const next = publication.then(update);
    publication = next.catch(() => {});
    return next;
  };
  const requestedProviderIds = params.nativeSelection
    ? [params.nativeSelection.provider]
    : params.providerIds;
  const includesProvider =
    params.includesProvider ??
    (requestedProviderIds
      ? (provider: string) =>
          requestedProviderIds.some((id) => normalizeProvider(id) === normalizeProvider(provider))
      : undefined);
  const outsideScope = ({ provider }: { provider: string }) =>
    includesProvider !== undefined && !includesProvider(provider);
  let discovered = false;
  const accept = async (
    loaded: AgentHarnessModelCatalogResult,
    runtime: string,
    settled: boolean,
  ) => {
    result = params.readSnapshot?.() ?? result;
    const listedRows = isCatalogRowList(loaded) ? loaded : loaded.entries;
    const outcomes = isCatalogRowList(loaded) ? [] : copyProviderCatalogOutcomes(loaded);
    for (const outcome of outcomes) {
      outcome.provider = normalizeProvider(outcome.provider);
    }
    const scopedRows = includesProvider
      ? listedRows.filter((entry) => includesProvider(entry.provider))
      : listedRows;
    const nativeProviderOutcomes = replaceRuntimeScope(
      result.nativeProviderOutcomes,
      runtime,
      outcomes.filter((outcome) => !outsideScope(outcome)),
      outsideScope,
    );
    const failedProviders = new Set(
      outcomes.filter((outcome) => outcome.status !== "ready").map(({ provider }) => provider),
    );
    const nativeHostRows = replaceRuntimeScope(
      result.nativeHostRows,
      runtime,
      scopedRows.filter(
        (row) => !row.nativeRuntime && !failedProviders.has(normalizeProvider(row.provider)),
      ),
      (row) => outsideScope(row) || failedProviders.has(normalizeProvider(row.provider)),
    );
    if (
      nativeProviderOutcomes !== result.nativeProviderOutcomes ||
      nativeHostRows !== result.nativeHostRows
    ) {
      result = { ...result };
      result.nativeProviderOutcomes = nativeProviderOutcomes;
      result.nativeHostRows = nativeHostRows;
    }
    if (settled) {
      completedRows.push(...scopedRows);
      discovered = true;
    }
    const rows = enrichHarnessRows(scopedRows, prepared);
    const keyOf = createModelCatalogIdentityKeyResolver();
    const configuredKeys = new Set([
      ...configuredModelRefs.map(({ provider, model }) => keyOf({ provider, id: model })),
      ...buildConfiguredModelCatalog({
        cfg: params.cfg,
        workspaceDir: params.workspaceDir,
      }).map(keyOf),
    ]);
    const observedKeys = new Set(
      rows.filter((entry) => entry.nativeRuntime === runtime).map(keyOf),
    );
    const retain = (entry: ModelCatalogEntry) =>
      entry.nativeRuntime !== runtime ||
      failedProviders.has(normalizeProvider(entry.provider)) ||
      (configuredKeys.has(resolveModelCatalogIdentityKey(entry)) &&
        !observedKeys.has(keyOf(entry))) ||
      (includesProvider !== undefined && !includesProvider(entry.provider));
    const retainedEntries = result.entries.filter(retain);
    const retainedVariants = result.routeVariants.filter(retain);
    if (
      rows.length === 0 &&
      retainedEntries.length === result.entries.length &&
      retainedVariants.length === result.routeVariants.length
    ) {
      await params.onSnapshot?.(result);
      return;
    }
    result = { ...result };
    result.entries = dedupeByKey(
      runtime === defaultRuntime ? [...rows, ...retainedEntries] : [...retainedEntries, ...rows],
      createModelCatalogIdentityKeyResolver(),
    );
    const variantKeyOf = createModelCatalogIdentityKeyResolver();
    result.routeVariants = dedupeByKey([...rows, ...retainedVariants], (entry) =>
      modelCatalogRouteVariantKey(entry, variantKeyOf(entry)),
    );
    await params.onSnapshot?.(result);
  };
  const observations = await Promise.allSettled(
    [...runtimeProviders].map(async ([runtime, providers]) => {
      const harness = withPluginRuntimeRegistryScope(
        pluginRegistry,
        () => getRegisteredAgentHarness(runtime)?.harness,
      );
      if (!harness?.loadModelCatalog) {
        return;
      }
      const loadModelCatalog = harness.loadModelCatalog.bind(harness);
      const discoveryProviders =
        harness.modelCatalogProviderIds ?? (params.requireProviderOwnership ? [] : [...providers]);
      const scopedProviders = discoveryProviders.filter(
        (provider) => !includesProvider || includesProvider(provider),
      );
      if (
        scopedProviders.length === 0 &&
        (params.requireProviderOwnership ||
          discoveryProviders.length > 0 ||
          harness.modelCatalogProviderIds !== undefined ||
          requestedProviderIds?.length === 0)
      ) {
        return;
      }
      const observe = async () => {
        for (const provider of scopedProviders) {
          params.onDiscoveryStarted?.(provider);
        }
        let accepting = true;
        const publishSnapshot = (loaded: AgentHarnessModelCatalogResult, settled: boolean) => {
          params.signal?.throwIfAborted();
          if (!settled && !accepting) {
            return Promise.reject(new Error("Native model catalog observation has settled"));
          }
          return publish(async () => {
            params.signal?.throwIfAborted();
            if (!settled && !accepting) {
              throw new Error("Native model catalog observation has settled");
            }
            await accept(loaded, runtime, settled);
          });
        };
        try {
          params.signal?.throwIfAborted();
          const loaded = await loadModelCatalog({
            config: params.observationConfig ?? params.cfg,
            agentId: params.agentId,
            agentDir: params.agentDir,
            workspaceDir: params.workspaceDir,
            configuredModelRefs,
            ...(requestedProviderIds ? { providerIds: requestedProviderIds } : {}),
            signal: params.signal,
            onSnapshot: async (snapshot) => await publishSnapshot(snapshot, false),
          });
          accepting = false;
          await publishSnapshot(loaded, true);
        } catch (error) {
          accepting = false;
          await publish(async () => {
            params.signal?.throwIfAborted();
            result = params.readSnapshot?.() ?? result;
            const failedProviders = new Set(
              [
                ...scopedProviders,
                ...[...result.entries, ...result.routeVariants]
                  .filter((entry) => entry.nativeRuntime === runtime && !outsideScope(entry))
                  .map((entry) => entry.provider),
              ].map(normalizeProvider),
            );
            result = {
              ...result,
              nativeProviderOutcomes: replaceRuntimeScope<ProviderCatalogOutcome>(
                result.nativeProviderOutcomes,
                runtime,
                [...failedProviders].map((provider) => ({ provider, status: "unavailable" })),
                outsideScope,
              ),
            };
            params.onError?.(error, scopedProviders);
            await params.onSnapshot?.(result);
          });
        } finally {
          accepting = false;
        }
      };
      await (params.runCatalog ? params.runCatalog(runtime, observe) : observe());
    }),
  );
  for (const observation of observations) {
    if (observation.status === "rejected") {
      throw observation.reason;
    }
  }
  if (discovered) {
    params.onDiscoveryCompleted?.(completedRows);
  }
  return result;
}

function preparedHarnessCatalogScope(
  input: PreparedModelRuntimeInput,
): AgentHarnessModelCatalogParams {
  const agentId = input.agentId ?? resolveDefaultAgentId(input.config);
  return {
    config: input.config,
    agentId,
    agentDir: input.agentDir,
    workspaceDir:
      input.workspaceDir ??
      resolveAgentWorkspaceDir(input.config, agentId) ??
      resolveDefaultAgentWorkspaceDir(),
  };
}

export function isPreparedNativeModelCatalogReady(params: {
  input: PreparedModelRuntimeInput;
  pluginGeneration: PreparedModelRuntimePluginGeneration;
  snapshot: ModelCatalogSnapshot;
  selection?: PreparedNativeModelSelection;
  catalogAcquired?: boolean;
}): boolean {
  const { selection, snapshot, pluginGeneration } = params;
  if (!selection && params.catalogAcquired !== true) {
    return false;
  }
  if (!selection && !snapshot.routeVariants.some((entry) => entry.nativeRuntime)) {
    return true;
  }
  let scope: AgentHarnessModelCatalogParams | undefined;
  const readReady = (entry: ModelCatalogEntry) => {
    const harness = pluginGeneration.pluginRegistry?.agentHarnesses.find(
      (registration) => registration.harness.id === entry.nativeRuntime,
    )?.harness;
    return (
      !harness?.readModelCatalogReadiness ||
      harness.readModelCatalogReadiness({
        ...(scope ??= preparedHarnessCatalogScope(params.input)),
        provider: entry.provider,
        modelId: entry.id,
      }) !== undefined
    );
  };
  return withPluginRuntimeGenerationScope(
    {
      metadataSnapshot: pluginGeneration.pluginMetadataSnapshot,
      pluginRegistry: pluginGeneration.pluginRegistry,
    },
    () => {
      if (selection) {
        const matches = (entry: ModelCatalogEntry) =>
          entry.provider === selection.provider &&
          entry.id === selection.modelId &&
          entry.nativeRuntime === selection.runtime;
        const entry = snapshot.entries.find(matches) ?? snapshot.routeVariants.find(matches);
        return entry !== undefined && readReady(entry);
      }
      return snapshot.routeVariants.every(
        (entry) =>
          !entry.nativeRuntime ||
          (snapshot.nativeProviderOutcomes &&
            Object.hasOwn(snapshot.nativeProviderOutcomes, entry.nativeRuntime) &&
            snapshot.nativeProviderOutcomes[entry.nativeRuntime]?.some(
              (outcome) => outcome.provider === entry.provider && outcome.status !== "ready",
            )) ||
          readReady(entry),
      );
    },
  );
}

export function augmentPreparedModelCatalogWithAgentHarness(params: {
  input: PreparedModelRuntimeInput;
  nativeSelection?: PreparedNativeModelSelection;
  snapshot: ModelCatalogSnapshot;
  preparedSnapshot?: ModelCatalogSnapshot;
  pluginRegistry?: PluginRegistry;
  providerIds?: readonly string[];
  requireProviderOwnership?: boolean;
  includesProvider?: (provider: string) => boolean;
  normalizeProvider?: (provider: string) => string;
  signal?: AbortSignal;
  readSnapshot?: () => ModelCatalogSnapshot | undefined;
  onSnapshot?: (snapshot: ModelCatalogSnapshot) => Promise<void>;
  runCatalog?: (runtime: string, observe: () => Promise<void>) => Promise<void>;
  onDiscoveryStarted?: (provider: string) => void;
  onDiscoveryCompleted?: (rows: readonly ModelCatalogEntry[]) => void;
  onError?: (error: unknown, providers?: readonly string[]) => void;
}): Promise<ModelCatalogSnapshot> {
  const { input, ...catalogParams } = params;
  const { config, agentId, agentDir, workspaceDir } = preparedHarnessCatalogScope(input);
  return augmentModelCatalogWithAgentHarness({
    ...catalogParams,
    cfg: config,
    agentId,
    agentDir,
    workspaceDir,
    defaultProvider: DEFAULT_PROVIDER,
    defaultModel: resolveNativeModelPrimary(input.config, agentId),
    includePickerRuntimes: params.nativeSelection === undefined,
    observationConfig: input.config,
  });
}

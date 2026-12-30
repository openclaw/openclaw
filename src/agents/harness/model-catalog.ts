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
import { IsolatedCatalogLookupUnavailableError } from "./isolated-catalog-lookup.js";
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

type ApplyNativeCatalogObservation = (
  snapshot: ModelCatalogSnapshot,
  skipProvider?: (provider: string) => boolean,
) => ModelCatalogSnapshot;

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
  onDiscoveryStarted?: (provider: string) => void;
  onDiscoveryAnswered?: (provider: string, runtime: string) => void;
  onObservation?: (runtime: string, apply: ApplyNativeCatalogObservation) => void;
  onDiscoveryCompleted?: (rows: readonly ModelCatalogEntry[]) => void;
  onError?: (error: unknown, providers?: readonly string[], runtime?: string) => void;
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
  const observe = (runtime: string, apply: ApplyNativeCatalogObservation) => {
    result = apply(result);
    params.onObservation?.(runtime, apply);
  };
  const completedRows: ModelCatalogEntry[] = [];
  const requestedProviderIds = params.nativeSelection
    ? [params.nativeSelection.provider]
    : params.providerIds;
  const includesProvider =
    params.includesProvider ??
    (requestedProviderIds
      ? (provider: string) =>
          requestedProviderIds.some((id) => normalizeProvider(id) === normalizeProvider(provider))
      : undefined);
  const isolatedLookup = params.nativeSelection?.isolatedLookup;
  let discovered = false;
  let attempted = false;
  for (const [runtime, providers] of runtimeProviders) {
    const harness = withPluginRuntimeRegistryScope(
      pluginRegistry,
      () => getRegisteredAgentHarness(runtime)?.harness,
    );
    if (!harness?.loadModelCatalog) {
      continue;
    }
    if (isolatedLookup && !harness.isolatedModelCatalogLookup) {
      throw new IsolatedCatalogLookupUnavailableError("declined");
    }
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
      continue;
    }
    if (!isolatedLookup) {
      for (const provider of scopedProviders) {
        params.onDiscoveryStarted?.(provider);
      }
    }
    const outsideRequest = ({ provider }: { provider: string }) =>
      includesProvider !== undefined && !includesProvider(provider);
    let listedRows: readonly ModelCatalogEntry[];
    let outcomes: readonly ProviderCatalogOutcome[] = [];
    attempted = true;
    try {
      const loaded = await harness.loadModelCatalog({
        config: params.observationConfig ?? params.cfg,
        agentId: params.agentId,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        configuredModelRefs,
        ...(requestedProviderIds ? { providerIds: requestedProviderIds } : {}),
        ...(isolatedLookup ? { isolatedLookup } : {}),
      });
      if (isCatalogRowList(loaded)) {
        listedRows = loaded;
      } else {
        if (isolatedLookup && loaded.isolatedLookup) {
          throw loaded.isolatedLookup === "runtime-unavailable"
            ? new IsolatedCatalogLookupUnavailableError("runtime-unavailable")
            : new IsolatedCatalogLookupUnavailableError("declined", loaded.isolatedLookup.declined);
        }
        listedRows = loaded.entries;
        outcomes = copyProviderCatalogOutcomes(loaded);
        for (const outcome of outcomes) {
          outcome.provider = normalizeProvider(outcome.provider);
        }
      }
    } catch (error) {
      if (error instanceof IsolatedCatalogLookupUnavailableError) {
        throw error;
      }
      const failedProviders = new Set(
        [
          ...scopedProviders,
          ...[...result.entries, ...result.routeVariants]
            .filter((entry) => entry.nativeRuntime === runtime && !outsideRequest(entry))
            .map((entry) => entry.provider),
        ].map(normalizeProvider),
      );
      observe(runtime, (snapshot, skip) => ({
        ...snapshot,
        nativeProviderOutcomes: replaceRuntimeScope<ProviderCatalogOutcome>(
          snapshot.nativeProviderOutcomes,
          runtime,
          [...failedProviders]
            .filter((provider) => !skip?.(provider))
            .map((provider) => ({ provider, status: "unavailable" })),
          (row) => outsideRequest(row) || Boolean(skip?.(row.provider)),
        ),
      }));
      params.onError?.(error, scopedProviders, runtime);
      continue;
    }
    const scopedRows = includesProvider
      ? listedRows.filter((entry) => includesProvider(entry.provider))
      : listedRows;
    const failedProviders = new Set(
      outcomes.filter((outcome) => outcome.status !== "ready").map(({ provider }) => provider),
    );
    if (params.onDiscoveryAnswered) {
      // A rejected login is an answer; an unavailable list is not.
      const unavailable = new Set(
        outcomes.filter(({ status }) => status === "unavailable").map(({ provider }) => provider),
      );
      for (const provider of new Set([
        ...scopedProviders.map(normalizeProvider),
        ...scopedRows.map((row) => normalizeProvider(row.provider)),
        ...outcomes
          .filter((outcome) => !outsideRequest(outcome))
          .map((outcome) => outcome.provider),
      ])) {
        if (!unavailable.has(provider)) {
          params.onDiscoveryAnswered(provider, runtime);
        }
      }
    }
    completedRows.push(...scopedRows);
    discovered = true;
    const rows = enrichHarnessRows(scopedRows, prepared);
    const configuredKeyOf = createModelCatalogIdentityKeyResolver();
    const configuredKeys = new Set([
      ...configuredModelRefs.map(({ provider, model }) => configuredKeyOf({ provider, id: model })),
      ...buildConfiguredModelCatalog({
        cfg: params.cfg,
        workspaceDir: params.workspaceDir,
      }).map(configuredKeyOf),
    ]);
    observe(runtime, (snapshot, skip) => {
      const outsideScope = (row: { provider: string }) =>
        outsideRequest(row) || Boolean(skip?.(row.provider));
      const observedRows = rows.filter((row) => !outsideScope(row));
      const retain = (entry: ModelCatalogEntry) =>
        entry.nativeRuntime !== runtime ||
        failedProviders.has(normalizeProvider(entry.provider)) ||
        configuredKeys.has(resolveModelCatalogIdentityKey(entry)) ||
        outsideScope(entry);
      const nativeProviderOutcomes = replaceRuntimeScope(
        snapshot.nativeProviderOutcomes,
        runtime,
        outcomes.filter((outcome) => !outsideScope(outcome)),
        outsideScope,
      );
      const nativeHostRows = replaceRuntimeScope(
        snapshot.nativeHostRows,
        runtime,
        scopedRows.filter(
          (row) =>
            !outsideScope(row) &&
            !row.nativeRuntime &&
            !failedProviders.has(normalizeProvider(row.provider)),
        ),
        (row) => outsideScope(row) || failedProviders.has(normalizeProvider(row.provider)),
      );
      const retainedEntries = snapshot.entries.filter(retain);
      const retainedVariants = snapshot.routeVariants.filter(retain);
      const metadataChanged =
        nativeProviderOutcomes !== snapshot.nativeProviderOutcomes ||
        nativeHostRows !== snapshot.nativeHostRows;
      const metadata = {
        ...(nativeProviderOutcomes !== snapshot.nativeProviderOutcomes
          ? { nativeProviderOutcomes }
          : {}),
        ...(nativeHostRows !== snapshot.nativeHostRows ? { nativeHostRows } : {}),
      };
      if (
        observedRows.length === 0 &&
        retainedEntries.length === snapshot.entries.length &&
        retainedVariants.length === snapshot.routeVariants.length
      ) {
        return metadataChanged ? { ...snapshot, ...metadata } : snapshot;
      }
      const keyOf = createModelCatalogIdentityKeyResolver();
      return {
        ...snapshot,
        ...metadata,
        entries: dedupeByKey(
          runtime === defaultRuntime
            ? [...observedRows, ...retainedEntries]
            : [...retainedEntries, ...observedRows],
          keyOf,
        ),
        routeVariants: dedupeByKey([...observedRows, ...retainedVariants], (entry) =>
          modelCatalogRouteVariantKey(entry, keyOf(entry)),
        ),
      };
    });
  }
  if (isolatedLookup && !attempted) {
    throw new IsolatedCatalogLookupUnavailableError("runtime-unavailable");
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
  onDiscoveryStarted?: (provider: string) => void;
  onDiscoveryAnswered?: (provider: string, runtime: string) => void;
  onObservation?: (runtime: string, apply: ApplyNativeCatalogObservation) => void;
  onDiscoveryCompleted?: (rows: readonly ModelCatalogEntry[]) => void;
  onError?: (error: unknown, providers?: readonly string[], runtime?: string) => void;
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

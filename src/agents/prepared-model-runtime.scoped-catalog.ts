import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { modelCatalogRowToEntry } from "./model-catalog-entry.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import { MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import {
  ensureOpenClawModelsJsonWithInput,
  planOpenClawModelsJsonSourceWithInput,
} from "./models-config.core.js";
import { loadPersistedPluginModelCatalogs } from "./plugin-model-catalog-execution.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogSource,
} from "./prepared-model-runtime.catalog-contract.js";
import {
  materializePreparedModelCatalog,
  prepareFullCatalogFacts,
} from "./prepared-model-runtime.full-catalog.js";
import { capturePreparedModelsJsonSource } from "./prepared-model-runtime.inherited-catalog.js";
import { discardPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import type {
  PreparedModelRuntimeCatalogMode,
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime.types.js";

export async function prepareScopedReadOnlyModelCatalog(
  input: PreparedModelRuntimeInput,
  providerDiscoveryProviderIds: readonly string[],
  catalogMode: PreparedModelRuntimeCatalogMode = "static",
): Promise<ModelCatalogSnapshot> {
  const { prepareWorkspaceBuildGroup } = await import("./prepared-model-runtime.facts.js");
  const scopedInput = input.readOnly ? input : { ...input, readOnly: true };
  const { agentFacts, pluginGeneration } = await prepareWorkspaceBuildGroup(
    [scopedInput],
    catalogMode,
    { providerDiscoveryProviderIds },
  );
  await using _ = {
    [Symbol.asyncDispose]: () => discardPreparedPluginGeneration(pluginGeneration),
  };
  const agentFactsForInput = agentFacts[0];
  if (!agentFactsForInput) {
    throw new Error("scoped prepared model catalog facts are missing");
  }
  const catalogSource = await prepareAgentCatalogSource(
    agentFactsForInput,
    pluginGeneration,
    catalogMode,
    false,
    catalogMode === "live" ? { providerDiscoveryProviderIds } : {},
  );
  const { modelCatalog, configuredRuntimeModels } = await prepareFullCatalogFacts(
    agentFactsForInput,
    pluginGeneration,
    catalogMode,
    catalogSource,
    catalogMode === "static" && providerDiscoveryProviderIds.length > 0
      ? {
          providerIds: [
            ...new Set([
              ...agentFactsForInput.providerIds,
              ...Object.keys(agentFactsForInput.credentials),
            ]),
          ],
        }
      : undefined,
  );
  return materializePreparedModelCatalog(
    modelCatalog,
    agentFactsForInput.runtimeCapabilityModels,
    scopedInput.config.models?.mode === "replace"
      ? []
      : configuredRuntimeModels.map(({ model }) => modelCatalogRowToEntry(model)),
  );
}

export async function prepareAgentCatalogSource(
  agentFacts: Pick<PreparedModelRuntimeAgentFacts, "input" | "env" | "providerIds">,
  pluginGeneration: Pick<
    PreparedModelRuntimePluginGeneration,
    "pluginMetadataSnapshot" | "pluginRegistry" | "preparedStaticProviderCatalog"
  >,
  catalogMode: PreparedModelRuntimeCatalogMode,
  persist = true,
  sourceOptions: {
    refresh?: boolean;
    authStore?: AuthProfileStore;
    providerDiscoveryProviderIds?: readonly string[];
    providerDiscoveryTimeoutMs?: number;
  } = {},
): Promise<PreparedModelRuntimeCatalogSource> {
  const { env, input, providerIds } = agentFacts;
  const normalizeProvider = createPreparedModelCatalogProviderNormalizer(
    pluginGeneration.pluginMetadataSnapshot,
    input.config,
    env,
  );
  const providerOutcomes = new Map<string, ProviderCatalogOutcome>();
  const recordProviderOutcome = (outcome: ProviderCatalogOutcome) => {
    const provider = normalizeProvider(outcome.provider);
    if (provider) {
      providerOutcomes.set(`${provider}\0${outcome.profileId ?? ""}`, { ...outcome, provider });
    }
  };
  const resultOutcomes = () =>
    [...providerOutcomes.values()].toSorted(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        (left.profileId ?? "").localeCompare(right.profileId ?? ""),
    );
  const options = {
    pluginMetadataSnapshot: pluginGeneration.pluginMetadataSnapshot,
    providerDiscoveryProviderIds: sourceOptions.providerDiscoveryProviderIds ?? providerIds,
    ...(pluginGeneration.preparedStaticProviderCatalog
      ? { preparedStaticProviderCatalog: pluginGeneration.preparedStaticProviderCatalog }
      : {}),
    ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
    ...(input.env ? { env } : {}),
    ...(catalogMode === "live" ? { onProviderCatalogOutcome: recordProviderOutcome } : {}),
    ...(catalogMode === "static"
      ? {
          providerDiscoveryEntriesOnly: true as const,
        }
      : {
          providerDiscoveryTimeoutMs:
            sourceOptions.providerDiscoveryTimeoutMs ?? MODEL_RUNTIME_PROVIDER_DISCOVERY_TIMEOUT_MS,
        }),
  };
  const prepareSource = async () => {
    if (!persist) {
      const source = await planOpenClawModelsJsonSourceWithInput(input.config, input.agentDir, {
        ...options,
        ...(sourceOptions.authStore ? { authStore: sourceOptions.authStore } : {}),
      });
      const captured =
        source.modelsJsonContents === null
          ? await capturePreparedModelsJsonSource(input)
          : { contents: source.modelsJsonContents, sanitizedFallback: false };
      return {
        modelsJsonContents: captured.contents,
        ...(captured.sanitizedFallback ? { modelsJsonSanitizedFallback: true } : {}),
        pluginCatalogs: source.pluginCatalogs,
        providerOutcomes: resultOutcomes(),
      };
    }
    if (!input.readOnly) {
      const { publishedSource } = await ensureOpenClawModelsJsonWithInput(
        input.config,
        input.agentDir,
        options,
      );
      if (publishedSource) {
        return { ...publishedSource, providerOutcomes: resultOutcomes() };
      }
    }
    const captured = await capturePreparedModelsJsonSource(input);
    return {
      modelsJsonContents: captured.contents,
      ...(captured.sanitizedFallback ? { modelsJsonSanitizedFallback: true } : {}),
      pluginCatalogs: await loadPersistedPluginModelCatalogs(input.agentDir, undefined, env),
      providerOutcomes: resultOutcomes(),
    };
  };
  const { pluginMetadataSnapshot: metadataSnapshot, pluginRegistry } = pluginGeneration;
  const { value, ...observations } = await captureProviderCatalogExpiries(
    () =>
      pluginRegistry
        ? withPluginRuntimeGenerationScope({ metadataSnapshot, pluginRegistry }, prepareSource)
        : prepareSource(),
    { refresh: sourceOptions.refresh, normalizeProvider },
  );
  return { ...value, ...observations };
}

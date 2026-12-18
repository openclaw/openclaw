import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  selectPreferredLocalModelId,
  type ModelDefinitionConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { isHostedOllamaCloud } from "./defaults.js";
import { findAvailableOllamaModelName, getOllamaLatestDedupeKey } from "./model-id.js";
import {
  buildOllamaModelDefinition,
  capLocalOllamaModelContext,
  enrichOllamaModelsWithContext,
  fetchOllamaModels,
  isOllamaEmbeddingOnlyModel,
  isOllamaCloudModel,
  isOllamaRemoteModel,
  mergeOllamaModelShowInfo,
  readOllamaModelShowInfo,
  resolveOllamaApiBase,
  type OllamaModelWithContext,
  type OllamaModelShowInfo,
  type OllamaTagModel,
} from "./provider-models.js";

export { findAvailableOllamaModelName } from "./model-id.js";

const OLLAMA_CONTEXT_ENRICH_LIMIT = 200;
const OLLAMA_TOOLS_SCAN_CONCURRENCY = 8;
const OLLAMA_APP_GUIDED_MIN_CONTEXT_TOKENS = 16_384;

export function normalizeOllamaModelName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.toLowerCase().startsWith("ollama/")
    ? trimmed.slice("ollama/".length).trim() || undefined
    : trimmed;
}

export function mergeUniqueModelNames(...groups: string[][]): string[] {
  const mergedByKey = new Map<string, string>();
  for (const group of groups) {
    for (const name of group) {
      const key = getOllamaLatestDedupeKey(name);
      const existing = mergedByKey.get(key);
      if (
        existing === undefined ||
        (!existing.trim().toLowerCase().endsWith(":latest") &&
          name.trim().toLowerCase().endsWith(":latest"))
      ) {
        mergedByKey.set(key, name);
      }
    }
  }
  return [...mergedByKey.values()];
}

export function orderPreferredOllamaModelIds(modelIds: Iterable<string>): string[] {
  const remaining = [...modelIds];
  const ordered: string[] = [];
  while (remaining.length > 0) {
    const preferredId = selectPreferredLocalModelId(remaining);
    const preferredIndex = preferredId ? remaining.indexOf(preferredId) : 0;
    const [candidate] = remaining.splice(Math.max(preferredIndex, 0), 1);
    if (candidate) {
      ordered.push(candidate);
    }
  }
  return ordered;
}

function isOllamaToolsCapableModel(model: OllamaModelWithContext): boolean {
  return !isOllamaEmbeddingOnlyModel(model) && model.capabilities?.includes("tools") === true;
}

export function selectAppGuidedOllamaModelFromDiscovery(
  models: Iterable<OllamaModelWithContext>,
): string | undefined {
  const eligible = [...models].filter(
    (model) =>
      isOllamaToolsCapableModel(model) &&
      model.contextWindow !== undefined &&
      model.contextWindow >= OLLAMA_APP_GUIDED_MIN_CONTEXT_TOKENS,
  );
  const nonReasoning = eligible.filter(
    (model) => model.capabilities?.includes("thinking") !== true,
  );
  const pool = nonReasoning.length > 0 ? nonReasoning : eligible;
  const measuredSizes = pool
    .map((model) => model.size)
    .filter((size): size is number => typeof size === "number" && size > 0);
  const smallestSize = measuredSizes.length > 0 ? Math.min(...measuredSizes) : undefined;
  const fastest =
    smallestSize === undefined ? pool : pool.filter((model) => model.size === smallestSize);
  return orderPreferredOllamaModelIds(fastest.map((model) => model.name))[0];
}

export function createOllamaSetupModelLookup(
  models: readonly ModelDefinitionConfig[],
  baseUrl: string,
) {
  // Tags are local to a server. Prefer an authored exact ID, then the first
  // equivalent bare or :latest tag in config order.
  const exact = new Map<string, ModelDefinitionConfig>();
  const aliases = new Map<string, ModelDefinitionConfig>();
  for (const model of models) {
    if (model.baseUrl && resolveOllamaApiBase(model.baseUrl.trim()) !== baseUrl) {
      continue;
    }
    if (!exact.has(model.id)) {
      exact.set(model.id, model);
    }
    const key = getOllamaLatestDedupeKey(model.id);
    if (!aliases.has(key)) {
      aliases.set(key, model);
    }
  }
  return (id: string) => exact.get(id) ?? aliases.get(getOllamaLatestDedupeKey(id));
}

type OllamaSetupLimits = {
  configuredModel?: ModelDefinitionConfig;
  providerApi?: ModelDefinitionConfig["api"];
  providerMaxTokens?: number;
};

export function applyOllamaSetupLimits(
  model: ModelDefinitionConfig,
  baseUrl: string,
  limits: OllamaSetupLimits,
): ModelDefinitionConfig {
  const { configuredModel, providerApi, providerMaxTokens } = limits;
  // The provider switches to native, but an explicit adapter on the selected
  // row still wins. Never transfer options between different transports.
  const api = configuredModel?.id === model.id ? configuredModel.api : undefined;
  const sameAdapter = (configuredModel?.api ?? providerApi ?? "ollama") === (api ?? "ollama");
  const capped = capLocalOllamaModelContext(model, baseUrl);
  const contextTokens =
    (sameAdapter ? configuredModel?.contextTokens : undefined) ?? capped.contextTokens;
  // Setup persists discovery as model config. Apply the provider default
  // before that generated value could take precedence over it on the next run.
  const maxTokens =
    configuredModel?.maxTokens ??
    (providerMaxTokens === undefined
      ? capped.maxTokens
      : Math.min(
          providerMaxTokens,
          capped.contextWindow ?? providerMaxTokens,
          contextTokens ?? providerMaxTokens,
        ));
  return {
    ...capped,
    // Auth patches merge by ID. Write even absent settings so a tag reused
    // on another server cannot pick up its former endpoint or options.
    api: api ?? capped.api,
    baseUrl: configuredModel?.id === model.id ? configuredModel.baseUrl : capped.baseUrl,
    params: sameAdapter ? (configuredModel?.params ?? capped.params) : undefined,
    contextTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

export function buildAppGuidedOllamaModel(
  params: OllamaSetupLimits & {
    baseUrl: string;
    model: OllamaTagModel;
    showInfo: OllamaModelShowInfo;
    configuredCloudModel?: ModelDefinitionConfig;
  },
): ModelDefinitionConfig | undefined {
  const { baseUrl, model, showInfo, configuredCloudModel } = params;
  const contextWindow = showInfo.contextWindow ?? configuredCloudModel?.contextWindow;
  const supportsTools =
    showInfo.capabilities?.includes("tools") ?? configuredCloudModel?.compat?.supportsTools;
  const supportsCompletion =
    showInfo.capabilities?.includes("completion") ?? Boolean(configuredCloudModel);
  if (
    !supportsTools ||
    !supportsCompletion ||
    contextWindow === undefined ||
    contextWindow < OLLAMA_APP_GUIDED_MIN_CONTEXT_TOKENS
  ) {
    return undefined;
  }
  const definition =
    configuredCloudModel ??
    buildOllamaModelDefinition(model.name, contextWindow, showInfo.capabilities, {
      ...showInfo,
      remote: isHostedOllamaCloud(baseUrl) || isOllamaRemoteModel(model),
    });
  return applyOllamaSetupLimits(
    {
      ...definition,
      ...(showInfo.parameterCount !== undefined ? { parameterCount: showInfo.parameterCount } : {}),
      thinkingLevelMap: definition.thinkingLevelMap ?? showInfo.thinkingLevelMap,
      contextWindow,
      compat: { ...definition.compat, supportsTools: true },
    },
    baseUrl,
    params,
  );
}

export function buildOllamaModelsConfig(
  modelNames: string[],
  discoveredModelsByName?: Map<string, OllamaModelWithContext>,
) {
  return modelNames.flatMap((name) => {
    const discovered = discoveredModelsByName?.get(name);
    if (discovered && isOllamaEmbeddingOnlyModel(discovered)) {
      return [];
    }
    const { parameterCount: _parameterCount, ...model } = buildOllamaModelDefinition(
      name,
      discovered?.contextWindow,
      discovered?.capabilities,
      discovered ? { ...discovered, remote: isOllamaRemoteModel(discovered) } : undefined,
    );
    return [model];
  });
}

export async function inspectOllamaModelsForSetup(
  baseUrl: string,
  models: OllamaModelWithContext[],
  signal?: AbortSignal,
): Promise<{ inspected: OllamaModelWithContext[]; inspectionFailures: string[] }> {
  const apiBase = resolveOllamaApiBase(baseUrl);
  const inspected: OllamaModelWithContext[] = [];
  const inspectionFailures: string[] = [];
  for (let index = 0; index < models.length; index += OLLAMA_TOOLS_SCAN_CONCURRENCY) {
    signal?.throwIfAborted();
    const batch = models.slice(index, index + OLLAMA_TOOLS_SCAN_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (model) => {
        try {
          const showInfo = await readOllamaModelShowInfo(apiBase, model.name, {
            timeoutMs: 3000,
            signal,
            auditContext: "ollama-setup.tools-scan",
          });
          return mergeOllamaModelShowInfo(model, showInfo);
        } catch (error) {
          signal?.throwIfAborted();
          // A failed inspection must not inherit the optimistic tools default
          // reserved for models that were never inspected. Keep the failure
          // distinct from authoritative empty capabilities so name-based
          // reasoning detection still applies.
          inspectionFailures.push(`${model.name}: ${formatErrorMessage(error)}`);
          return mergeOllamaModelShowInfo(model, { showInspectionFailed: true });
        }
      }),
    );
    inspected.push(...results);
  }
  return { inspected, inspectionFailures };
}

export async function discoverOllamaModelsForSetup(params: {
  baseUrl: string;
  includeRemoteModels?: boolean;
  inspectTools?: boolean;
  discoveryMode?: "strict";
  signal?: AbortSignal;
}) {
  const { reachable, models: listedModels } = await fetchOllamaModels(params.baseUrl, {
    signal: params.signal,
    discoveryMode: params.discoveryMode,
  });
  // Filter before probe caps so remote stubs cannot crowd out Local only models.
  const models =
    params.includeRemoteModels === false
      ? listedModels.filter((model) => !isOllamaRemoteModel(model))
      : listedModels;
  const firstModels = models.slice(0, OLLAMA_CONTEXT_ENRICH_LIMIT);
  const inspection: { inspected: OllamaModelWithContext[]; inspectionFailures: string[] } =
    !reachable
      ? { inspected: [], inspectionFailures: [] }
      : params.inspectTools
        ? await inspectOllamaModelsForSetup(params.baseUrl, firstModels, params.signal)
        : {
            inspected: await enrichOllamaModelsWithContext(params.baseUrl, firstModels, {
              signal: params.signal,
            }),
            inspectionFailures: [],
          };
  if (
    params.inspectTools &&
    !inspection.inspected.some(isOllamaToolsCapableModel) &&
    models.length > OLLAMA_CONTEXT_ENRICH_LIMIT
  ) {
    const remainingScan = await inspectOllamaModelsForSetup(
      params.baseUrl,
      models.slice(OLLAMA_CONTEXT_ENRICH_LIMIT),
      params.signal,
    );
    inspection.inspected.push(...remainingScan.inspected);
    inspection.inspectionFailures.push(...remainingScan.inspectionFailures);
  }
  return {
    reachable,
    models,
    inspectedModels: inspection.inspected,
    discoveredModelsByName: new Map(inspection.inspected.map((model) => [model.name, model])),
    inspectionFailures: inspection.inspectionFailures,
    hasToolsCapableModel: inspection.inspected.some(isOllamaToolsCapableModel),
  };
}

export function selectAppGuidedOllamaCandidates(
  installedModels: readonly OllamaTagModel[],
  availableModelNames: string[],
  requestedConfiguredModel?: ModelDefinitionConfig,
) {
  // Setup already knows its eligible names. Scanning the general catalog first
  // makes idle models consume its deadline and can hide a resident model past its cap.
  const candidateIds = installedModels
    .filter((candidate) => findAvailableOllamaModelName(candidate.name, availableModelNames))
    .map((candidate) => candidate.name);
  // Hosted routes may use the static definition from explicit cloud setup;
  // local models must still exist in /api/tags before activation.
  const configuredCloudModel =
    requestedConfiguredModel && isOllamaCloudModel(requestedConfiguredModel.id)
      ? requestedConfiguredModel
      : undefined;
  if (configuredCloudModel && !candidateIds.includes(configuredCloudModel.id)) {
    candidateIds.push(configuredCloudModel.id);
  }
  return { candidateIds: orderPreferredOllamaModelIds(candidateIds), configuredCloudModel };
}

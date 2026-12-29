import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveProviderThinkingLevel, type ThinkLevel } from "../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { resolveContextTokensForModel } from "../context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { findModelCatalogEntry, modelSupportsInput } from "../model-catalog-lookup.js";
import { loadManifestModelCatalog, overlayConfiguredModelCatalog } from "../model-catalog.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import { resolveModelContextWindowProfile } from "../model-context-window.js";
import type { RunCliAgentParams } from "./types.js";

function resolveCliCatalogCapabilities(params: {
  catalog: ModelCatalogEntry[];
  provider: string;
  modelProvider?: string;
  modelId: string;
  normalizedModel: string;
  agentRuntime: string;
  thinkLevel?: ThinkLevel;
}) {
  const providers = uniqueStrings(
    [params.provider, params.modelProvider].filter((provider): provider is string =>
      Boolean(provider),
    ),
  );
  const models = uniqueStrings([params.modelId, params.normalizedModel]);
  let thinkingEntry: ModelCatalogEntry | undefined;
  let selectableContextEntry: ModelCatalogEntry | undefined;
  for (const provider of providers) {
    for (const modelId of models) {
      const entry = findModelCatalogEntry(params.catalog, { provider, modelId });
      thinkingEntry ??= entry;
      if (entry?.contextWindows?.length) {
        selectableContextEntry = entry;
        break;
      }
    }
    if (selectableContextEntry) {
      break;
    }
  }
  return {
    selectableContextEntry,
    modelHasVision: thinkingEntry ? modelSupportsInput(thinkingEntry, "image") : undefined,
    providerThinkingLevel: resolveProviderThinkingLevel({
      provider: thinkingEntry?.provider ?? params.modelProvider ?? params.provider,
      model: thinkingEntry?.id ?? params.normalizedModel,
      catalog: params.catalog,
      agentRuntime: params.agentRuntime,
      level: params.thinkLevel,
    }),
  };
}

export function resolveCliModelCapabilities(params: {
  run: Pick<
    RunCliAgentParams,
    | "config"
    | "provider"
    | "modelContextWindow"
    | "modelContextTokens"
    | "contextWindow"
    | "thinkLevel"
  >;
  runConfig: OpenClawConfig;
  workspaceDir: string;
  backend: Pick<ResolvedCliBackend, "id" | "modelProvider">;
  modelId: string;
  normalizedModel: string;
  contextModelIds: string[];
}) {
  const contextModelIds = uniqueStrings(params.contextModelIds);
  const contextTokenCandidates = contextModelIds
    .map((model) =>
      resolveContextTokensForModel({
        cfg: params.run.config,
        provider: params.run.provider,
        modelProvider: params.backend.modelProvider,
        model,
        modelContextWindow: params.run.modelContextWindow,
        modelContextTokens: params.run.modelContextTokens,
        claudeCli1M: params.run.contextWindow === "1m",
        allowAsyncLoad: false,
        allowUnscopedModelLookup: false,
      }),
    )
    .filter((tokens) => tokens !== undefined);
  let modelContextTokens = contextTokenCandidates.length
    ? Math.min(...contextTokenCandidates)
    : DEFAULT_CONTEXT_TOKENS;
  if (params.backend.id === "claude-cli" && params.run.contextWindow === "200k") {
    modelContextTokens = Math.min(modelContextTokens, 200_000);
  }
  const modelCatalog = overlayConfiguredModelCatalog({
    catalog: loadManifestModelCatalog({
      config: params.runConfig,
      workspaceDir: params.workspaceDir,
    }),
    config: params.runConfig,
    workspaceDir: params.workspaceDir,
  });
  const { selectableContextEntry, providerThinkingLevel, modelHasVision } =
    resolveCliCatalogCapabilities({
      catalog: modelCatalog,
      provider: params.run.provider,
      modelProvider: params.backend.modelProvider,
      modelId: params.modelId,
      normalizedModel: params.normalizedModel,
      agentRuntime: params.backend.id,
      thinkLevel: params.run.thinkLevel,
    });
  if (selectableContextEntry) {
    const contextWindowProfile = resolveModelContextWindowProfile({
      catalogEntry: selectableContextEntry,
      selected: params.run.contextWindow,
    });
    if (contextWindowProfile.contextWindow && contextWindowProfile.contextTokens !== undefined) {
      modelContextTokens = Math.min(modelContextTokens, contextWindowProfile.contextTokens);
    }
  }
  const resolvedContextWindowInfo = resolveContextWindowInfo({
    cfg: params.run.config,
    provider: params.run.provider,
    modelId: params.modelId,
    modelContextTokens,
    defaultTokens: DEFAULT_CONTEXT_TOKENS,
  });
  const contextWindowInfo =
    resolvedContextWindowInfo.tokens > modelContextTokens
      ? { tokens: modelContextTokens, source: "model" as const }
      : resolvedContextWindowInfo;
  return { contextWindowInfo, providerThinkingLevel, modelHasVision };
}

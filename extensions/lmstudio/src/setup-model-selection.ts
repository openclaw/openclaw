import {
  selectPreferredLocalModelId,
  type ModelDefinitionConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { LMSTUDIO_DEFAULT_MODEL_ID } from "./defaults.js";
import { resolveLoadedContextWindow, type LmstudioModelWire } from "./models.js";

const LMSTUDIO_APP_GUIDED_MIN_CONTEXT_TOKENS = 16_384;
// The tool-free connection check fits 16K, but the default first chat request does not.
const LMSTUDIO_APP_GUIDED_CHAT_CONTEXT_TOKENS = 32_768;

export function selectDefaultLmstudioModelId(
  discoveredModels: ModelDefinitionConfig[],
): string | undefined {
  const ids = normalizeStringEntries(discoveredModels.map((model) => model.id));
  if (ids.length === 0) {
    return undefined;
  }
  return ids.includes(LMSTUDIO_DEFAULT_MODEL_ID)
    ? LMSTUDIO_DEFAULT_MODEL_ID
    : (selectPreferredLocalModelId(ids) ?? ids[0]);
}

function collectAppGuidedLmstudioModelIds(wireModels: LmstudioModelWire[]): Set<string> {
  return new Set(
    wireModels.flatMap((entry) => {
      const id = entry.key?.trim();
      if (entry.type !== "llm" || entry.capabilities?.trained_for_tool_use !== true || !id) {
        return [];
      }
      const loadedContextWindow = resolveLoadedContextWindow(entry);
      return loadedContextWindow !== null &&
        loadedContextWindow >= LMSTUDIO_APP_GUIDED_MIN_CONTEXT_TOKENS
        ? [id]
        : [];
    }),
  );
}

export function selectAppGuidedLmstudioModel(
  models: ModelDefinitionConfig[],
  wireModels: LmstudioModelWire[],
  requestedModelId?: string,
) {
  const appGuidedModelIds = collectAppGuidedLmstudioModelIds(wireModels);
  const candidates = models.filter((model) => appGuidedModelIds.has(model.id));
  const selectedModelId =
    requestedModelId ??
    selectDefaultLmstudioModelId(
      candidates.filter(
        (model) => (model.contextTokens ?? 0) >= LMSTUDIO_APP_GUIDED_CHAT_CONTEXT_TOKENS,
      ),
    ) ??
    selectDefaultLmstudioModelId(candidates);
  const selectedModel = candidates.find((model) => model.id === selectedModelId);
  if (
    requestedModelId &&
    selectedModel?.contextTokens !== undefined &&
    selectedModel.contextTokens < LMSTUDIO_APP_GUIDED_CHAT_CONTEXT_TOKENS
  ) {
    throw new Error(
      `LM Studio loaded this model with a context length of ${selectedModel.contextTokens.toLocaleString("en-US")} tokens. Reload it with a context length of at least ${LMSTUDIO_APP_GUIDED_CHAT_CONTEXT_TOKENS.toLocaleString("en-US")} tokens, then try again.`,
    );
  }
  return selectedModel;
}

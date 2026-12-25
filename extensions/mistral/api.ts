import { clampThinkingLevel, type Model, type ModelThinkingLevel } from "openclaw/plugin-sdk/llm";
import { MISTRAL_MODEL_TRANSPORT_PATCH } from "openclaw/plugin-sdk/provider-model-shared";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { MISTRAL_BASE_URL } from "./model-definitions.js";
import {
  ENABLED_THINKING_LEVELS,
  resolveMistralReasoningCompat,
  type MistralReasoningModel,
} from "./provider-policy-api.js";

export { buildMistralProvider } from "./provider-catalog.js";
export {
  buildMistralModelDefinition,
  MISTRAL_BASE_URL,
  MISTRAL_DEFAULT_MODEL_ID,
  MISTRAL_DEFAULT_MODEL_REF,
} from "./model-definitions.js";
export { applyMistralConfig, applyMistralProviderConfig } from "./onboard.js";
export {
  MISTRAL_SMALL_LATEST_ID,
  MISTRAL_SMALL_4_ID,
  MISTRAL_MEDIUM_3_5_ID,
} from "./provider-policy-api.js";

export { MISTRAL_MODEL_TRANSPORT_PATCH };

type ThinkingLevelEfforts = Partial<Record<ModelThinkingLevel, string | null>>;

function completeEffortMap(efforts: Record<string, string>) {
  const thinkingLevelMap: ThinkingLevelEfforts = { off: null };
  for (const level of ENABLED_THINKING_LEVELS) {
    thinkingLevelMap[level] = efforts[level] ?? null;
  }
  const listed: Model = {
    id: "mistral-effort-map",
    name: "mistral-effort-map",
    provider: "mistral",
    api: "openai-completions",
    baseUrl: MISTRAL_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
    thinkingLevelMap,
  };
  const completed = { ...efforts };
  const unlisted: ModelThinkingLevel[] = [];
  for (const level of ENABLED_THINKING_LEVELS) {
    if (efforts[level] !== undefined) {
      continue;
    }
    const nearest = clampThinkingLevel(listed, level);
    const effort = nearest === "off" ? undefined : thinkingLevelMap[nearest];
    if (typeof effort === "string") {
      completed[level] = effort;
    } else {
      unlisted.push(level);
    }
  }
  return { completed, unlisted };
}

function sameValue(left: unknown, right: unknown): boolean {
  const leftRecord = asOptionalObjectRecord(left);
  const rightRecord = asOptionalObjectRecord(right);
  if (!leftRecord || !rightRecord) {
    return left === right;
  }
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => leftRecord[key] === rightRecord[key])
  );
}

function resolveMistralModelPatch(model: MistralReasoningModel) {
  const { reasoningEffortMap, ...reasoning } = resolveMistralReasoningCompat(model);
  const accepted = asOptionalObjectRecord(model.compat)?.supportedReasoningEfforts;
  const effortMap =
    reasoningEffortMap && !Array.isArray(accepted)
      ? completeEffortMap(reasoningEffortMap)
      : undefined;
  return {
    compat: {
      ...MISTRAL_MODEL_TRANSPORT_PATCH,
      ...reasoning,
      ...(reasoningEffortMap
        ? { reasoningEffortMap: effortMap?.completed ?? reasoningEffortMap }
        : {}),
    },
    unlisted: effortMap?.unlisted ?? [],
  };
}

export function resolveMistralCompatPatch(model: MistralReasoningModel) {
  return resolveMistralModelPatch(model).compat;
}

export function applyMistralModelCompat<T extends MistralReasoningModel>(model: T): T {
  const compat = asOptionalObjectRecord(model.compat);
  const thinkingLevelMap = asOptionalObjectRecord(model.thinkingLevelMap);
  const patch = resolveMistralModelPatch(model);
  if (
    Object.entries(patch.compat).every(([key, value]) => sameValue(compat?.[key], value)) &&
    patch.unlisted.every((level) => thinkingLevelMap?.[level] === null)
  ) {
    return model;
  }
  return {
    ...model,
    compat: { ...compat, ...patch.compat },
    ...(patch.unlisted.length > 0
      ? {
          thinkingLevelMap: {
            ...thinkingLevelMap,
            ...Object.fromEntries(patch.unlisted.map((level) => [level, null])),
          },
        }
      : {}),
  };
}

import type { Model, ModelThinkingLevel } from "openclaw/plugin-sdk/llm";
import {
  normalizeOllamaCloudModelId,
  OLLAMA_DEFAULT_CONTEXT_WINDOW,
  OLLAMA_DEFAULT_COST,
} from "./defaults.js";

const OLLAMA_THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type OllamaThinkValue = boolean | (typeof OLLAMA_THINKING_EFFORTS)[number];

export function readOllamaThinkingMapValue(value: string | null | undefined) {
  return value === "false"
    ? false
    : value === "true"
      ? true
      : OLLAMA_THINKING_EFFORTS.find((effort) => effort === value);
}

export async function buildOllamaThinkingLevelMap(
  modelId: string,
  thinking: unknown,
): Promise<Model["thinkingLevelMap"]> {
  if (
    !thinking ||
    typeof thinking !== "object" ||
    !("values" in thinking) ||
    !Array.isArray(thinking.values)
  ) {
    return undefined;
  }
  const values: unknown[] = thinking.values;
  const levels: ModelThinkingLevel[] = ["off", ...OLLAMA_THINKING_EFFORTS];
  const nativeMap = Object.fromEntries(
    levels.map((level) => [
      level,
      level === "off"
        ? values.includes(false)
          ? "false"
          : null
        : values.includes(level)
          ? level
          : level === "low" && values.includes(true)
            ? "true"
            : null,
    ]),
  );
  if (!Object.values(nativeMap).some((value) => value !== null)) {
    return undefined;
  }
  const { clampThinkingLevel } = await import("openclaw/plugin-sdk/llm");
  const model: Model = {
    id: modelId,
    name: modelId,
    provider: "ollama",
    api: "ollama",
    baseUrl: "",
    reasoning: true,
    input: ["text"],
    cost: OLLAMA_DEFAULT_COST,
    contextWindow: OLLAMA_DEFAULT_CONTEXT_WINDOW,
    maxTokens: OLLAMA_DEFAULT_CONTEXT_WINDOW,
    thinkingLevelMap: nativeMap,
  };
  return {
    ...Object.fromEntries(
      levels.map((level) => [level, nativeMap[clampThinkingLevel(model, level)]]),
    ),
    minimal: nativeMap.minimal,
    xhigh: nativeMap.xhigh,
  };
}

const OLLAMA_CLOUD_FULL_THINKING_EFFORT_MODEL_IDS = new Set([
  "deepseek-v4-flash",
  "deepseek-v4-pro",
  "deepseek-v4.1-flash",
  "glm-5.2",
  "glm-5.3",
  "glm-5.3-flash",
  "kimi-k3",
]);

export function supportsOllamaCloudFullThinkingEffort(modelId: string): boolean {
  return OLLAMA_CLOUD_FULL_THINKING_EFFORT_MODEL_IDS.has(normalizeOllamaCloudModelId(modelId));
}

const OLLAMA_CLOUD_THINKING_FLOOR_MODEL_IDS = new Set(["glm-5.3", "glm-5.3-flash"]);

export function applyOllamaThinkingFloor(
  payload: unknown,
  model: Pick<Model, "id" | "thinkingLevelMap">,
): unknown {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("think" in payload) ||
    payload.think !== false
  ) {
    return payload;
  }
  const floor =
    readOllamaThinkingMapValue(model.thinkingLevelMap?.off) ??
    (OLLAMA_CLOUD_THINKING_FLOOR_MODEL_IDS.has(normalizeOllamaCloudModelId(model.id))
      ? "low"
      : false);
  return floor === false ? payload : { ...payload, think: floor };
}

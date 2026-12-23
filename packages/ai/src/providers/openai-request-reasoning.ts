import {
  MODEL_CATALOG_THINKING_LEVELS,
  resolveOpenAIThinkingApi,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { clampThinkingLevel } from "../model-utils.js";
import {
  detectOpenAICompletionsCompat,
  isNativeOpenAIEndpoint,
  resolveOpenAIRequestReasoningEfforts,
} from "../transports/openai-completions-compat.js";
import { resolveOpenAIReasoningEffortMap } from "../transports/openai-reasoning-compat.js";
import type { Api, Model, ModelThinkingLevel, SimpleStreamOptions } from "../types.js";
import {
  normalizeOpenAIReasoningEffort,
  resolveOpenAIReasoningEffortForModel,
  resolveOpenAIReasoningEffortMapping,
  supportsOpenAIReasoningEffort,
} from "./openai-reasoning-effort.js";

export type OpenAIRequestReasoningEffort = ModelThinkingLevel | "none";

// These formats send a switch instead of an effort. A chat template can
// additionally encode a scalar when the endpoint lists its accepted values.
export function usesOpenAICompletionsThinkingSwitch(
  model: Pick<Model, "provider" | "id" | "reasoning"> & { compat?: unknown; baseUrl?: string },
  resolvedFormat?: string,
): boolean {
  const settings = asOptionalObjectRecord(model.compat);
  const efforts = settings?.supportedReasoningEfforts;
  const format = resolvedFormat ?? settings?.thinkingFormat;
  if (format === "qwen" || format === "qwen-chat-template") {
    return format === "qwen" || !(Array.isArray(efforts) && efforts.length);
  }
  const noScalar =
    settings?.supportsReasoningEffort === false || (Array.isArray(efforts) && efforts.length === 0);
  if (format && format !== "together") {
    return format === "openrouter" && noScalar;
  }
  // Together always sends a boolean, but a proxy can opt into a scalar
  // alongside it. Use the encoder's endpoint defaults for undeclared fields.
  const { provider, id, reasoning, baseUrl = "" } = model;
  const { defaults } = detectOpenAICompletionsCompat({ provider, id, reasoning, baseUrl });
  const resolved = format ?? defaults.thinkingFormat;
  return resolved === "together"
    ? noScalar ||
        (settings?.supportsReasoningEffort === undefined && !defaults.supportsReasoningEffort)
    : resolved === "openrouter" && noScalar;
}

// Native GPT-6.2 Chat Completions rejects max, including catalog-backed requests.
// Keep the model's max capability for requests routed to Responses.
// https://github.com/QwenLM/qwen-code/issues/18200
export function projectOpenAICompletionsEffort(
  model: Pick<Model, "id" | "provider"> & { baseUrl?: string },
  effort: string,
): string {
  return effort === "max" &&
    isNativeOpenAIEndpoint(model) &&
    /^(?:openai\/)?gpt-6\.2-(?:astra|sol)(?:-\d{4}-\d{2}-\d{2})?$/iu.test(model.id.trim())
    ? "xhigh"
    : effort;
}

export function resolveOpenAISimpleReasoningEffort<TApi extends Api>(
  model: Model<TApi>,
  reasoning: SimpleStreamOptions["reasoning"] | undefined,
): ModelThinkingLevel | undefined {
  return reasoning === undefined ? undefined : clampThinkingLevel(model, reasoning);
}

export function resolveOpenAIRequestReasoning(
  model: Pick<Model, "id" | "provider" | "api" | "reasoning" | "thinkingLevelMap"> & {
    compat?: unknown;
    baseUrl?: string;
  },
  reasoning: string | undefined,
): { effort: string | undefined; thinkingEnabled: boolean | undefined } {
  const requested = normalizeOpenAIReasoningEffort(reasoning ?? "off");
  const modelLevel = MODEL_CATALOG_THINKING_LEVELS.find((candidate) => candidate === requested);
  const modelMapped = modelLevel ? model.thinkingLevelMap?.[modelLevel] : undefined;
  const mapped =
    modelMapped === null
      ? null
      : (resolveOpenAIReasoningEffortMapping(requested, resolveOpenAIReasoningEffortMap(model)) ??
        modelMapped);
  const intent =
    mapped !== undefined ? mapped?.trim() : reasoning === undefined ? undefined : requested;
  const normalizedIntent = normalizeOpenAIReasoningEffort(intent ?? "off");
  const disabled = requested === "off" || requested === "none";
  const supported = resolveOpenAIRequestReasoningEfforts(model, requested);
  const effort =
    !model.reasoning || supported?.length === 0 || intent === undefined
      ? undefined
      : supported === undefined
        ? disabled && mapped === undefined
          ? undefined
          : intent
        : resolveOpenAIReasoningEffortForModel({
            model,
            effort: requested,
            fallbackMap: { [requested]: intent },
          });
  return {
    effort:
      effort === "none" &&
      resolveOpenAIThinkingApi(model.api) === "openai-chatgpt-responses" &&
      !supportsOpenAIReasoningEffort(
        model.id === "gpt-6-sol" || model.id === "gpt-6-luna"
          ? model
          : { compat: model.compat, thinkingLevelMap: model.thinkingLevelMap },
        "none",
      )
        ? undefined
        : effort,
    thinkingEnabled:
      intent === undefined
        ? undefined
        : model.reasoning && normalizedIntent !== "off" && normalizedIntent !== "none",
  };
}

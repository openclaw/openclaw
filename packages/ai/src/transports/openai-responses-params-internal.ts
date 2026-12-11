import type { Context, Model } from "@openclaw/llm-core";
import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ResponseInput, ResponseInputItem } from "openai/resources/responses/responses.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { resolveCacheRetention } from "../providers/cache-retention.js";
import { resolveOpenAIPromptCacheParams } from "../providers/openai-prompt-cache.js";
import {
  isOpenAIGpt6Model,
  supportsOpenAITemperature,
} from "../providers/openai-reasoning-effort.js";
import {
  resolveOpenAISimpleReasoningEffort,
  resolveOpenAIRequestReasoning,
} from "../providers/openai-request-reasoning.js";
import { resolveOpenAIResponsesTextFormat } from "../providers/openai-response-format.js";
import { prepareResponsesTools } from "../providers/openai-responses-tools.js";
import { reconcileOpenAIResponsesToolChoice } from "../providers/openai-tool-projection.js";
import { resolveOpenAIStrictToolSetting } from "../providers/openai-tool-schema.js";
import { hasResponsesWebSearchTool } from "../providers/openai-web-search-tools.js";
import { clampMaxTokensToModel } from "../providers/simple-options.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import { hasMutableModelPayloadHook } from "./model-request-body.js";
import { usesNativeOpenAICodexResponsesBackend } from "./openai-completions-compat.js";
import {
  OPENAI_CODEX_RESPONSES_DEFAULT_INSTRUCTIONS,
  OPENAI_CODEX_RESPONSES_EMPTY_INPUT_TEXT,
  OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
  RESPONSES_SYSTEM_PROMPT,
  type OpenAIResponsesOptions,
  type OpenAIResponsesRequestParams,
} from "./openai-responses-contracts.js";
import type { OpenAIResponsesReplayMode } from "./openai-responses-item-recovery.js";
import {
  applyOpenAIResponsesPayloadPolicy,
  resolveOpenAIResponsesPayloadPolicy,
} from "./openai-responses-payload-policy.js";
import {
  buildResponsesInputMessage,
  convertResponsesMessages,
} from "./openai-responses-replay-internal.js";
import { getCompat } from "./openai-transport-params.js";
import { resolvePromptCacheKey } from "./openai-transport-shared.js";

const OPENAI_CODEX_RESPONSES_UNSUPPORTED_PARAMS = [
  "max_output_tokens",
  "metadata",
  "prompt_cache_retention",
  "prompt_cache_options",
  "service_tier",
  "temperature",
  "top_p",
] as const;

function stripOpenAICodexResponsesUnsupportedTextFields(params: Record<string, unknown>): void {
  const text = params.text;
  if (!text || typeof text !== "object" || Array.isArray(text)) {
    return;
  }
  const sanitizedText = { ...(text as Record<string, unknown>) };
  delete sanitizedText.format;
  if (Object.keys(sanitizedText).length > 0) {
    params.text = sanitizedText;
  } else {
    delete params.text;
  }
}

export function sanitizeOpenAICodexResponsesParams<T extends Record<string, unknown>>(
  model: Model,
  params: T,
): T {
  if (!usesNativeOpenAICodexResponsesBackend(model)) {
    return params;
  }
  for (const key of OPENAI_CODEX_RESPONSES_UNSUPPORTED_PARAMS) {
    delete params[key];
  }
  Object.assign(params, { store: false });
  stripOpenAICodexResponsesUnsupportedTextFields(params);
  return params;
}

function buildOpenAIResponsesInstructionsText(context: Context): string | undefined {
  if (!context.systemPrompt) {
    return undefined;
  }
  return prepareSystemPrompt(context.systemPrompt, context.preparedSystemPrompt).instructions;
}

function isInputMessage(item: ResponseInput[number]): item is ResponseInputItem.Message {
  return "role" in item && item.type === "message" && Array.isArray(item.content);
}

function relocateResponsesRuntimeFacts(
  context: Context,
  messages: ResponseInput,
): string | undefined {
  const relocation = context.systemPrompt
    ? prepareSystemPrompt(context.systemPrompt, context.preparedSystemPrompt).relocation
    : undefined;
  const userIndex = messages.findIndex((item) => isInputMessage(item) && item.role === "user");
  const user = messages[userIndex];
  if (!relocation || !user || !isInputMessage(user)) {
    return undefined;
  }
  messages[userIndex] = {
    ...user,
    content: [...user.content, { type: "input_text", text: relocation.relocatable }],
  };
  const promptIndex = messages.findIndex((item) => RESPONSES_SYSTEM_PROMPT in item);
  const prompt = messages[promptIndex];
  if (prompt && isInputMessage(prompt)) {
    messages[promptIndex] = {
      ...prompt,
      content: [{ type: "input_text", text: relocation.remainingPrompt }],
    };
  }
  return relocation.remainingPrompt;
}

export function buildOpenAIResponsesParams(
  model: Model,
  context: Context,
  options: OpenAIResponsesOptions | undefined,
  metadata?: Record<string, string>,
  replayMode?: OpenAIResponsesReplayMode,
  onItemRecovery?: () => void,
) {
  const payloadPolicy = resolveOpenAIResponsesPayloadPolicy(model, {
    storeMode: "transport-default",
  });
  const policyAllowsReplayIds =
    payloadPolicy.explicitStore !== false && !payloadPolicy.shouldStripStore;
  const replayResponsesItemIds =
    !usesNativeOpenAICodexResponsesBackend(model) &&
    (options?.replayResponsesItemIds ?? policyAllowsReplayIds);
  const conversion = {
    includeSystemPrompt: !payloadPolicy.usesInstructionsField,
    replayPersistentTiming: Boolean(
      options?.persistentReasoning &&
      !options.persistentReasoning.started &&
      options[PROVIDER_STATE_SCOPE] &&
      context.messages.at(-1)?.role === "user" &&
      context.messages.findLast((message) => message.role === "assistant")?.stopReason === "stop",
    ),
    replayResponsesItemIds,
    authProfileId: options?.authProfileId,
    mutableInput: hasMutableModelPayloadHook(options?.onPayload),
    sessionId: options?.sessionId,
    replayMode,
    onItemRecovery,
  };
  const messages = convertResponsesMessages(
    model,
    context,
    OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
    conversion,
  );
  // The Responses API rejects an empty `input` array; when the only content
  // for this turn was the system prompt (now carried by `instructions`
  // instead), inject a placeholder input item so the request stays valid.
  if (messages.length === 0 && context.systemPrompt) {
    const text = buildOpenAIResponsesInstructionsText(context);
    if (!text) {
      throw new Error(
        "OpenAI Responses requires non-empty input when only systemPrompt is provided.",
      );
    }
    messages.push(
      buildResponsesInputMessage("user", [
        { type: "input_text", text: OPENAI_CODEX_RESPONSES_EMPTY_INPUT_TEXT },
      ]),
    );
  }
  const cacheRetention = resolveCacheRetention(options?.cacheRetention);
  const compat = getCompat(model);
  const promptCacheKey = compat.supportsPromptCacheKey
    ? resolvePromptCacheKey(options, cacheRetention)
    : undefined;
  // Routes that support and cache instructions carry the system prompt there.
  // Other routes embed it in input, where a changed prompt ends continuation.
  const relocatedInstructions = relocateResponsesRuntimeFacts(context, messages);
  let instructions = payloadPolicy.usesInstructionsField
    ? (relocatedInstructions ?? buildOpenAIResponsesInstructionsText(context))
    : undefined;
  if (payloadPolicy.usesInstructionsField && (!instructions || instructions.trim().length === 0)) {
    instructions = usesNativeOpenAICodexResponsesBackend(model)
      ? OPENAI_CODEX_RESPONSES_DEFAULT_INSTRUCTIONS
      : undefined;
  }
  const params: OpenAIResponsesRequestParams = {
    model: model.id,
    input: messages,
    stream: true,
    prompt_cache_key: promptCacheKey,
    ...resolveOpenAIPromptCacheParams(
      model,
      cacheRetention,
      compat,
      options?.promptCacheTtl,
      options?.cachePrewarm,
    ),
    ...(instructions ? { instructions } : {}),
    ...(metadata ? { metadata } : {}),
  };
  const effectiveMaxTokens = options?.maxTokens || model.maxTokens;
  if (effectiveMaxTokens) {
    // Responses rejects output budgets below 16 tokens.
    params.max_output_tokens = clampMaxTokensToModel(model, Math.max(effectiveMaxTokens, 16));
  }
  if (options?.temperature !== undefined && supportsOpenAITemperature(model)) {
    params.temperature = options.temperature;
  }
  // Native GPT-6 rejects top_p; Azure deployments retain their configured sampling.
  if (
    options?.topP !== undefined &&
    (!isOpenAIGpt6Model(model) || resolveOpenAIThinkingApi(model.api) === "azure-openai-responses")
  ) {
    params.top_p = options.topP;
  }
  if (options?.responseFormat !== undefined) {
    params.text = {
      ...params.text,
      format: resolveOpenAIResponsesTextFormat(options.responseFormat),
    };
  }
  if (options?.serviceTier !== undefined && payloadPolicy.allowsServiceTier) {
    params.service_tier = options.serviceTier;
  }
  if (context.tools) {
    const tools = context.tools;
    const strict = resolveOpenAIStrictToolSetting(compat);
    const { projection, tools: converted } = prepareResponsesTools(
      tools,
      strict,
      model,
      conversion.mutableInput,
    );
    if (
      converted.length > 0 ||
      (projection.inputToolCount === 0 && projection.diagnostics.length === 0)
    ) {
      params.tools = converted;
    }
    if (options?.toolChoice) {
      const toolChoice = reconcileOpenAIResponsesToolChoice(options.toolChoice, projection);
      if (toolChoice !== undefined) {
        params.tool_choice = toolChoice;
      }
    }
  }
  if (model.reasoning) {
    const reasoning = options?.reasoning;
    const requestedEffort =
      options?.reasoningEffort ??
      (reasoning === "none" ? "none" : resolveOpenAISimpleReasoningEffort(model, reasoning)) ??
      (options?.reasoningSummary ? "high" : payloadPolicy.defaultManagedReasoningEffort);
    const resolvedEffort =
      requestedEffort === undefined
        ? undefined
        : resolveOpenAIRequestReasoning(model, requestedEffort).effort;
    if (resolvedEffort !== undefined) {
      let effort = resolvedEffort;
      if (effort === "minimal" && hasResponsesWebSearchTool(params.tools)) {
        for (const candidate of ["low", "medium", "high"] as const) {
          const resolved = resolveOpenAIRequestReasoning(model, candidate).effort;
          if (resolved && resolved !== "none" && resolved !== "minimal") {
            effort = resolved;
            break;
          }
        }
      }
      const summary =
        effort !== "none" &&
        (options?.reasoningEffort || options?.reasoning || options?.reasoningSummary !== undefined)
          ? options.reasoningSummary === undefined
            ? "auto"
            : options.reasoningSummary
          : undefined;
      params.reasoning = { effort, ...(summary !== undefined ? { summary } : {}) };
      if (summary !== undefined) {
        params.include = ["reasoning.encrypted_content"];
      }
    }
  }
  applyOpenAIResponsesPayloadPolicy(params, payloadPolicy);
  return sanitizeOpenAICodexResponsesParams(model, params);
}

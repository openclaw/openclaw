import type { Context, Model } from "@openclaw/llm-core";
import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ResponseInput, ResponseInputItem } from "openai/resources/responses/responses.js";
import { getAiTransportHost } from "../host.js";
import { preparedRequestSuffix } from "../provider-options.js";
import { PROVIDER_MODEL_INPUT } from "../provider-types.js";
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
import { resolveOpenAIResponsesCacheRetention } from "../providers/openai-responses-cache-retention.js";
import { prepareResponsesTools } from "../providers/openai-responses-tools.js";
import { reconcileOpenAIResponsesToolChoice } from "../providers/openai-tool-projection.js";
import { hasResponsesWebSearchTool } from "../providers/openai-web-search-tools.js";
import {
  clampMaxTokensToModel,
  resolvePositiveModelMaxTokens,
} from "../providers/simple-options.js";
import { prepareSystemPrompt } from "../utils/system-prompt-cache-boundary.js";
import { hasMutableModelPayloadHook } from "./model-request-body.js";
import {
  isNativeOpenAIEndpoint,
  usesNativeOpenAICodexResponsesBackend,
} from "./openai-completions-compat.js";
import {
  OPENAI_CODEX_RESPONSES_DEFAULT_INSTRUCTIONS,
  OPENAI_CODEX_RESPONSES_EMPTY_INPUT_TEXT,
  OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
  RESPONSES_SYSTEM_PROMPT,
  type OpenAIResponsesOptions,
  type OpenAIResponsesRequestParams,
} from "./openai-responses-contracts.js";
import {
  assertCompactedDeadlineRebuild,
  captureCompactedDeadlineEvidence,
} from "./openai-responses-input-replay.js";
import type { OpenAIResponsesReplayMode } from "./openai-responses-item-recovery.js";
import { projectedJsonEqual } from "./openai-responses-json-projection.js";
import {
  applyOpenAIResponsesPayloadPolicy,
  readCompatPayloadBoolean,
  resolveOpenAIResponsesPayloadPolicy,
} from "./openai-responses-payload-policy.js";
import {
  buildResponsesInputMessage,
  convertResponsesMessages,
} from "./openai-responses-replay-internal.js";
import {
  cloneResponsesInputForPayloadHook,
  resolveCodexInstructionsField,
} from "./openai-responses-replay-messages-internal.js";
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

function responsesInputOptions(
  model: Model,
  options: OpenAIResponsesOptions | undefined,
  payloadPolicy = resolveOpenAIResponsesPayloadPolicy(model, { storeMode: "transport-default" }),
) {
  const policyAllowsReplayIds =
    payloadPolicy.explicitStore !== false && !payloadPolicy.shouldStripStore;
  const nativeCodex = usesNativeOpenAICodexResponsesBackend(model);
  const replayResponsesItemIds =
    !nativeCodex && (options?.replayResponsesItemIds ?? policyAllowsReplayIds);
  return {
    providerInput: options?.[PROVIDER_MODEL_INPUT],
    includeSystemPrompt: nativeCodex
      ? !resolveCodexInstructionsField(model, nativeCodex, payloadPolicy.usesInstructionsField)
      : !payloadPolicy.usesInstructionsField,
    replayResponsesItemIds,
    authProfileId: options?.authProfileId,
    mutableInput: hasMutableModelPayloadHook(options?.onPayload),
    sessionId: options?.sessionId,
  };
}

export type TakeCompactedInput = (
  model: Model,
  context: Context,
  options: ReturnType<typeof responsesInputOptions>,
  onItemRecovery?: () => void,
) => ResponseInput | undefined;

export function prepareCompactedInput(
  model: Model,
  context: Context,
  options: OpenAIResponsesOptions,
  timingIds: ReadonlySet<string>,
  newInput?: boolean,
) {
  const conversion = responsesInputOptions(model, options);
  const host = getAiTransportHost();
  const source = context.messages.map((message) =>
    host.immutableData?.isDeeplyFrozenPlainData(message)
      ? message
      : cloneResponsesInputForPayloadHook(message),
  );
  const prompt = context.systemPrompt;
  const prepared = context.preparedSystemPrompt;
  let recovered = false;
  const completedReplies = new Map<ResponseInputItem, string>();
  const input = convertResponsesMessages(model, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
    ...conversion,
    completedReplies,
    onItemRecovery: () => {
      recovered = true;
    },
  });
  let taken = false;
  const take: TakeCompactedInput = (target, next, actual, onItemRecovery) => {
    if (taken) {
      return undefined;
    }
    taken = true;
    if (
      target !== model ||
      next !== context ||
      host !== getAiTransportHost() ||
      preparedRequestSuffix.has(next) ||
      prompt !== next.systemPrompt ||
      prepared !== next.preparedSystemPrompt ||
      !projectedJsonEqual(source, next.messages) ||
      !projectedJsonEqual(conversion, actual)
    ) {
      return undefined;
    }
    if (recovered) {
      onItemRecovery?.();
    }
    return input;
  };
  return {
    input,
    take,
    evidence: captureCompactedDeadlineEvidence(input, completedReplies, timingIds, newInput),
  };
}

export function resolveResponsesMaxTokens(
  model: Model,
  options?: Pick<OpenAIResponsesOptions, "maxTokens">,
) {
  const requested = options?.maxTokens;
  if (requested) {
    return clampMaxTokensToModel(model, Math.max(requested, 16));
  }
  const modelMaxTokens = resolvePositiveModelMaxTokens(model.maxTokens);
  if (modelMaxTokens === undefined) {
    return undefined;
  }
  return Math.max(modelMaxTokens < 16 && isNativeOpenAIEndpoint(model) ? 16 : 1, modelMaxTokens);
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
  const conversion = responsesInputOptions(model, options, payloadPolicy);
  const prepared = replayMode
    ? undefined
    : options?.takeCompactedInput?.(model, context, conversion, onItemRecovery);
  const admitted = options?.missingCompactedDeadline;
  const completedReplies = !prepared && admitted ? new Map<ResponseInputItem, string>() : undefined;
  const messages =
    prepared ??
    convertResponsesMessages(model, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
      ...conversion,
      replayMode,
      onItemRecovery,
      completedReplies,
    });
  if (admitted && completedReplies) {
    assertCompactedDeadlineRebuild(
      admitted,
      captureCompactedDeadlineEvidence(messages, completedReplies),
    );
  }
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
  const compat = getCompat(model);
  const cacheRetention = resolveOpenAIResponsesCacheRetention(model, options, compat);
  const promptCacheKey = compat.supportsPromptCacheKey
    ? resolvePromptCacheKey(options, cacheRetention)
    : undefined;
  const relocatedInstructions = relocateResponsesRuntimeFacts(context, messages);
  let instructions = !conversion.includeSystemPrompt
    ? (relocatedInstructions ?? buildOpenAIResponsesInstructionsText(context))
    : undefined;
  if (!conversion.includeSystemPrompt && (!instructions || instructions.trim().length === 0)) {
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
  const maxOutputTokens = resolveResponsesMaxTokens(model, options);
  if (maxOutputTokens !== undefined) {
    params.max_output_tokens = maxOutputTokens;
  }
  if (options?.temperature !== undefined && supportsOpenAITemperature(model)) {
    params.temperature = options.temperature;
  }
  if (
    options?.topP !== undefined &&
    (readCompatPayloadBoolean(model.compat, "supportsTopP") !== undefined ||
      !isOpenAIGpt6Model(model) ||
      resolveOpenAIThinkingApi(model.api) === "azure-openai-responses")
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
    const { projection, tools: converted } = prepareResponsesTools(
      tools,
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

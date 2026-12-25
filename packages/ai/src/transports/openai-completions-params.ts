import type { CacheRetention } from "@openclaw/llm-core";
import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringChars,
} from "@openclaw/normalization-core/cjk-chars";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAiTransportHost } from "../host.js";
import { convertMessages } from "../openai-completions-messages.js";
import { measuredRequestPressure, type OpenAICompletionsOptions } from "../provider-options.js";
import {
  PROVIDER_DEFERRED_TOOL_NAMES,
  PROVIDER_MODEL_INPUT,
  type ProviderContext,
  type ProviderModel,
} from "../provider-types.js";
import { resolveCacheRetention } from "../providers/cache-retention.js";
import { prepareOpenAIFunctionTool } from "../providers/openai-function-tool.js";
import { resolveOpenAIPromptCacheParams } from "../providers/openai-prompt-cache.js";
import {
  applyOpenAICompletionsToolReasoning,
  isOpenAIGpt6Model,
  supportsOpenAITemperature,
} from "../providers/openai-reasoning-effort.js";
import {
  resolveOpenAIRequestReasoning,
  resolveOpenAISimpleReasoningEffort,
  resolveOpenAICompletionsSwitchOnly,
} from "../providers/openai-request-reasoning.js";
import {
  resolveOpenAICompletionsResponseFormat,
  shouldOmitOllamaCompatResponseFormat,
} from "../providers/openai-response-format.js";
import {
  projectOpenAITools,
  prepareOpenAITools,
  reconcileOpenAICompletionsToolChoice,
} from "../providers/openai-tool-projection.js";
import {
  prepareOpenAIToolParameterNormalizer,
  resolveOpenAIStrictToolSetting,
} from "../providers/openai-tool-schema.js";
import { withPreparedToolSchemaNormalization } from "../providers/tool-schema-normalization-cache.js";
import { normalizeToolSchema } from "../providers/tool-schema-normalization.js";
import { shortHash } from "../utils/hash.js";
import { promptCachePrewarmRefusal } from "./anthropic-prewarm.js";
import { resolveMaxTokensParam } from "./model-max-tokens-params.js";
import { emitModelTransportDebug } from "./model-transport-debug.js";
import {
  applyCompletionsAnthropicCacheControl,
  resolveCompletionsCacheControl,
} from "./openai-completions-cache-control.js";
import {
  detectOpenAICompletionsCompat,
  isKnownOpenAIEndpoint,
  isNativeOpenAIEndpoint,
  type ResolvedOpenAICompletionsCompat,
} from "./openai-completions-compat.js";
import {
  applyCompletionsReplay,
  COMPLETIONS_REASONING_REPLAY_FIELDS,
} from "./openai-completions-replay.js";
import {
  flattenCompletionMessagesToStringContent,
  stripCompletionMessagesToRoleContent,
} from "./openai-completions-string-content.js";
import { getCompat } from "./openai-transport-params.js";
import {
  log,
  resolvePromptCacheKey,
  sortTransportToolsByName,
  type OpenAIModeModel,
} from "./openai-transport-shared.js";
import { supportsModelTools } from "./transport-utils.js";

const OPENAI_COMPLETIONS_INPUT_TOKEN_SAFETY_MARGIN = 1.25;
const OPENAI_COMPLETIONS_IMAGE_OR_AUDIO_CHAR_ESTIMATE = 8_000;
const OPENAI_COMPLETIONS_VIDEO_CHAR_ESTIMATE = 96_000;
const MIN_USEFUL_OUTPUT_TOKENS = 16;

// Native GPT-6.2 Chat Completions rejects max, including catalog-backed requests.
// Keep the model's max capability for requests routed to Responses.
// https://github.com/QwenLM/qwen-code/issues/18200
function projectOpenAICompletionsEffort(
  model: Pick<OpenAIModeModel, "id" | "provider"> & { baseUrl?: string },
  effort: string,
): string {
  return effort === "max" &&
    isNativeOpenAIEndpoint(model) &&
    /^(?:openai\/)?gpt-6\.2-(?:astra|sol)(?:-\d{4}-\d{2}-\d{2})?$/iu.test(model.id.trim())
    ? "xhigh"
    : effort;
}

// A managed tool turn can leave Chat Completions for Responses. Only
// apply this encoder's switch and effort rules to a request it sent.
export function prepareOpenAICompletionsReasoning(
  model: Parameters<typeof resolveOpenAIRequestReasoning>[0],
  thinkingExplicit?: boolean,
) {
  if (resolveOpenAIThinkingApi(model.api) !== "openai-completions") {
    return undefined;
  }
  return {
    switchOnly: resolveOpenAICompletionsSwitchOnly(model, { thinkingExplicit }),
    projectEffort: (effort: string) => projectOpenAICompletionsEffort(model, effort),
  };
}

function estimateJsonChars(value: unknown, fallback: number): number {
  try {
    return estimateStringChars(JSON.stringify(value));
  } catch {
    return fallback;
  }
}

function estimateOpenAICompletionsInputTokens(payload: {
  messages: unknown[];
  tools?: CompletionsRequest["tools"];
  response_format?: unknown;
}): number {
  let adjustedChars = estimateOpenAICompletionsMessagesChars(payload.messages);
  if (payload.tools?.length) {
    adjustedChars += estimateJsonChars(payload.tools, 1024);
  }
  if (payload.response_format !== undefined) {
    adjustedChars += estimateJsonChars(payload.response_format, 256);
  }
  return Math.ceil(
    (adjustedChars / CHARS_PER_TOKEN_ESTIMATE) * OPENAI_COMPLETIONS_INPUT_TOKEN_SAFETY_MARGIN,
  );
}

function estimateOpenAICompletionsMessagesChars(messages: unknown[]): number {
  let adjustedChars = 0;
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const record = message as Record<string, unknown>;
    adjustedChars += estimateOpenAICompletionsContentChars(record.content);
    for (const field of COMPLETIONS_REASONING_REPLAY_FIELDS) {
      adjustedChars += estimateOpenAICompletionsContentChars(record[field]);
    }
    if (record.tool_calls !== undefined) {
      adjustedChars += estimateJsonChars(record.tool_calls, 256);
    }
  }
  return adjustedChars;
}

function estimateOpenAICompletionsContentChars(value: unknown): number {
  if (typeof value === "string") {
    return estimateStringChars(value);
  }
  if (!Array.isArray(value)) {
    return 0;
  }
  let adjustedChars = 0;
  for (const block of value) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as Record<string, unknown>;
    if (
      record.type === "image_url" ||
      record.type === "input_image" ||
      record.type === "input_audio"
    ) {
      adjustedChars += OPENAI_COMPLETIONS_IMAGE_OR_AUDIO_CHAR_ESTIMATE;
      continue;
    }
    if (record.type === "video_url" || record.type === "input_video") {
      adjustedChars += OPENAI_COMPLETIONS_VIDEO_CHAR_ESTIMATE;
      continue;
    }
    const text = record.text;
    if (typeof text === "string") {
      adjustedChars += estimateStringChars(text);
      continue;
    }
    adjustedChars += estimateJsonChars(block, 256);
  }
  return adjustedChars;
}

function convertTools(
  tools: NonNullable<ProviderContext["tools"]>,
  compat: ResolvedOpenAICompletionsCompat,
  model: OpenAIModeModel,
  mode: "direct" | "managed",
  mutableParameters: boolean,
) {
  const prepared = mode === "managed" ? prepareOpenAITools(tools) : undefined;
  const projection = prepared?.projection ?? projectOpenAITools(tools);
  const convert = () => {
    const strict = resolveOpenAIStrictToolSetting(compat);
    const normalizeParameters = prepareOpenAIToolParameterNormalizer(model.compat, mode);
    return {
      projection,
      tools: sortTransportToolsByName(projection.tools).map((tool) => {
        const parameters = compat.requiresTypedUnionBranches
          ? normalizeToolSchema(tool.parameters, "moonshot")
          : tool.parameters;
        return prepareOpenAIFunctionTool(
          tool.name,
          tool.description,
          normalizeParameters(parameters),
          strict,
          mutableParameters,
        ).completions;
      }),
    };
  };
  return prepared ? withPreparedToolSchemaNormalization(prepared.schemas, convert) : convert();
}

export function buildOpenAICompletionsParams(
  model: OpenAIModeModel,
  context: ProviderContext,
  options: OpenAICompletionsOptions | undefined,
) {
  return buildOpenAICompletionsRequest(model, context, options, { mode: "managed" });
}

type CompletionsRequest = Record<string, unknown> & {
  model: string;
  messages: unknown[];
  stream: boolean;
  tools?: ReturnType<typeof convertTools>["tools"];
};

const contextOutputBudgets = new WeakMap<
  CompletionsRequest,
  {
    model: string;
    cap: number;
    inputHash: string;
  }
>();

function completionsInputHash(payload: CompletionsRequest): string {
  return shortHash(JSON.stringify([payload.messages, payload.tools, payload.response_format]));
}

/**
 * A one-token read must be free to answer with nothing: a forced tool call or structured answer
 * cannot fit, so those requests are refused before sending, like the native Anthropic transport.
 * Anthropic also derives a thinking budget from the output cap, and a changed thinking budget
 * invalidates message cache breakpoints, so a one-token prewarm of a thinking request would
 * rewrite the history it meant to read.
 */
export function assertCompletionsPrewarmable(
  payload: Record<string, unknown>,
  compat: Pick<ResolvedOpenAICompletionsCompat, "cacheControlFormat">,
): void {
  if (payload.tool_choice === "required" || isRecord(payload.tool_choice)) {
    throw promptCachePrewarmRefusal("a forced tool choice");
  }
  const format = isRecord(payload.response_format) ? payload.response_format.type : undefined;
  if (format === "json_schema" || format === "json_object") {
    throw promptCachePrewarmRefusal("structured output");
  }
  if (compat.cacheControlFormat !== "anthropic") {
    return;
  }
  const reasoning = isRecord(payload.reasoning) ? payload.reasoning : undefined;
  const thinking = isRecord(payload.thinking) ? payload.thinking : undefined;
  const effortOn = (effort: unknown) => typeof effort === "string" && effort !== "none";
  if (
    reasoning?.enabled === true ||
    effortOn(reasoning?.effort) ||
    (typeof reasoning?.max_tokens === "number" && reasoning.max_tokens > 0) ||
    effortOn(payload.reasoning_effort) ||
    thinking?.type === "enabled"
  ) {
    throw promptCachePrewarmRefusal("budget thinking");
  }
}

/** A cache prewarm generates one token: the request's own output cap, else the compat field. */
export function withPrewarmOutputCap<T extends Record<string, unknown>>(
  payload: T,
  field: "max_completion_tokens" | "max_tokens",
): T {
  const present = (["max_tokens", "max_completion_tokens"] as const).filter(
    (key) => payload[key] !== undefined,
  );
  const keys = present.length > 0 ? present : [field];
  return { ...payload, ...Object.fromEntries(keys.map((key) => [key, 1])) };
}

export function resolveCompletionsContextOutputBudget(
  request: CompletionsRequest,
  payload: CompletionsRequest,
): number | undefined {
  const budget = contextOutputBudgets.get(request);
  const limits = [payload.max_tokens, payload.max_completion_tokens].filter(
    (value) => value !== undefined,
  );
  if (
    !budget ||
    payload.model !== budget.model ||
    !Array.isArray(payload.messages) ||
    (payload.tools !== undefined && !Array.isArray(payload.tools)) ||
    limits.length === 0 ||
    limits.some((value) => value !== budget.cap) ||
    completionsInputHash(payload) !== budget.inputHash
  ) {
    return undefined;
  }
  return budget.cap;
}

function resolveProxyContextBudget(
  model: OpenAIModeModel,
  detection: ReturnType<typeof detectOpenAICompletionsCompat> | undefined,
) {
  if (!detection?.capabilities.usesExplicitProxyLikeEndpoint) {
    return undefined;
  }
  const window =
    asPositiveFiniteNumber(model.contextTokens) ?? asPositiveFiniteNumber(model.contextWindow);
  return window === undefined ? undefined : { window, usable: Math.max(0, window - 1) };
}

/** Reads the cap of a finished request. It is ours only in the one field this encoder writes. */
export function readCompletionsOutputCap(model: OpenAIModeModel, payload: CompletionsRequest) {
  const field = getCompat(model).maxTokensField;
  const otherField = field === "max_tokens" ? "max_completion_tokens" : "max_tokens";
  return payload[otherField] === undefined ? payload[field] : undefined;
}

// Limits that servers named when they rejected our cap. For five minutes they can shorten later
// replies, but never refuse a request: the input size is only estimated.
const learnedLimits = new Map<string, { tokens: number; until: number }>();
const limitKey = ({ provider, id, baseUrl }: OpenAIModeModel) =>
  JSON.stringify([provider, id, baseUrl]);

export function readLearnedContextLimit(model: OpenAIModeModel): number | undefined {
  const learned = learnedLimits.get(limitKey(model));
  return learned && Date.now() < learned.until ? learned.tokens : undefined;
}

/** Reads a context rejection of our own cap. Any other error has no `contextWindow`. */
export function resolveContextRejection(
  model: OpenAIModeModel,
  payload: CompletionsRequest | undefined,
  ownCap: number,
  text: string,
  retries: number,
): { contextWindow?: number; cap?: number } {
  const budget = resolveProxyContextBudget(model, detectOpenAICompletionsCompat(model));
  if (!payload || !text || !budget || readCompletionsOutputCap(model, payload) !== ownCap) {
    return {};
  }
  const { contextWindow, inputTokens } = getAiTransportHost().readContextRejection?.(text) ?? {};
  if (!contextWindow) {
    return {};
  }
  learnedLimits.set(limitKey(model), { tokens: contextWindow, until: Date.now() + 5 * 60_000 });
  const input = inputTokens ?? estimateOpenAICompletionsInputTokens(payload);
  const available = Math.min(budget.usable, contextWindow - 1) - input;
  const hasTools = Boolean(payload.tools?.length && payload.tool_choice !== "none");
  const minimum = minimumCompletionsOutput(model.maxTokens, hasTools);
  // If the rejected cap seems to fit, the estimate is too low. Halve the cap, then use the minimum.
  const halved = retries > 1 ? Math.floor(ownCap / 2) : 0;
  const shorter = available < ownCap ? available : halved;
  // Only the server's own count can show that no useful reply fits.
  const useful = inputTokens === undefined ? minimumCompletionsOutput(model.maxTokens, true) : 0;
  const cap = shorter < minimum ? useful : shorter;
  return { contextWindow, cap: cap >= minimum && cap < ownCap ? cap : undefined };
}

function resolveRequestFormat(
  model: OpenAIModeModel,
  format: OpenAICompletionsOptions["responseFormat"],
  supportsSchema: boolean,
  hasTools: () => boolean,
) {
  if (
    !format ||
    shouldOmitOllamaCompatResponseFormat({
      provider: model.provider,
      baseUrl: model.baseUrl,
      hasTools,
    })
  ) {
    return undefined;
  }
  return resolveOpenAICompletionsResponseFormat(format, supportsSchema);
}

function minimumCompletionsOutput(modelMaxTokens: number | undefined, hasTools: boolean) {
  return hasTools
    ? Math.max(MIN_USEFUL_OUTPUT_TOKENS, Math.min(2_048, Math.ceil((modelMaxTokens ?? 0) / 8)))
    : MIN_USEFUL_OUTPUT_TOKENS;
}

export function resolveManagedCompletionsOutput(
  model: OpenAIModeModel,
  requested?: number,
  extraBody?: Readonly<Record<string, unknown>>,
  hasTools = false,
  responseFormat?: OpenAICompletionsOptions["responseFormat"],
) {
  const { maxTokens, modelMaxTokens } = resolveCompletionsMaxTokens(model, requested, "managed");
  const budget = resolveProxyContextBudget(model, detectOpenAICompletionsCompat(model));
  const override = extraBody?.[getCompat(model).maxTokensField];
  const limit = !budget && typeof override === "number" ? override : maxTokens;
  // The encoder checks its own floor before a fixed override reaches the wire.
  // A lower value on the active field needs room for both constraints.
  const lowerOverride =
    typeof override === "number" &&
    override > 0 &&
    limit !== undefined &&
    override < limit &&
    !(extraBody?.max_tokens !== undefined && extraBody.max_completion_tokens !== undefined);
  const reservation = {
    maxTokens: limit,
    contextWindow: budget?.usable,
    ...(budget &&
    limit !== undefined &&
    (lowerOverride ||
      (extraBody?.max_tokens === undefined && extraBody?.max_completion_tokens === undefined))
      ? {
          outputClamp: {
            contextWindow: budget.usable,
            minimumTokens: minimumCompletionsOutput(
              modelMaxTokens,
              hasTools && supportsModelTools(model),
            ),
            ...(lowerOverride ? { fixedTokens: override } : {}),
          },
        }
      : {}),
  };
  if (
    responseFormat &&
    !resolveRequestFormat(
      model,
      responseFormat,
      getCompat(model).supportsJsonSchemaResponseFormat,
      () => hasTools,
    )
  ) {
    return { ...reservation, omitsResponseFormat: true };
  }
  return budget && limit !== undefined ? reservation : limit;
}

function resolveCompletionsMaxTokens(
  model: Pick<OpenAIModeModel, "params" | "maxTokens">,
  requested: number | undefined,
  mode: "direct" | "managed",
) {
  const limit = asPositiveFiniteNumber(model.maxTokens);
  const modelMaxTokens = limit === undefined ? undefined : Math.floor(limit);
  const useDefault = mode === "managed" && !requested;
  const effectiveMaxTokens = useDefault
    ? resolveMaxTokensParam(model.params) || model.maxTokens
    : requested;
  const maxTokens =
    !useDefault &&
    requested !== undefined &&
    modelMaxTokens !== undefined &&
    requested > modelMaxTokens
      ? modelMaxTokens
      : effectiveMaxTokens;
  return { effectiveMaxTokens, maxTokens, modelMaxTokens };
}

export function buildOpenAICompletionsRequest(
  model: OpenAIModeModel,
  context: ProviderContext,
  options: (OpenAICompletionsOptions & { openclawThinkingExplicit?: boolean }) | undefined,
  policy:
    | { mode: "managed" }
    | {
        mode: "direct";
        compat: ResolvedOpenAICompletionsCompat;
        cacheRetention: CacheRetention;
        noTools?: boolean;
      },
): CompletionsRequest {
  let contextOutputCap: number | undefined;
  const resolvedPolicy =
    policy.mode === "direct" ? policy : { ...policy, compat: getCompat(model) };
  const compat = resolvedPolicy.compat;
  const managedCompat = resolvedPolicy.mode === "managed" ? resolvedPolicy.compat : undefined;
  const endpointDetection = detectOpenAICompletionsCompat(model);
  const compatDetection = policy.mode === "managed" ? endpointDetection : undefined;
  const {
    capabilities: { endpointClass },
    route,
  } = endpointDetection;
  const cacheRetention =
    policy.mode === "direct"
      ? policy.cacheRetention
      : resolveCacheRetention(options?.cacheRetention);
  const cacheControl = resolveCompletionsCacheControl(
    compat,
    cacheRetention,
    route.openRouterCache,
  );
  const { markTools } = route;
  const cacheOptOutIndexes = new Set<number>();
  const supportsTools = policy.mode === "direct" ? !policy.noTools : supportsModelTools(model);
  const converted =
    supportsTools && context.tools
      ? convertTools(context.tools, compat, model, policy.mode, Boolean(options?.onPayload))
      : undefined;
  const providerModel: ProviderModel = {
    ...model,
    input: options?.[PROVIDER_MODEL_INPUT] ?? model.input,
    compat,
  };
  const convertedMessages = convertMessages(providerModel, context, compat, {
    cacheOptOutIndexes,
    replayMistralThinking: route.replayMistralThinking,
    googleEndpoint: endpointClass === "google-generative-ai" || endpointClass === "google-vertex",
    supportsTools,
    strictMessageKeys: managedCompat?.strictMessageKeys,
    declaredToolNames: converted?.projection.inputToolCount
      ? new Set([
          ...converted.projection.tools.map((tool) => tool.name),
          ...(options?.[PROVIDER_DEFERRED_TOOL_NAMES] ?? []),
        ])
      : undefined,
    preserveSystemPromptCacheBoundary:
      cacheControl !== undefined &&
      !managedCompat?.requiresStringContent &&
      !compat.cacheControlSystemOnly,
  });
  applyCompletionsReplay(convertedMessages, model, compat);
  if (options?.cachePrewarm) {
    // The prewarm's placeholder is the last cacheable user message (runtime-context carriers
    // after it are already opted out). It is never cached: the checkpoint stays where the
    // next turn reads.
    const placeholder = convertedMessages.findLastIndex(
      (message, index) => message.role === "user" && !cacheOptOutIndexes.has(index),
    );
    if (placeholder >= 0) {
      cacheOptOutIndexes.add(placeholder);
    }
  }
  let messages: unknown[] = convertedMessages;
  if (managedCompat) {
    if (managedCompat.strictMessageKeys) {
      messages = stripCompletionMessagesToRoleContent(messages);
    }
    if (managedCompat.requiresStringContent) {
      messages = flattenCompletionMessagesToStringContent(messages);
    }
  }
  const promptCacheKey = resolvePromptCacheKey(options, cacheRetention);
  const params: CompletionsRequest = {
    model: model.id,
    messages,
    stream: (options?.streaming ?? model.params?.streaming) !== false,
    ...resolveOpenAIPromptCacheParams(model, cacheRetention, compat),
  };
  if (params.stream && compat.supportsUsageInStreaming) {
    params.stream_options = { include_usage: true };
  }
  if (compat.supportsStore) {
    params.store = false;
  }
  if (policy.mode === "direct" || (compat.supportsPromptCacheKey && promptCacheKey)) {
    params.prompt_cache_key = compat.supportsPromptCacheKey ? promptCacheKey : undefined;
  }
  if (options?.temperature !== undefined && supportsOpenAITemperature(model)) {
    params.temperature = options.temperature;
  }
  if (policy.mode === "managed" && options?.topP !== undefined && !isOpenAIGpt6Model(model)) {
    params.top_p = options.topP;
  }
  const responseFormat = resolveRequestFormat(
    model,
    options?.responseFormat,
    compat.supportsJsonSchemaResponseFormat,
    () => Boolean(context.tools?.length),
  );
  if (responseFormat !== undefined) {
    params.response_format = responseFormat;
  }
  if (policy.mode === "managed" && options?.frequencyPenalty !== undefined) {
    params.frequency_penalty = options.frequencyPenalty;
  }
  if (policy.mode === "managed" && options?.presencePenalty !== undefined) {
    params.presence_penalty = options.presencePenalty;
  }
  if (policy.mode === "managed" && options?.seed !== undefined) {
    params[compat.seedField ?? "seed"] = options.seed;
  }
  if (options?.stop !== undefined && options.stop.length > 0) {
    params.stop = options.stop;
  }
  let directToolProjection: ReturnType<typeof projectOpenAITools> | undefined;
  if (supportsTools && converted) {
    if (policy.mode === "direct") {
      directToolProjection = converted.projection;
    }
    const toolChoice =
      policy.mode === "managed" && options?.toolChoice
        ? reconcileOpenAICompletionsToolChoice(options.toolChoice, converted.projection)
        : compatDetection?.capabilities.usesExplicitProxyLikeEndpoint
          ? "auto"
          : undefined;
    if (converted.tools.length > 0) {
      params.tools = converted.tools;
      if (policy.mode === "direct" && params.stream && compat.zaiToolStream) {
        params.tool_stream = true;
      }
      if (toolChoice !== undefined) {
        params.tool_choice = toolChoice;
      }
    }
  }
  if (policy.mode === "direct" && compat.cacheControlFormat === "anthropic") {
    applyCompletionsAnthropicCacheControl(
      params,
      cacheControl ?? null,
      cacheOptOutIndexes,
      markTools,
      true,
      compat.cacheControlSystemOnly,
      compat.cacheControlSharedSystem,
    );
  }
  if (supportsTools && policy.mode === "direct" && options?.toolChoice) {
    const toolChoice = reconcileOpenAICompletionsToolChoice(
      options.toolChoice,
      directToolProjection ?? projectOpenAITools([]),
    );
    if (toolChoice !== undefined && params.tools) {
      params.tool_choice = toolChoice;
    }
  }
  const isOpenRouter = compat.thinkingFormat === "openrouter";
  const usesBinaryOpenRouterThinking =
    isOpenRouter &&
    resolveOpenAICompletionsSwitchOnly(model, { format: compat.thinkingFormat }) === "always";
  const simpleReasoning = options?.reasoning;
  const requestedEffort =
    policy.mode === "direct"
      ? options?.reasoningEffort
      : (options?.reasoningEffort ??
        (simpleReasoning === "none"
          ? "none"
          : resolveOpenAISimpleReasoningEffort(
              { ...model, compat: model.compat ?? undefined },
              simpleReasoning,
            )) ??
        (usesBinaryOpenRouterThinking ? undefined : "high"));
  const thinkingExplicit =
    options?.openclawThinkingExplicit ??
    (options?.reasoningEffort !== undefined || options?.reasoning !== undefined);
  const { effort, thinkingEnabled } = resolveOpenAIRequestReasoning(model, requestedEffort);
  const direct = policy.mode === "direct";
  {
    const { effectiveMaxTokens, maxTokens, modelMaxTokens } = resolveCompletionsMaxTokens(
      model,
      options?.maxTokens,
      policy.mode,
    );
    let clampedMaxTokens = maxTokens;
    const budget = resolveProxyContextBudget(model, compatDetection);
    if (!direct && effectiveMaxTokens && clampedMaxTokens !== effectiveMaxTokens) {
      emitModelTransportDebug(
        log,
        () =>
          `[completions] clamp_max_tokens provider=${model.provider} api=${model.api} ` +
          `model=${model.id} requested=${effectiveMaxTokens} output=${clampedMaxTokens} ` +
          `modelMaxTokens=${modelMaxTokens}`,
      );
    }
    if (budget && clampedMaxTokens !== undefined) {
      const effectiveContextTokens = budget.window;
      const measuredInputTokens =
        params.response_format === undefined
          ? measuredRequestPressure.get(model, context)
          : undefined;
      const estimatedInputTokens =
        measuredInputTokens ?? estimateOpenAICompletionsInputTokens(params);
      const room = (readLearnedContextLimit(model) ?? 0) - 1 - estimatedInputTokens;
      if (room >= 2_048 && room < clampedMaxTokens) {
        clampedMaxTokens = room;
        contextOutputCap = room;
      }
      const remainingBudget = Math.max(0, budget.usable - estimatedInputTokens);
      if (clampedMaxTokens > remainingBudget) {
        const minimumOutputTokens = minimumCompletionsOutput(
          modelMaxTokens,
          Boolean(params.tools?.length && params.tool_choice !== "none"),
        );
        if (remainingBudget < minimumOutputTokens) {
          throw Object.assign(
            new Error(
              `Context window exceeded: estimated input ${estimatedInputTokens} leaves only ` +
                `${remainingBudget} output tokens within the ${effectiveContextTokens}-token context.`,
            ),
            { code: "context_length_exceeded" },
          );
        }
        clampedMaxTokens = remainingBudget;
        contextOutputCap = remainingBudget;
        emitModelTransportDebug(
          log,
          () =>
            `[completions] clamp_max_tokens provider=${model.provider} api=${model.api} ` +
            `model=${model.id} requested=${effectiveMaxTokens} output=${clampedMaxTokens} ` +
            `effectiveContext=${effectiveContextTokens} estimatedInput=${estimatedInputTokens}`,
        );
      }
    }
    if (policy.mode === "direct" ? options?.maxTokens : clampedMaxTokens) {
      if (compat.maxTokensField === "max_tokens") {
        params.max_tokens = clampedMaxTokens;
      } else {
        params.max_completion_tokens = clampedMaxTokens;
      }
    }
  }
  if (isOpenRouter && model.reasoning) {
    if (usesBinaryOpenRouterThinking && thinkingEnabled !== undefined) {
      params.reasoning = { enabled: thinkingEnabled };
    } else if (effort !== undefined) {
      params.reasoning = { effort };
    }
  }
  const nativeEffort = compat.thinkingFormat === "openrouter" ? undefined : effort;
  const enabled = thinkingEnabled ?? false;
  const useBinaryThinking =
    direct ||
    (thinkingEnabled === false && (nativeEffort === undefined || !compat.supportsReasoningEffort));
  if (
    model.reasoning &&
    (!compat.thinkingOffControlUndeclared || thinkingEnabled === true || !thinkingExplicit)
  ) {
    let allowScalarEffort = true;
    if (useBinaryThinking && compat.thinkingFormat === "zai") {
      params.thinking = enabled ? { type: "enabled", clear_thinking: false } : { type: "disabled" };
      allowScalarEffort = false;
    } else if (compat.thinkingFormat === "qwen") {
      params.enable_thinking = enabled;
      allowScalarEffort = false;
    } else if (compat.thinkingFormat === "qwen-chat-template") {
      const chatTemplateReasoningEffort =
        enabled &&
        resolveOpenAICompletionsSwitchOnly(model, {
          format: compat.thinkingFormat,
          thinkingExplicit,
        }) !== "always"
          ? effort
          : undefined;
      params.chat_template_kwargs = {
        enable_thinking: enabled,
        ...(direct ? { preserve_thinking: true } : {}),
        ...(chatTemplateReasoningEffort ? { reasoning_effort: chatTemplateReasoningEffort } : {}),
      };
      allowScalarEffort = false;
    } else if (
      compat.thinkingFormat === "together" ||
      (useBinaryThinking && compat.thinkingFormat === "deepseek")
    ) {
      if (compat.thinkingFormat === "deepseek") {
        params.thinking = { type: enabled ? "enabled" : "disabled" };
      } else {
        params.reasoning = { enabled };
      }
      allowScalarEffort = enabled;
    }
    if (
      allowScalarEffort &&
      compat.supportsReasoningEffort &&
      nativeEffort !== undefined &&
      (direct || nativeEffort)
    ) {
      params.reasoning_effort = projectOpenAICompletionsEffort(model, nativeEffort);
    }
  }
  if (direct) {
    if (compat.openRouterRouting) {
      params.provider = compat.openRouterRouting;
    }
    if (model.baseUrl.includes("ai-gateway.vercel.sh") && model.compat?.vercelGatewayRouting) {
      const routing = model.compat.vercelGatewayRouting;
      if (routing.only || routing.order) {
        const gatewayOptions: Record<string, string[]> = {};
        if (routing.only) {
          gatewayOptions.only = routing.only;
        }
        if (routing.order) {
          gatewayOptions.order = routing.order;
        }
        params.providerOptions = { gateway: gatewayOptions };
      }
    }
  }
  if (policy.mode === "managed" && compat.cacheControlFormat === "anthropic") {
    applyCompletionsAnthropicCacheControl(
      params,
      cacheControl ?? null,
      cacheOptOutIndexes,
      markTools,
      !managedCompat?.requiresStringContent,
      compat.cacheControlSystemOnly,
      compat.cacheControlSharedSystem,
    );
  }
  if (params.tools?.length && isKnownOpenAIEndpoint(model)) {
    applyOpenAICompletionsToolReasoning(params, model);
  }
  if (contextOutputCap !== undefined) {
    contextOutputBudgets.set(params, {
      model: params.model,
      cap: contextOutputCap,
      inputHash: completionsInputHash(params),
    });
  }
  return params;
}

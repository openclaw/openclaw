import { restorePausedSearchReplay } from "@openclaw/ai/internal/anthropic";
import { markModelPayloadObserver } from "@openclaw/ai/internal/model-request-body";
import {
  normalizeOpenAIReasoningEffort,
  resolveOpenAIModelReasoningEfforts,
  resolveOpenAIReasoningEffortForModel,
  resolveOpenAIReasoningEffortMapping,
  type OpenAIResponsesOptions,
} from "@openclaw/ai/internal/openai";
import { providerRequestObservation } from "@openclaw/ai/internal/shared";
import {
  createEmptyTransportUsage,
  resolveOpenAIReasoningEffortMap,
} from "@openclaw/ai/transports";
import {
  copyAssistantEventTimes,
  captureStreamToolTiming,
  shareStreamTimingInterest,
} from "@openclaw/llm-core/event-stream";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeFastMode } from "@openclaw/normalization-core/string-coerce";
import {
  createPromotedPlainTextToolCallBlock,
  createPromotedPlainTextToolCallEvents,
  normalizePlainTextToolCallStreamEvents,
  projectScrubbedPlainTextToolCallMessage,
  projectStandalonePlainTextToolCallMessage,
  type PlainTextToolCallMessageProjection,
  type PlainTextToolCallNameMatcher,
  type PlainTextToolCallMessageNormalization,
  type PlainTextToolCallProtectedRangeResolver,
} from "../../packages/tool-call-repair/src/index.js";
import { supportsModelTools } from "../agents/model-tool-support.js";
import type { StreamFn } from "../agents/runtime/index.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import {
  sanitizeGoogleThinkingPayload,
  type GoogleThinkingInputLevel,
} from "../llm/providers/stream-wrappers/google-thinking-payload.js";
import { mapThinkingLevelToReasoningEffort } from "../llm/providers/stream-wrappers/reasoning-effort-utils.js";
import {
  REASONING_GENERATION_KEYS,
  resolveRequestThinking,
  streamWithPayloadPatch,
  streamWithPayloadPolicy,
} from "../llm/providers/stream-wrappers/stream-payload-utils.js";
import { streamSimple } from "../llm/stream.js";
import type { AssistantMessage, Model } from "../llm/types.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { mapAssistantMessageStream } from "../llm/utils/stream-wrapper.js";
import { createCodeRegionResolver } from "../shared/text/code-regions.js";
import { assertProviderStreamEvent } from "./provider-stream-event-normalization.js";
export { stripReasoningReplayPayload } from "./provider-reasoning-replay.js";
export { recordSuppressedReasoning } from "@openclaw/llm-core/diagnostics";
export { copyAssistantEventTimes };
export {
  applyOpenAICompletionsToolReasoning,
  resolveOpenAICompletionsResponseFormat,
} from "@openclaw/ai/internal/openai";
export {
  isGoogleGemini3FlashModel,
  isGoogleGemini3ProModel,
  isGoogleGemini3ThinkingLevelModel,
} from "@openclaw/ai/internal/google-model-family";
export {
  applyAnthropicFastModePricing,
  applyAnthropicRefusal,
  applyAnthropicThinkingBindingControls,
  isAnthropicOAuthApiKey,
  resolveAnthropicThinkingEffort,
} from "@openclaw/ai/internal/anthropic";
export { createDeferredEventBuffer } from "@openclaw/ai/internal/runtime";
export { notifyLlmRequestActivity, onLlmRequestActivity } from "@openclaw/ai/internal/runtime";
export { buildAssistantMessage } from "../agents/stream-message-shared.js";
export {
  boundToolCallArgumentsForReplay,
  describeUnsupportedToolResultMedia,
  extractToolResultText,
  formatToolResultText,
  isImageWithMediaPayload,
  providerRequestObservation,
  sortPromptCacheToolsByName,
  splitSystemPromptRelocatableBoundary,
  stripSystemPromptCacheBoundary,
} from "@openclaw/ai/internal/shared";
export {
  applyProviderPayloadHook,
  createEmptyTransportUsage,
  mergeTransportHeaders,
  createProviderWaitObserver,
  failTransportStream,
  MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE,
  notifyProviderHttpResponse,
  parseTerminalToolCallArguments,
} from "@openclaw/ai/transports";

type ProviderWrapStreamFnContext = import("../plugins/types.js").ProviderWrapStreamFnContext;

export type ProviderStreamWrapperFactory =
  | ((streamFn: StreamFn | undefined) => StreamFn | undefined)
  | null
  | undefined
  | false;

export function composeProviderStreamWrappers(
  baseStreamFn: StreamFn | undefined,
  ...wrappers: ProviderStreamWrapperFactory[]
): StreamFn | undefined {
  return wrappers.reduce(
    (streamFn, wrapper) => (wrapper ? wrapper(streamFn) : streamFn),
    baseStreamFn,
  );
}

function promotePlainTextToolCalls(
  message: unknown,
  toolNames: Set<string>,
  resolveProtectedRanges: PlainTextToolCallProtectedRangeResolver,
): PlainTextToolCallMessageProjection | undefined {
  const messageRecord = asOptionalObjectRecord(message);
  if (
    Array.isArray(messageRecord?.content) &&
    messageRecord.content.some((block) => asOptionalObjectRecord(block)?.type === "toolCall")
  ) {
    return undefined;
  }
  return projectStandalonePlainTextToolCallMessage({
    allowedToolNames: toolNames,
    createToolCallBlock: createPromotedPlainTextToolCallBlock,
    isRetainableNonTextBlock: () => true,
    message,
    resolveProtectedRanges,
  });
}

function createProviderToolNameMatcher(toolNames: Set<string>): PlainTextToolCallNameMatcher {
  return {
    hasExactName: (name) => toolNames.has(name),
    hasNamePrefix: (prefix) => {
      for (const toolName of toolNames) {
        if (toolName.startsWith(prefix)) {
          return true;
        }
      }
      return false;
    },
  };
}

function normalizeProviderDoneMessage(
  message: unknown,
  allowPromotion: boolean,
  toolNames: Set<string>,
  matcher: PlainTextToolCallNameMatcher,
  resolveProtectedRanges: PlainTextToolCallProtectedRangeResolver,
  preserveEmptyTextBlocks = false,
): PlainTextToolCallMessageNormalization {
  const scrubbedMessage = projectScrubbedPlainTextToolCallMessage({
    forceKnownCandidates: false,
    matcher,
    message,
    preserveEmptyTextBlocks,
    resolveProtectedRanges,
  });
  if (scrubbedMessage) {
    return { kind: "scrubbed", ...scrubbedMessage };
  }
  if (!allowPromotion) {
    return undefined;
  }
  const promotedMessage = promotePlainTextToolCalls(message, toolNames, resolveProtectedRanges);
  return promotedMessage ? { kind: "promoted", ...promotedMessage } : undefined;
}

function wrapPlainTextToolCallStream(
  source: Awaited<ReturnType<StreamFn>>,
  context: Parameters<StreamFn>[1],
  model: Model,
  observeTools: boolean | undefined,
): Awaited<ReturnType<StreamFn>> {
  const toolNames = new Set(
    (context.tools ?? []).map((tool) => tool.name).filter((name) => name.trim()),
  );
  if (toolNames.size === 0) {
    return source;
  }
  const matcher = createProviderToolNameMatcher(toolNames);
  const resolveProtectedRanges = createCodeRegionResolver();
  const output = createAssistantMessageEventStream();
  shareStreamTimingInterest(source, output);

  void (async () => {
    try {
      const normalizedEvents = normalizePlainTextToolCallStreamEvents(source, {
        ...captureStreamToolTiming(source, observeTools),
        createPromotedToolCallEvents: createPromotedPlainTextToolCallEvents,
        matcher,
        normalizeTerminalMessage: ({ allowPromotion, message, preserveEmptyTextBlocks }) =>
          normalizeProviderDoneMessage(
            message,
            allowPromotion,
            toolNames,
            matcher,
            resolveProtectedRanges,
            preserveEmptyTextBlocks,
          ),
        protectedRangesFenceCompatible: true,
        resolveProtectedRanges,
        stopAfterDone: true,
      });
      for await (const normalizedEvent of normalizedEvents) {
        assertProviderStreamEvent(normalizedEvent, model);
        output.push(normalizedEvent);
      }
    } catch (error) {
      output.push({
        type: "error",
        reason: "error",
        error: {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: createEmptyTransportUsage(),
          stopReason: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        },
      });
    } finally {
      output.end();
    }
  })();

  return output;
}

export function createPlainTextToolCallCompatWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    return mapAssistantMessageStream(underlying(model, context, options), (stream) =>
      wrapPlainTextToolCallStream(
        stream,
        context,
        model,
        providerRequestObservation.timingInterest(options),
      ),
    );
  };
}

/** @deprecated Bundled provider stream helper; do not use from third-party plugins. */
export function defaultToolStreamExtraParams(
  extraParams?: Record<string, unknown>,
): Record<string, unknown> {
  if (extraParams?.tool_stream !== undefined) {
    return extraParams;
  }
  return {
    ...extraParams,
    tool_stream: true,
  };
}

export function resolveAnthropicFastMode(
  extraParams: Record<string, unknown> | undefined,
): boolean | undefined {
  const raw = extraParams?.fastMode ?? extraParams?.fast_mode;
  const fastMode = normalizeFastMode(typeof raw === "function" ? raw() : raw);
  return fastMode === "auto" ? undefined : fastMode === "ultrafast" ? true : fastMode;
}

export function createPayloadPatchStreamWrapper(
  baseStreamFn: StreamFn | undefined,
  patchPayload: (params: {
    payload: Record<string, unknown>;
    model: Parameters<StreamFn>[0];
    context: Parameters<StreamFn>[1];
    options: Parameters<StreamFn>[2];
  }) => void,
  wrapperOptions?: {
    shouldPatch?: (params: {
      model: Parameters<StreamFn>[0];
      context: Parameters<StreamFn>[1];
      options: Parameters<StreamFn>[2];
    }) => boolean;
  },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (wrapperOptions?.shouldPatch && !wrapperOptions.shouldPatch({ model, context, options })) {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payload) =>
      patchPayload({ payload, model, context, options }),
    );
  };
}

function streamWithAnthropicEffortPreservingPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patch: (payload: Record<string, unknown>) => void,
): ReturnType<StreamFn> {
  return streamWithPayloadPatch(
    (...args) => {
      const onPayload = args[2]?.onPayload;
      if (onPayload) {
        markModelPayloadObserver(onPayload, options?.onPayload, () => true);
      }
      return underlying(...args);
    },
    model,
    context,
    options,
    patch,
  );
}

type HostedSearchPredicate = NonNullable<
  NonNullable<Parameters<typeof createPayloadPatchStreamWrapper>[2]>["shouldPatch"]
>;

export function createAnthropicHostedWebSearchWrapper(
  baseStreamFn: StreamFn | undefined,
  admitted: boolean | undefined,
  shouldPatch: HostedSearchPredicate,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  if (admitted !== true) {
    return underlying;
  }
  const hostedType = "web_search_20250305";
  return (
    model,
    context,
    options?: Parameters<StreamFn>[2] &
      Pick<OpenAIResponsesOptions, "openclawCodeModeAllowedHostedToolTypes">,
  ) => {
    if (!supportsModelTools(model) || !shouldPatch({ model, context, options })) {
      return underlying(model, context, options);
    }
    return streamWithAnthropicEffortPreservingPatch(
      underlying,
      model,
      context,
      options,
      (payload) => {
        options?.openclawCodeModeAllowedHostedToolTypes?.add(hostedType);
        const tools: unknown[] = Array.isArray(payload.tools) ? payload.tools : [];
        const search = tools
          .map(asOptionalObjectRecord)
          .find((tool) => tool?.name === "web_search" && tool.type === hostedType);
        payload.tools = [
          ...tools.filter((tool) => asOptionalObjectRecord(tool)?.name !== "web_search"),
          search ?? { type: hostedType, name: "web_search" },
        ];
      },
    );
  };
}

export function createOpenAIHostedWebSearchWrapper(
  baseStreamFn: StreamFn | undefined,
  shouldPatch: HostedSearchPredicate,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (
    model,
    context,
    options?: Parameters<StreamFn>[2] &
      Pick<OpenAIResponsesOptions, "openclawCodeModeAllowedHostedToolTypes">,
  ) => {
    if (!shouldPatch({ model, context, options })) {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
      options?.openclawCodeModeAllowedHostedToolTypes?.add("web_search");
      const existingTools = Array.isArray(payload.tools) ? payload.tools : [];
      const filteredTools = existingTools.filter((tool) => {
        const record = asOptionalObjectRecord(tool);
        return record?.type !== "function" || record.name !== "web_search";
      });
      if (filteredTools.some((tool) => asOptionalObjectRecord(tool)?.type === "web_search")) {
        if (filteredTools.length !== existingTools.length) {
          payload.tools = filteredTools;
        }
      } else {
        payload.tools = [...filteredTools, { type: "web_search" }];
      }
      const reasoning = asOptionalObjectRecord(payload.reasoning);
      if (reasoning?.effort === "minimal") {
        reasoning.effort = "low";
      }
    });
  };
}

export function createOpenAICompatibleCompletionsThinkingOffWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: ThinkLevel,
  sourceApi?: ProviderWrapStreamFnContext["sourceApi"],
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (
      (options?.reasoning ?? thinkingLevel) !== "off" ||
      (sourceApi ?? model.api) !== "openai-completions"
    ) {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
      if (!("reasoning_effort" in payload)) {
        return;
      }
      const disabled = resolveOpenAIReasoningEffortForModel({
        model,
        effort: "off",
        fallbackMap: resolveOpenAIReasoningEffortMap({
          provider: model.provider,
          id: model.id,
          compat: model.compat,
        }),
      });
      if (disabled) {
        payload.reasoning_effort = disabled;
      } else {
        delete payload.reasoning_effort;
      }
    });
  };
}

function assistantMessageHasAnthropicToolUse(message: Record<string, unknown>): boolean {
  return (
    (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) ||
    (Array.isArray(message.content) &&
      message.content.some((block) => {
        const type = asOptionalObjectRecord(block)?.type;
        return type === "tool_use" || type === "toolCall";
      }))
  );
}

export function stripTrailingAssistantPrefillMessages(payload: Record<string, unknown>): number {
  if (!Array.isArray(payload.messages)) {
    return 0;
  }

  let stripped = 0;
  while (payload.messages.length > 0) {
    const finalMessage = payload.messages[payload.messages.length - 1];
    if (!finalMessage || typeof finalMessage !== "object") {
      break;
    }

    const message = finalMessage as Record<string, unknown>;
    if (message.role !== "assistant" || assistantMessageHasAnthropicToolUse(message)) {
      break;
    }

    payload.messages.pop();
    stripped += 1;
  }
  return stripped;
}

/** @deprecated Anthropic-family provider stream helper; do not use from third-party plugins. */
export function stripTrailingAnthropicAssistantPrefillWhenThinking(
  payload: Record<string, unknown>,
): number {
  const thinking = asOptionalObjectRecord(payload.thinking);
  return thinking && thinking.type !== "disabled"
    ? stripTrailingAssistantPrefillMessages(payload)
    : 0;
}

/** @deprecated Anthropic-family provider stream helper; do not use from third-party plugins. */
export function createAnthropicThinkingPrefillPayloadWrapper(
  baseStreamFn: StreamFn | undefined,
  onStripped?: (stripped: number) => void,
  wrapperOptions?: Parameters<typeof createPayloadPatchStreamWrapper>[2],
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (wrapperOptions?.shouldPatch && !wrapperOptions.shouldPatch({ model, context, options })) {
      return underlying(model, context, options);
    }
    return streamWithAnthropicEffortPreservingPatch(
      underlying,
      model,
      context,
      options,
      (payload) => {
        if (restorePausedSearchReplay(context.messages?.at(-1), model, options)) {
          return;
        }
        const stripped = stripTrailingAnthropicAssistantPrefillWhenThinking(payload);
        if (stripped > 0) {
          onStripped?.(stripped);
        }
      },
    );
  };
}

/** @internal Resolve the same template the Chat Completions payload policy will send. */
export function resolveOpenAICompatibleBodyOverrides(
  extraParams: ProviderWrapStreamFnContext["extraParams"],
) {
  const body = asOptionalObjectRecord(extraParams?.extra_body ?? extraParams?.extraBody);
  // The payload policy applies extra_body last. A null template clears
  // inherited fields, so a provider must not suppress effort on their behalf.
  const template = asOptionalObjectRecord(
    body?.chat_template_kwargs !== undefined
      ? body.chat_template_kwargs
      : (extraParams?.chat_template_kwargs ?? extraParams?.chatTemplateKwargs),
  );
  return { body, template };
}

/** @internal Preserve response options such as exclude when a provider overrides generation. */
export function retainOpenAICompatibleReasoningOptions(
  payload: Record<string, unknown>,
  source: unknown = payload.reasoning,
) {
  const options = { ...asOptionalRecord(source) };
  for (const key of REASONING_GENERATION_KEYS) {
    delete options[key];
  }
  if (Object.keys(options).length) {
    payload.reasoning = options;
  } else {
    delete payload.reasoning;
  }
}

/** @internal Shared by bundled providers with a finite set of wire efforts. */
export function resolveOpenAICompatibleEffortTiers<
  T extends keyof NonNullable<Model["thinkingLevelMap"]>,
>(
  model: Pick<Model, "compat" | "thinkingLevelMap">,
  level: ProviderWrapStreamFnContext["thinkingLevel"],
  tiers: readonly T[],
  selectedLevel = level,
  extraParams?: ProviderWrapStreamFnContext["extraParams"],
  options?: Parameters<StreamFn>[2],
) {
  const map = model.thinkingLevelMap;
  const efforts = resolveOpenAIModelReasoningEfforts({ compat: model.compat });
  // An operator's exact wire override can be outside the generated tiers.
  // Honor account restrictions without adding that value to the native menu.
  const { body, template: configuredTemplate } = resolveOpenAICompatibleBodyOverrides(extraParams);
  const format =
    model.compat && "thinkingFormat" in model.compat ? model.compat.thinkingFormat : undefined;
  const template = format === "qwen-chat-template" ? configuredTemplate : undefined;
  // A custom proxy can supply its own switch without declaring a format.
  // Preserve that field without inventing one for ordinary native requests.
  const topLevelSwitch =
    format === "qwen" || (!format && typeof body?.enable_thinking === "boolean");
  const reasoning =
    format === "together" || format === "openrouter" || !format
      ? asOptionalObjectRecord(body?.reasoning)
      : undefined;
  const switchValue = topLevelSwitch
    ? body?.enable_thinking
    : (template?.enable_thinking ?? reasoning?.enabled);
  const configuredSwitch = typeof switchValue === "boolean" ? switchValue : undefined;
  const reasoningSwitch =
    format === "together" ||
    (format === "openrouter" && efforts?.length === 0) ||
    (reasoning && configuredSwitch !== undefined);
  const admitted = (value: unknown) =>
    typeof value === "string" && efforts?.includes(value) !== false ? value : undefined;
  const configured = body?.reasoning_effort;
  // An explicit null removes an inherited effort, even when a provider has
  // to reapply the disabled switch. A missing field has no such meaning.
  const clearsEffort = (value: unknown) => configured === null && value === null;
  const override = admitted(configured);
  const templateEffort = admitted(template?.reasoning_effort);
  const aliases = resolveOpenAIReasoningEffortMap(model);
  const readAlias = (key: typeof level) => {
    if (!key || key === "adaptive" || map?.[key] === null) {
      return undefined;
    }
    const raw = resolveOpenAIReasoningEffortMapping(key, aliases) ?? map?.[key];
    return raw == null ? undefined : normalizeOpenAIReasoningEffort(raw);
  };
  // An account can clamp a scalar before the session starts. A selected off alias
  // controls the binary switch even if the account cannot send a "none" scalar.
  const selected = readAlias(selectedLevel);
  const alias =
    selectedLevel === level || selected === "off" || selected === "none"
      ? selected
      : readAlias(level);
  const disabled =
    alias === "none" ||
    alias === "off" ||
    (override === undefined && (configured === "none" || configured === "off"));
  const mapped = tiers.find((tier) => tier === alias);
  const allowed = tiers.filter(
    (tier) => efforts?.includes(tier) !== false && (map?.[tier] !== null || mapped === tier),
  );
  return {
    allowed,
    mapped,
    disabled,
    override,
    clearsEffort,
    configuredThinking: resolveRequestThinking(options, body?.thinking),
    configuredSwitch,
    declared: efforts !== undefined,
    // A proxy may advertise its own identifiers. A native tier still has
    // to pass the model's exclusions unless the selected alias encodes it.
    acceptsEdit: (value: unknown) => {
      if (clearsEffort(value)) {
        return true;
      }
      const choices = tiers.some((tier) => tier === value) ? allowed : efforts;
      return choices?.some((tier) => tier === value) ?? false;
    },
    // Read only the active switch. A hook can edit it while leaving the
    // provider's generated native field in place.
    switchDisabled: (payload: Record<string, unknown>) => {
      if (topLevelSwitch) {
        return payload.enable_thinking === false;
      }
      if (format === "qwen-chat-template") {
        return asOptionalObjectRecord(payload.chat_template_kwargs)?.enable_thinking === false;
      }
      if (reasoningSwitch) {
        return asOptionalObjectRecord(payload.reasoning)?.enabled === false;
      }
      return asOptionalObjectRecord(payload.thinking)?.type === "disabled";
    },
    // Reapply the switch in the format the proxy reads. A template can accept
    // the configured or encoded effort even if no native tier is available.
    applySwitch: (payload: Record<string, unknown>, enabled: boolean) => {
      if (topLevelSwitch) {
        payload.enable_thinking = enabled;
        return;
      }
      delete payload.enable_thinking;
      if (format === "qwen-chat-template") {
        // A null template explicitly clears inherited settings. Rebuilding
        // it here would reverse the payload policy's final override.
        if (payload.chat_template_kwargs === null) {
          return;
        }
        const updated: Record<string, unknown> = {
          ...asOptionalObjectRecord(payload.chat_template_kwargs),
          enable_thinking: enabled,
        };
        const effort = templateEffort ?? admitted(updated.reasoning_effort);
        if (enabled && effort) {
          updated.reasoning_effort = effort;
        } else {
          delete updated.reasoning_effort;
        }
        payload.chat_template_kwargs = updated;
      } else if (reasoningSwitch) {
        // The switch and configured effort belong to this policy. The hook
        // owns edits to response options such as exclude.
        const updated: Record<string, unknown> = {
          ...reasoning,
          ...asOptionalObjectRecord(payload.reasoning),
          enabled,
        };
        const effort = admitted(reasoning?.effort) ?? admitted(updated.effort);
        if (enabled && effort) {
          updated.effort = effort;
        } else {
          delete updated.effort;
        }
        if (!enabled) {
          delete updated.max_tokens;
        }
        payload.reasoning = updated;
      }
    },
  };
}

/** @deprecated OpenAI-compatible provider stream helper; do not use from third-party plugins. */
export type OpenAICompatibleThinkingLevel = ProviderWrapStreamFnContext["thinkingLevel"];

/** @deprecated OpenAI-compatible provider stream helper; do not use from third-party plugins. */
export function isOpenAICompatibleThinkingEnabled(params: {
  thinkingLevel: OpenAICompatibleThinkingLevel;
  options: Parameters<StreamFn>[2];
}): boolean {
  const options = (params.options ?? {}) as { reasoningEffort?: unknown; reasoning?: unknown };
  const raw = options.reasoningEffort ?? options.reasoning ?? params.thinkingLevel ?? "high";
  if (typeof raw !== "string") {
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized !== "off" && normalized !== "none";
}

export function normalizeOpenAICompatibleReasoningPayload(
  payload: Record<string, unknown>,
  thinkingLevel?: ThinkLevel,
): void {
  delete payload.reasoning_effort;
  if (!thinkingLevel || thinkingLevel === "off") {
    return;
  }

  const existingReasoning = payload.reasoning;
  if (
    existingReasoning &&
    typeof existingReasoning === "object" &&
    !Array.isArray(existingReasoning)
  ) {
    const reasoning = existingReasoning as Record<string, unknown>;
    if (!("max_tokens" in reasoning) && !("effort" in reasoning)) {
      reasoning.effort = mapThinkingLevelToReasoningEffort(thinkingLevel);
    }
  } else if (!existingReasoning) {
    payload.reasoning = {
      effort: mapThinkingLevelToReasoningEffort(thinkingLevel),
    };
  }
}

export function setQwenChatTemplateThinking(
  payload: Record<string, unknown>,
  enabled: boolean,
): Record<string, unknown> {
  const existing = payload.chat_template_kwargs;
  const next: Record<string, unknown> = {
    ...(existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {}),
    enable_thinking: enabled,
  };
  if (!Object.hasOwn(next, "preserve_thinking")) {
    next.preserve_thinking = true;
  }
  payload.chat_template_kwargs = next;
  return next;
}

/** @deprecated DeepSeek provider stream helper; do not use from third-party plugins. */
export type DeepSeekV4ThinkingLevel = ProviderWrapStreamFnContext["thinkingLevel"];
/** @deprecated DeepSeek provider stream helper; do not use from third-party plugins. */
export type DeepSeekV4ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

function isDisabledDeepSeekV4ThinkingLevel(thinkingLevel: DeepSeekV4ThinkingLevel): boolean {
  const normalized = typeof thinkingLevel === "string" ? thinkingLevel.toLowerCase() : "";
  return normalized === "off" || normalized === "none";
}

function resolveDeepSeekV4ReasoningEffort(
  thinkingLevel: DeepSeekV4ThinkingLevel,
): DeepSeekV4ReasoningEffort {
  return thinkingLevel === "xhigh" || thinkingLevel === "max" ? "max" : "high";
}

export function normalizeOpenAICompatibleReasoningReplay(
  payload: Record<string, unknown>,
  params: {
    thinkingEnabled: boolean;
    stripAssistantMessagesOnly?: boolean;
    replaceNullReasoningContent?: boolean;
    shouldBackfillAssistantMessage?: (message: Record<string, unknown>) => boolean;
  },
): void {
  if (!Array.isArray(payload.messages)) {
    return;
  }
  // A payload hook may install the operator's message array by reference.
  // Copy only the entries we edit so a later request can still replay them.
  const messages: unknown[] = payload.messages;
  let updated: unknown[] | undefined;
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const record = message as Record<string, unknown>;
    if (!params.thinkingEnabled) {
      if (
        Object.hasOwn(record, "reasoning_content") &&
        (!params.stripAssistantMessagesOnly || record.role === "assistant")
      ) {
        const copy = { ...record };
        delete copy.reasoning_content;
        updated ??= messages.slice();
        updated[index] = copy;
      }
      continue;
    }
    if (
      record.role !== "assistant" ||
      (params.shouldBackfillAssistantMessage && !params.shouldBackfillAssistantMessage(record))
    ) {
      continue;
    }
    if (
      !("reasoning_content" in record) ||
      (params.replaceNullReasoningContent && record.reasoning_content == null)
    ) {
      updated ??= messages.slice();
      updated[index] = { ...record, reasoning_content: "" };
    }
  }
  if (updated) {
    payload.messages = updated;
  }
}

/** @deprecated DeepSeek provider stream helper; do not use from third-party plugins. */
export function createDeepSeekV4OpenAICompatibleThinkingWrapper(params: {
  baseStreamFn: StreamFn | undefined;
  thinkingLevel:
    | DeepSeekV4ThinkingLevel
    | ((model: Parameters<StreamFn>[0]) => DeepSeekV4ThinkingLevel);
  shouldPatchModel: (model: Parameters<StreamFn>[0]) => boolean;
  resolveReasoningEffort?: (thinkingLevel: DeepSeekV4ThinkingLevel) => DeepSeekV4ReasoningEffort;
  shouldBackfillAssistantReasoningContent?: (message: Record<string, unknown>) => boolean;
}): StreamFn | undefined {
  if (!params.baseStreamFn) {
    return undefined;
  }
  const underlying = params.baseStreamFn;
  const resolveReasoningEffort = params.resolveReasoningEffort ?? resolveDeepSeekV4ReasoningEffort;
  return (model, context, options) => {
    if (!params.shouldPatchModel(model)) {
      return underlying(model, context, options);
    }

    const thinkingLevel =
      options?.reasoning ??
      (typeof params.thinkingLevel === "function"
        ? params.thinkingLevel(model)
        : params.thinkingLevel);
    const enabled = !isDisabledDeepSeekV4ThinkingLevel(thinkingLevel);
    const patchThinking = (payload: Record<string, unknown>, preserveClear = false) => {
      payload.thinking = { type: enabled ? "enabled" : "disabled" };
      if (!preserveClear) {
        if (enabled) {
          payload.reasoning_effort = resolveReasoningEffort(thinkingLevel);
        } else {
          delete payload.reasoning_effort;
        }
      }
      if (!enabled) {
        delete payload.reasoning;
      }
      normalizeOpenAICompatibleReasoningReplay(payload, {
        thinkingEnabled: enabled,
        shouldBackfillAssistantMessage: params.shouldBackfillAssistantReasoningContent,
      });
    };
    return streamWithPayloadPolicy(underlying, model, context, options, patchThinking, undefined, {
      reconcileCopy: (payload) => patchThinking(payload, true),
    });
  };
}

function promoteThinkingOnlyFinalOutputToText(message: AssistantMessage): void {
  if (message.stopReason !== "stop" && message.stopReason !== "length") {
    return;
  }

  let hasVisibleThinking = false;
  for (const block of message.content) {
    if ((block.type === "text" && block.text.trim()) || block.type === "toolCall") {
      return;
    }
    if (block.type === "thinking" && block.thinking.trim()) {
      hasVisibleThinking = true;
    }
  }
  if (!hasVisibleThinking) {
    return;
  }

  message.content = message.content.map((block) =>
    block.type === "thinking" && block.thinking.trim()
      ? { type: "text", text: block.thinking }
      : block,
  );
}

export function transformProviderStreamMessages(
  stream: Awaited<ReturnType<StreamFn>>,
  transformMessage: (message: AssistantMessage) => void,
  options?: { includeError?: boolean },
): Awaited<ReturnType<StreamFn>> {
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    transformMessage(message);
    return message;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  stream[Symbol.asyncIterator] = function () {
    const iterator = originalAsyncIterator();
    return {
      async next() {
        const result = await iterator.next();
        if (!result.done) {
          const event = result.value;
          if (event.type === "done") {
            transformMessage(event.message);
          } else if (event.type === "error") {
            if (options?.includeError) {
              transformMessage(event.error);
            }
          } else if (event.partial) {
            transformMessage(event.partial);
          }
        }
        return result;
      },
      async return(value?: unknown) {
        return iterator.return?.(value) ?? { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        return iterator.throw?.(error) ?? { done: true as const, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  };
  return stream;
}

/** @deprecated OpenAI-compatible provider stream helper; do not use from third-party plugins. */
export function createThinkingOnlyFinalTextWrapper(params: {
  baseStreamFn: StreamFn | undefined;
  shouldPatchModel: (model: Parameters<StreamFn>[0]) => boolean;
}): StreamFn | undefined {
  if (!params.baseStreamFn) {
    return undefined;
  }
  const underlying = params.baseStreamFn;
  return (model, context, options) => {
    const maybeStream = underlying(model, context, options);
    if (!params.shouldPatchModel(model)) {
      return maybeStream;
    }
    return mapAssistantMessageStream(maybeStream, (stream) =>
      transformProviderStreamMessages(stream, promoteThinkingOnlyFinalOutputToText),
    );
  };
}

export {
  isGoogleGemini25ThinkingBudgetModel,
  isGoogleThinkingRequiredModel,
  resolveGoogleGemini3ThinkingLevel,
  sanitizeGoogleThinkingPayload,
  stripInvalidGoogleThinkingBudget,
  type GoogleThinkingInputLevel,
  type GoogleThinkingLevel,
} from "../llm/providers/stream-wrappers/google-thinking-payload.js";

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function createGoogleThinkingPayloadWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: GoogleThinkingInputLevel,
): StreamFn {
  return createPayloadPatchStreamWrapper(baseStreamFn, ({ payload, model }) => {
    if (model.api === "google-generative-ai") {
      sanitizeGoogleThinkingPayload({
        payload,
        modelId: model.id,
        thinkingLevel,
        thinkingLevelMap: model.thinkingLevelMap,
      });
    }
  });
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function createGoogleThinkingStreamWrapper(
  ctx: ProviderWrapStreamFnContext,
): NonNullable<ProviderWrapStreamFnContext["streamFn"]> {
  return createGoogleThinkingPayloadWrapper(ctx.streamFn, ctx.thinkingLevel);
}

export {
  applyAnthropicEphemeralCacheControlMarkers,
  applyAnthropicPayloadPolicyToParams,
  resolveAnthropicPayloadPolicy,
} from "@openclaw/ai/transports";
export {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingKeep,
  resolveMoonshotThinkingType,
} from "../llm/providers/stream-wrappers/moonshot-thinking.js";
export { streamWithPayloadPatch };

/** @internal Bundled reasoning wrappers reconcile edits and host-verified clears. Standalone replacements get the full patch. */
export function streamWithOpenAICompatibleReasoningPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcile: (
    payload: Record<string, unknown>,
    restore: () => void,
    source: "edit" | "copy",
  ) => void,
): ReturnType<StreamFn> {
  return streamWithPayloadPolicy(
    underlying,
    model,
    context,
    options,
    patchPayload,
    (payload, restore) => reconcile(payload, restore, "edit"),
    { reconcileCopy: (payload, restore) => reconcile(payload, restore, "copy") },
  );
}
/** @deprecated Bundled provider stream composition; not a third-party SDK contract. */
export { wrapProviderPayloadHook } from "../llm/providers/stream-wrappers/stream-payload-utils.js";
/** @deprecated Bundled provider stream composition; not a third-party SDK contract. */
export { mapAssistantMessageStream };
export { createToolStreamWrapper } from "../llm/providers/stream-wrappers/zai.js";

export {
  applyCompletionsAnthropicCacheControl,
  inlineOpenAIResponsesAudio,
} from "@openclaw/ai/transports";
export { projectCopilotRequestFacts } from "@openclaw/ai/internal/shared";

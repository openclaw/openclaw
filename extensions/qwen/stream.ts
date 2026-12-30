import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  clampThinkingLevel,
  resolveOpenAIModelReasoningEfforts,
  resolveOpenAIRequestReasoning,
  streamSimple,
} from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  normalizeProviderId,
  resolveProviderEndpoint,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  createPayloadPatchStreamWrapper,
  isOpenAICompatibleThinkingEnabled,
  normalizeOpenAICompatibleReasoningReplay,
  setQwenChatTemplateThinking,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import {
  asOptionalObjectRecord,
  asOptionalRecord as asPayloadRecord,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isQwen38ModelId,
  isQwen4MaxModelId,
  isQwenTokenPlanDeepSeekV4ModelId,
  isQwenTokenPlanGlmModelId,
  isQwenTokenPlanKimiModelId,
  isQwenTokenPlanThinkingOnlyModelId,
  QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID,
  QWEN_TOKEN_PLAN_PROVIDER_ID,
  QWEN_TOKEN_PLAN_CN_BASE_URL,
  QWEN_TOKEN_PLAN_GLOBAL_BASE_URL,
  supportsQwenTokenPlanGlmMaxThinking,
} from "./models.js";

type QwenThinkingLevel = ProviderWrapStreamFnContext["thinkingLevel"];
type QwenThinkingFormat = string | undefined;
type QwenThinkingContract =
  | { family: "qwen"; modelGeneration: "3.8" | "4" }
  | { family: "deepseek-v4" }
  | { family: "kimi" }
  | { family: "glm"; supportsMax: boolean };

function resolveQwenThinkingLevel(
  thinkingLevel: QwenThinkingLevel,
  options: Parameters<StreamFn>[2],
): QwenThinkingLevel {
  const runtimeOptions = (options ?? {}) as { reasoningEffort?: unknown; reasoning?: unknown };
  const raw = runtimeOptions.reasoningEffort ?? runtimeOptions.reasoning ?? thinkingLevel;
  return normalizeQwenThinkingLevel(raw, thinkingLevel);
}

function normalizeQwenThinkingLevel(raw: unknown, fallback?: QwenThinkingLevel): QwenThinkingLevel {
  if (typeof raw !== "string") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "none") {
    return "off";
  }
  switch (normalized) {
    case "off":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return normalized;
    default:
      return fallback;
  }
}

function isQwenProviderId(providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  return (
    normalized === "qwen" ||
    normalized === QWEN_TOKEN_PLAN_PROVIDER_ID ||
    normalized === QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID ||
    normalized === "modelstudio" ||
    normalized === "qwencloud" ||
    normalized === "dashscope"
  );
}

function isQwenTokenPlanProviderId(providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  return (
    normalized === QWEN_TOKEN_PLAN_PROVIDER_ID || normalized === QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID
  );
}

function resolveQwenStreamProviderId(ctx: ProviderWrapStreamFnContext): string | undefined {
  if (isQwenProviderId(ctx.provider)) {
    return ctx.provider;
  }
  const endpoint = resolveProviderEndpoint(ctx.model?.baseUrl);
  if (endpoint.endpointClass !== "modelstudio-native") {
    return undefined;
  }
  // Custom names keep their identity; the physical endpoint selects payload constraints.
  return endpoint.hostname === new URL(QWEN_TOKEN_PLAN_CN_BASE_URL).hostname ||
    endpoint.hostname === new URL(QWEN_TOKEN_PLAN_GLOBAL_BASE_URL).hostname
    ? QWEN_TOKEN_PLAN_PROVIDER_ID
    : "qwen";
}

function resolveQwenThinkingContract(
  providerId: string,
  modelId: string,
): QwenThinkingContract | undefined {
  if (isQwen38ModelId(modelId)) {
    return { family: "qwen", modelGeneration: "3.8" };
  }
  if (isQwen4MaxModelId(modelId)) {
    return { family: "qwen", modelGeneration: "4" };
  }
  if (!isQwenTokenPlanProviderId(providerId)) {
    return undefined;
  }
  if (isQwenTokenPlanDeepSeekV4ModelId(modelId)) {
    return { family: "deepseek-v4" };
  }
  if (isQwenTokenPlanKimiModelId(modelId)) {
    return { family: "kimi" };
  }
  if (isQwenTokenPlanGlmModelId(modelId)) {
    return { family: "glm", supportsMax: supportsQwenTokenPlanGlmMaxThinking(modelId) };
  }
  return undefined;
}

function patchQwenEffortPayload(
  payload: Record<string, unknown>,
  thinkingLevel: QwenThinkingLevel,
  enableThinking: boolean,
  modelGeneration: "3.8" | "4",
): void {
  delete payload.thinking;
  // An explicit token budget owns reasoning depth; Qwen rejects it together
  // with reasoning_effort. Preserve caller budgets instead of overriding them.
  if (!enableThinking || payload.thinking_budget !== undefined) {
    delete payload.reasoning_effort;
    return;
  }
  if (thinkingLevel === "minimal" || thinkingLevel === "low") {
    payload.reasoning_effort = "low";
  } else if (modelGeneration === "3.8") {
    payload.reasoning_effort = thinkingLevel === "medium" ? "medium" : "xhigh";
  } else {
    payload.reasoning_effort =
      thinkingLevel === "xhigh" || thinkingLevel === "max" ? "xhigh" : "high";
  }
}

function patchTokenPlanDeepSeekV4Payload(
  payload: Record<string, unknown>,
  thinkingLevel: QwenThinkingLevel,
  enableThinking: boolean,
): void {
  delete payload.thinking;
  if (!enableThinking) {
    delete payload.reasoning_effort;
  } else {
    payload.reasoning_effort =
      thinkingLevel === "xhigh" || thinkingLevel === "max" ? "max" : "high";
  }
  normalizeOpenAICompatibleReasoningReplay(payload, { thinkingEnabled: enableThinking });
}

function patchTokenPlanKimiPayload(
  payload: Record<string, unknown>,
  enableThinking: boolean,
): void {
  delete payload.thinking;
  delete payload.reasoning_effort;
  if (enableThinking) {
    normalizeOpenAICompatibleReasoningReplay(payload, {
      thinkingEnabled: true,
      shouldBackfillAssistantMessage: (message) =>
        Array.isArray(message.tool_calls) && message.tool_calls.length > 0,
    });
  }
}

function patchTokenPlanGlmPayload(
  payload: Record<string, unknown>,
  thinkingLevel: QwenThinkingLevel,
  enableThinking: boolean,
  supportsMax: boolean,
): void {
  delete payload.thinking;
  if (!enableThinking) {
    delete payload.reasoning_effort;
    return;
  }
  switch (thinkingLevel) {
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      payload.reasoning_effort = thinkingLevel;
      return;
    case "max":
      payload.reasoning_effort = supportsMax ? "max" : "xhigh";
      return;
    default:
      delete payload.reasoning_effort;
  }
}

// Resolve configured effort once. Replacement payloads may choose another allowed
// wire value but must not restore a disabled scalar or an excluded downgrade.
function configuredGlm5Effort(model: Parameters<StreamFn>[0], level: QwenThinkingLevel) {
  const efforts = resolveOpenAIModelReasoningEfforts({ compat: model.compat });
  const map = model.thinkingLevelMap;
  if (!efforts && !map && !asOptionalObjectRecord(model.compat)?.reasoningEffortMap) {
    return undefined;
  }
  const logical = model.id === "glm-5" ? model : { ...model, id: "glm-5" };
  const requested =
    level && level !== "adaptive" && map?.[level] === null
      ? clampThinkingLevel(logical, level)
      : level;
  const resolved = resolveOpenAIRequestReasoning(logical, requested);
  const selected = normalizeQwenThinkingLevel(resolved.effort);
  const excluded = (value: QwenThinkingLevel) =>
    value && value !== "adaptive" && value !== selected && map?.[value] === null;
  return {
    selected,
    enabled: resolved.thinkingEnabled,
    constrain(payload: Record<string, unknown>, raw: unknown) {
      const effort = payload.reasoning_effort;
      if (
        excluded(normalizeQwenThinkingLevel(raw)) ||
        excluded(normalizeQwenThinkingLevel(effort)) ||
        (efforts && (typeof effort !== "string" || !efforts.includes(effort)))
      ) {
        delete payload.reasoning_effort;
      }
    },
  };
}

function readQwenThinkingFormatFromModel(
  model: Parameters<StreamFn>[0],
  sourceApi?: ProviderWrapStreamFnContext["sourceApi"],
): QwenThinkingFormat {
  if ((sourceApi ?? model.api) !== "openai-completions") {
    return undefined;
  }
  const compat = asOptionalObjectRecord(model.compat);
  return typeof compat?.thinkingFormat === "string" ? compat.thinkingFormat : undefined;
}

function createQwenThinkingPayloadPatch(
  thinkingLevel: QwenThinkingLevel,
  thinkingFormat: QwenThinkingFormat,
  forceThinking: boolean,
  tokenPlanContract: QwenThinkingContract | undefined,
  sourceApi: ProviderWrapStreamFnContext["sourceApi"],
): Parameters<typeof createPayloadPatchStreamWrapper>[1] {
  return ({ payload: payloadObj, model, options }) => {
    // Thinking-only Token Plan models reject disabled thinking, including /think off.
    const effectiveThinkingLevel = resolveQwenThinkingLevel(thinkingLevel, options);
    const enableThinking =
      forceThinking || isOpenAICompatibleThinkingEnabled({ thinkingLevel, options });
    const effectiveThinkingFormat =
      thinkingFormat ?? readQwenThinkingFormatFromModel(model, sourceApi);
    if (effectiveThinkingFormat === "qwen-chat-template") {
      setQwenChatTemplateThinking(payloadObj, enableThinking);
      delete payloadObj.enable_thinking;
    } else {
      payloadObj.enable_thinking = enableThinking;
    }
    // A prepared logical contract owns mapping; physical IDs are a standalone fallback.
    const qwenGeneration = tokenPlanContract
      ? tokenPlanContract.family === "qwen"
        ? tokenPlanContract.modelGeneration
        : undefined
      : isQwen4MaxModelId(model.id)
        ? "4"
        : isQwen38ModelId(model.id)
          ? "3.8"
          : undefined;
    if (qwenGeneration && effectiveThinkingFormat === undefined) {
      patchQwenEffortPayload(payloadObj, effectiveThinkingLevel, enableThinking, qwenGeneration);
    } else if (tokenPlanContract?.family === "deepseek-v4") {
      // DashScope's OpenAI endpoint uses enable_thinking, while DeepSeek V4
      // also requires replay reasoning_content and high/max effort mapping.
      patchTokenPlanDeepSeekV4Payload(payloadObj, effectiveThinkingLevel, enableThinking);
    } else if (tokenPlanContract?.family === "kimi") {
      // Final Token Plan constraints own Kimi replay after caller hooks and
      // tool-choice normalization; this pass only strips generic fields.
      patchTokenPlanKimiPayload(payloadObj, false);
    } else if (tokenPlanContract?.family === "glm") {
      // GLM accepts OpenClaw's reasoning levels directly; only GLM 5.2 accepts max.
      patchTokenPlanGlmPayload(
        payloadObj,
        effectiveThinkingLevel,
        enableThinking,
        tokenPlanContract.supportsMax,
      );
    } else {
      delete payloadObj.reasoning_effort;
    }
    delete payloadObj.reasoningEffort;
    delete payloadObj.reasoning;
  };
}

export function createQwenThinkingWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: QwenThinkingLevel,
  thinkingFormat?: QwenThinkingFormat,
  forceThinking = false,
  tokenPlanContract?: QwenThinkingContract,
  sourceApi?: ProviderWrapStreamFnContext["sourceApi"],
): StreamFn {
  return createPayloadPatchStreamWrapper(
    baseStreamFn,
    createQwenThinkingPayloadPatch(
      thinkingLevel,
      thinkingFormat,
      forceThinking,
      tokenPlanContract,
      sourceApi,
    ),
    {
      shouldPatch: ({ model }) =>
        (sourceApi ?? model.api) === "openai-completions" && (model.reasoning || forceThinking),
    },
  );
}

export function wrapQwenProviderStream(ctx: ProviderWrapStreamFnContext): StreamFn | undefined {
  // Simple completions use dispatch aliases; payload policy follows the original wire API.
  const sourceApi = ctx.sourceApi ?? ctx.model?.api;
  if (sourceApi && sourceApi !== "openai-completions") {
    return undefined;
  }
  const streamProviderId = resolveQwenStreamProviderId(ctx);
  if (!streamProviderId) {
    return undefined;
  }
  const thinkingFormat = ctx.model
    ? readQwenThinkingFormatFromModel(ctx.model, sourceApi)
    : undefined;
  const explicitLegacyThinkingFormat =
    normalizeProviderId(ctx.provider) === QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID &&
    thinkingFormat !== undefined;
  if (explicitLegacyThinkingFormat && thinkingFormat !== "qwen-chat-template") {
    return ctx.streamFn;
  }
  const tokenPlanContract = explicitLegacyThinkingFormat
    ? undefined
    : resolveQwenThinkingContract(streamProviderId, ctx.modelId);
  const tokenPlanProvider = isQwenTokenPlanProviderId(streamProviderId);
  // The picker catalog is intentionally curated; direct Token Plan refs still
  // need provider constraints unless an explicit transport format owns them.
  const useWireConstraints =
    (tokenPlanProvider || tokenPlanContract?.family === "qwen") &&
    !explicitLegacyThinkingFormat &&
    thinkingFormat === undefined;
  const forceThinking = useWireConstraints && isQwenTokenPlanThinkingOnlyModelId(ctx.modelId);
  if (useWireConstraints) {
    // One wrapper owns defaults before the caller and wire constraints afterward.
    // A generic replacement patch would overwrite the caller's chosen effort again.
    const underlying = ctx.streamFn ?? streamSimple;
    const thinkingLevel = ctx.thinkingLevel;
    const wireSourceApi = ctx.sourceApi;
    const patchPayload = createQwenThinkingPayloadPatch(
      thinkingLevel,
      undefined,
      forceThinking,
      tokenPlanContract,
      wireSourceApi,
    );
    return (model, context, options) => {
      if (
        (wireSourceApi ?? model.api) !== "openai-completions" ||
        (!model.reasoning && !forceThinking)
      ) {
        return underlying(model, context, options);
      }
      const level = resolveQwenThinkingLevel(thinkingLevel, options);
      const glm5 =
        tokenPlanContract?.family === "glm" && ctx.modelId === "glm-5"
          ? configuredGlm5Effort(model, level)
          : undefined;
      const requestedThinkingLevel = glm5 ? glm5.selected : level;
      const requestedEnableThinking =
        glm5?.enabled ??
        (forceThinking || isOpenAICompatibleThinkingEnabled({ thinkingLevel, options }));
      return underlying(model, context, {
        ...options,
        onPayload: wrapProviderPayloadHook(
          options?.onPayload,
          (originalPayload, value) => {
            const payload = asPayloadRecord(value) ?? asPayloadRecord(originalPayload);
            if (payload) {
              // Only the host can distinguish a copied configured clear from a new body.
              const copies = Symbol.for("openclaw.copiedEffortClears");
              const original = asPayloadRecord(originalPayload);
              const preserveClear =
                payload.reasoning_effort === null &&
                original &&
                (payload === original ||
                  // SAFETY: streamWithPayloadPolicy publishes its optional copy WeakMap under this symbol.
                  (options as typeof options & { [copies]?: WeakMap<object, object> })?.[
                    copies
                  ]?.get(original) === payload);
              const hasPayloadThinking = typeof payload.enable_thinking === "boolean";
              let enableThinking =
                forceThinking ||
                (hasPayloadThinking ? payload.enable_thinking !== false : requestedEnableThinking);
              const rawThinkingLevel =
                typeof payload.reasoning_effort === "string"
                  ? payload.reasoning_effort
                  : hasPayloadThinking
                    ? undefined
                    : requestedThinkingLevel;
              if (
                !forceThinking &&
                (rawThinkingLevel === "off" ||
                  (tokenPlanContract?.family === "qwen" && rawThinkingLevel === "none"))
              ) {
                enableThinking = false;
              }
              payload.enable_thinking = enableThinking;
              if (enableThinking) {
                const toolChoice = payload.tool_choice;
                const toolChoiceType = asPayloadRecord(toolChoice)?.type;
                if (toolChoiceType === "auto" || toolChoiceType === "none") {
                  payload.tool_choice = toolChoiceType;
                } else {
                  const toolChoiceCompatible =
                    toolChoice == null || toolChoice === "auto" || toolChoice === "none";
                  if (!toolChoiceCompatible) {
                    const pinnedToolChoice =
                      toolChoiceType === "tool" || toolChoiceType === "function";
                    if (!forceThinking && pinnedToolChoice) {
                      payload.enable_thinking = false;
                      enableThinking = false;
                    } else {
                      payload.tool_choice = "auto";
                    }
                  }
                }
              }
              if (tokenPlanContract?.family === "qwen") {
                patchQwenEffortPayload(
                  payload,
                  normalizeQwenThinkingLevel(rawThinkingLevel),
                  enableThinking,
                  tokenPlanContract.modelGeneration,
                );
              } else if (tokenPlanContract?.family === "deepseek-v4") {
                const deepSeekLevel =
                  rawThinkingLevel === "xhigh" || rawThinkingLevel === "max" ? "max" : "high";
                patchTokenPlanDeepSeekV4Payload(payload, deepSeekLevel, enableThinking);
              } else if (tokenPlanContract?.family === "kimi") {
                patchTokenPlanKimiPayload(payload, enableThinking);
              } else if (tokenPlanContract?.family === "glm") {
                if (Array.isArray(payload.tools) && payload.tools.length > 0) {
                  payload.tool_stream = true;
                }
                if (rawThinkingLevel === "none" && enableThinking) {
                  delete payload.thinking;
                } else {
                  const glmLevel = normalizeQwenThinkingLevel(rawThinkingLevel);
                  patchTokenPlanGlmPayload(
                    payload,
                    glmLevel,
                    enableThinking,
                    tokenPlanContract.supportsMax,
                  );
                }
                glm5?.constrain(payload, rawThinkingLevel);
              } else {
                delete payload.thinking;
                delete payload.reasoning_effort;
              }
              if (
                preserveClear &&
                !(tokenPlanContract?.family === "qwen" && payload.thinking_budget !== undefined)
              ) {
                payload.reasoning_effort = null;
              }
              delete payload.reasoningEffort;
              delete payload.reasoning;
            }
            return value;
          },
          (payload) => {
            const payloadObj = asPayloadRecord(payload);
            if (payloadObj) {
              patchPayload({ payload: payloadObj, model, context, options });
              if (glm5) {
                payloadObj.enable_thinking = requestedEnableThinking;
                patchTokenPlanGlmPayload(payloadObj, glm5.selected, requestedEnableThinking, false);
                glm5.constrain(payloadObj, glm5.selected);
              }
            }
          },
        ),
      });
    };
  }
  return createQwenThinkingWrapper(
    ctx.streamFn,
    ctx.thinkingLevel,
    thinkingFormat,
    forceThinking,
    tokenPlanContract,
    ctx.sourceApi,
  );
}

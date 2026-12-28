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
  isOpenAICompatibleThinkingEnabled,
  normalizeOpenAICompatibleReasoningReplay,
  resolveOpenAICompatibleEffortTiers,
  retainOpenAICompatibleReasoningOptions,
  setQwenChatTemplateThinking,
  streamWithPayloadPatch,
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
  resolveQwenDefault,
  supportsQwenTokenPlanGlmMaxThinking,
} from "./models.js";

type QwenThinkingLevel = ProviderWrapStreamFnContext["thinkingLevel"];
type QwenThinkingFormat = string | undefined;
type TokenPlanEffortContract =
  | { family: "deepseek-v4"; modelId: string }
  | { family: "glm"; modelId: string; supportsMax: boolean };
type QwenThinkingContract =
  | { family: "qwen"; modelGeneration: "3.8" | "4" }
  | { family: "kimi" }
  | TokenPlanEffortContract;

function isTokenPlanEffortContract(
  contract: QwenThinkingContract | undefined,
): contract is TokenPlanEffortContract {
  return contract?.family === "deepseek-v4" || contract?.family === "glm";
}

function resolveQwenThinking(
  model: Parameters<StreamFn>[0],
  thinkingLevel: QwenThinkingLevel,
  options: Parameters<StreamFn>[2],
  forceThinking: boolean,
  contract: QwenThinkingContract | undefined,
  format: QwenThinkingFormat,
  defaultLevel?: QwenThinkingLevel,
  extraParams?: ProviderWrapStreamFnContext["extraParams"],
) {
  const runtimeOptions = (options ?? {}) as { reasoningEffort?: unknown; reasoning?: unknown };
  // Keep a generated default out of the selected-level alias lookup when
  // a direct completion explicitly requests a different effort.
  const fallback = thinkingLevel ?? defaultLevel;
  const level = normalizeQwenThinkingLevel(
    runtimeOptions.reasoningEffort ?? runtimeOptions.reasoning,
    fallback,
  );
  const enabled =
    forceThinking || isOpenAICompatibleThinkingEnabled({ thinkingLevel: fallback, options });
  if (
    contract?.family === "qwen" &&
    (!format || format === "qwen" || format === "qwen-chat-template")
  ) {
    const tiers =
      contract.modelGeneration === "3.8"
        ? (["low", "medium", "xhigh"] as const)
        : (["low", "high", "xhigh"] as const);
    const {
      allowed,
      mapped,
      disabled: inferredOff,
      clearsEffort,
      configuredSwitch,
      override,
      declared,
      acceptsEdit,
    } = resolveOpenAICompatibleEffortTiers(model, level, tiers, thinkingLevel, extraParams);
    // An alias can imply off before session clamping. It must not reverse
    // an explicit switch when a proxy omits the disabled scalar.
    const disabled = inferredOff && configuredSwitch !== true;
    return format
      ? { level, enabled: enabled && !disabled, format, disabled, clearsEffort }
      : {
          level: mapped ?? level,
          enabled: enabled && !disabled,
          format,
          allowed,
          disabled,
          acceptsEdit,
          // Only a declared proxy can use a raw value outside Qwen's tiers.
          override: declared || tiers.some((tier) => tier === override) ? override : undefined,
        };
  }
  if (!isTokenPlanEffortContract(contract)) {
    return { level, enabled, format };
  }
  const efforts = resolveOpenAIModelReasoningEfforts({ compat: model.compat });
  const { thinkingLevelMap } = model;
  if (
    !level ||
    (!efforts && !thinkingLevelMap && !asOptionalObjectRecord(model.compat)?.reasoningEffortMap)
  ) {
    return { level, enabled, format, efforts, thinkingLevelMap };
  }
  const logicalModel = model.id === contract.modelId ? model : { ...model, id: contract.modelId };
  const requested =
    typeof runtimeOptions.reasoningEffort === "string"
      ? runtimeOptions.reasoningEffort
      : level !== "adaptive" && thinkingLevelMap?.[level] === null
        ? clampThinkingLevel(logicalModel, level)
        : level;
  const resolved = resolveOpenAIRequestReasoning(logicalModel, requested);
  return {
    level: normalizeQwenThinkingLevel(resolved.effort),
    wireEffort:
      resolved.effort === undefined || format === "qwen-chat-template"
        ? null
        : tokenPlanWireEffort(contract, resolved.effort),
    enabled: resolved.thinkingEnabled ?? enabled,
    format,
    efforts,
    thinkingLevelMap,
  };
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
  return endpoint.hostname === new URL(QWEN_TOKEN_PLAN_CN_BASE_URL).hostname ||
    endpoint.hostname === new URL(QWEN_TOKEN_PLAN_GLOBAL_BASE_URL).hostname
    ? QWEN_TOKEN_PLAN_PROVIDER_ID
    : "qwen";
}

function resolveQwenThinkingContract(
  providerId: string | undefined,
  modelId: string,
): QwenThinkingContract | undefined {
  if (isQwen38ModelId(modelId)) {
    return { family: "qwen", modelGeneration: "3.8" };
  }
  if (isQwen4MaxModelId(modelId)) {
    return { family: "qwen", modelGeneration: "4" };
  }
  if (!providerId || !isQwenTokenPlanProviderId(providerId)) {
    return undefined;
  }
  if (isQwenTokenPlanDeepSeekV4ModelId(modelId)) {
    return { family: "deepseek-v4", modelId };
  }
  if (isQwenTokenPlanKimiModelId(modelId)) {
    return { family: "kimi" };
  }
  if (isQwenTokenPlanGlmModelId(modelId)) {
    return { family: "glm", modelId, supportsMax: supportsQwenTokenPlanGlmMaxThinking(modelId) };
  }
  return undefined;
}

function patchQwenEffortPayload(
  payload: Record<string, unknown>,
  thinkingLevel: QwenThinkingLevel,
  enableThinking: boolean,
  modelGeneration: "3.8" | "4",
  allowed: ReturnType<typeof resolveQwenThinking>["allowed"],
  override?: string,
): void {
  delete payload.thinking;
  if (!enableThinking || payload.thinking_budget !== undefined) {
    delete payload.reasoning_effort;
    return;
  }
  // A proxy can accept an exact wire override such as max even though Qwen
  // normally translates that logical choice to xhigh.
  if (
    override &&
    override === payload.reasoning_effort &&
    override !== "none" &&
    override !== "off"
  ) {
    return;
  }
  const middle = modelGeneration === "3.8" ? "medium" : "high";
  let effort: "low" | "medium" | "high" | "xhigh";
  if (thinkingLevel === "minimal" || thinkingLevel === "low") {
    effort = "low";
  } else if (modelGeneration === "3.8") {
    effort = thinkingLevel === "medium" ? "medium" : "xhigh";
  } else {
    effort = thinkingLevel === "xhigh" || thinkingLevel === "max" ? "xhigh" : "high";
  }
  const selected =
    !allowed || allowed.includes(effort)
      ? effort
      : effort === "xhigh" && allowed.includes(middle)
        ? middle
        : allowed[0];
  if (selected) {
    payload.reasoning_effort = selected;
  } else {
    delete payload.reasoning_effort;
  }
}

function tokenPlanWireEffort(contract: TokenPlanEffortContract, rawLevel: string | undefined) {
  if (contract.family === "deepseek-v4") {
    return rawLevel === "xhigh" || rawLevel === "max" ? "max" : "high";
  }
  const effort = rawLevel === "none" ? "none" : normalizeQwenThinkingLevel(rawLevel);
  return effort === "max" && !contract.supportsMax ? "xhigh" : effort;
}

function isExcludedEffort(selection: ReturnType<typeof resolveQwenThinking>, value: unknown) {
  if (!selection.thinkingLevelMap || value === "none") {
    return false;
  }
  const level = normalizeQwenThinkingLevel(value);
  return (
    level !== undefined &&
    level !== "adaptive" &&
    level !== selection.level &&
    level !== selection.wireEffort &&
    selection.thinkingLevelMap[level] === null
  );
}

function patchTokenPlanEffortPayload(
  payload: Record<string, unknown>,
  contract: TokenPlanEffortContract,
  rawLevel: string | undefined,
  enableThinking: boolean,
  selection: ReturnType<typeof resolveQwenThinking>,
): void {
  delete payload.thinking;
  const { efforts, format, wireEffort } = selection;
  const effort =
    wireEffort !== undefined && (rawLevel === selection.level || rawLevel === wireEffort)
      ? wireEffort
      : tokenPlanWireEffort(contract, rawLevel);
  if (contract.family === "deepseek-v4") {
    normalizeOpenAICompatibleReasoningReplay(payload, { thinkingEnabled: enableThinking });
  }
  if (
    format === "qwen" ||
    format === "qwen-chat-template" ||
    !enableThinking ||
    isExcludedEffort(selection, rawLevel) ||
    isExcludedEffort(selection, effort) ||
    !effort ||
    effort === "off" ||
    efforts?.includes(effort) === false
  ) {
    delete payload.reasoning_effort;
  } else {
    payload.reasoning_effort = effort;
  }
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

function setThinkingEnabled(
  payload: Record<string, unknown>,
  selection: ReturnType<typeof resolveQwenThinking>,
  enabled: boolean | null,
) {
  if (selection.format === "qwen-chat-template") {
    delete payload.enable_thinking;
    // Restoring an off alias must not recreate an explicitly cleared template.
    if (payload.chat_template_kwargs === null) {
      return;
    }
    // A copied null switch must stay null. The selected level still governs
    // nested effort cleanup, without modifying the template seen by the hook.
    let template: Record<string, unknown>;
    if (enabled === null) {
      template = { ...asPayloadRecord(payload.chat_template_kwargs) };
      payload.chat_template_kwargs = template;
    } else {
      template = setQwenChatTemplateThinking(payload, enabled);
    }
    if (
      !(enabled ?? selection.enabled) ||
      isExcludedEffort(selection, template.reasoning_effort) ||
      (selection.efforts &&
        (typeof template.reasoning_effort !== "string" ||
          !selection.efforts.includes(template.reasoning_effort)))
    ) {
      delete template.reasoning_effort;
    }
  } else {
    payload.enable_thinking = enabled;
  }
}

function omitBudgetedClear(payload: Record<string, unknown>) {
  if (payload.thinking_budget !== undefined && payload.reasoning_effort === null) {
    delete payload.reasoning_effort;
  }
}

function patchQwenThinkingPayload(
  payloadObj: Record<string, unknown>,
  selection: ReturnType<typeof resolveQwenThinking>,
  tokenPlanContract: QwenThinkingContract | undefined,
): void {
  const { level, enabled, format } = selection;
  setThinkingEnabled(payloadObj, selection, enabled);
  if (tokenPlanContract?.family === "qwen" && format === undefined) {
    patchQwenEffortPayload(
      payloadObj,
      level,
      enabled,
      tokenPlanContract.modelGeneration,
      selection.allowed,
    );
  } else if (isTokenPlanEffortContract(tokenPlanContract)) {
    patchTokenPlanEffortPayload(payloadObj, tokenPlanContract, level, enabled, selection);
  } else if (tokenPlanContract?.family === "kimi") {
    patchTokenPlanKimiPayload(payloadObj, false);
  } else if (!selection.clearsEffort?.(payloadObj.reasoning_effort)) {
    delete payloadObj.reasoning_effort;
  }
  omitBudgetedClear(payloadObj);
  delete payloadObj.reasoningEffort;
  delete payloadObj.reasoning;
}

export function createQwenThinkingWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: QwenThinkingLevel,
  thinkingFormat?: QwenThinkingFormat,
  forceThinking = false,
  tokenPlanContract?: QwenThinkingContract,
  sourceApi?: ProviderWrapStreamFnContext["sourceApi"],
  extraParams?: ProviderWrapStreamFnContext["extraParams"],
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if ((sourceApi ?? model.api) !== "openai-completions" || (!model.reasoning && !forceThinking)) {
      return underlying(model, context, options);
    }
    const contract = tokenPlanContract ?? resolveQwenThinkingContract(undefined, model.id);
    const selection = resolveQwenThinking(
      model,
      thinkingLevel,
      options,
      forceThinking,
      contract,
      thinkingFormat ?? readQwenThinkingFormatFromModel(model, sourceApi),
      undefined,
      extraParams,
    );
    let defaultedOff = false;
    return streamWithPayloadPatch(
      underlying,
      model,
      context,
      options,
      (payload) => patchQwenThinkingPayload(payload, selection, contract),
      (payload, restore) => {
        if (
          selection.format === "qwen-chat-template" &&
          (payload.reasoning_effort === null || defaultedOff)
        ) {
          const template = asPayloadRecord(payload.chat_template_kwargs);
          if (template?.enable_thinking === false && template.reasoning_effort != null) {
            const disabled = { ...template };
            delete disabled.reasoning_effort;
            payload.chat_template_kwargs = disabled;
          }
        }
        omitBudgetedClear(payload);
        const { reasoning_effort, thinking_budget, reasoning } = payload;
        if (
          selection.disabled === true ||
          (selection.allowed !== undefined &&
            reasoning_effort !== undefined &&
            (!selection.enabled ||
              thinking_budget !== undefined ||
              !selection.acceptsEdit?.(reasoning_effort)))
        ) {
          restore();
          retainOpenAICompatibleReasoningOptions(payload, reasoning);
        }
      },
      {
        preserveCopiedClear: true,
        onCopiedClear(payload) {
          if (selection.format === "qwen-chat-template") {
            const enabled = asPayloadRecord(payload.chat_template_kwargs)?.enable_thinking;
            setThinkingEnabled(
              payload,
              selection,
              enabled === null || typeof enabled === "boolean" ? enabled : selection.enabled,
            );
          }
          delete payload.reasoningEffort;
          retainOpenAICompatibleReasoningOptions(payload);
        },
        onConfiguredClear(payload) {
          // A direct request can already have a configured root switch.
          // Only a replacement converts that request to the template format.
          if (selection.format !== "qwen-chat-template" || payload.enable_thinking !== undefined) {
            return;
          }
          const template = asPayloadRecord(payload.chat_template_kwargs);
          if (template && template.enable_thinking === undefined) {
            setQwenChatTemplateThinking(payload, selection.enabled);
            defaultedOff = !selection.enabled;
          }
        },
      },
    );
  };
}

export function wrapQwenProviderStream(ctx: ProviderWrapStreamFnContext): StreamFn | undefined {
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
  const useWireConstraints =
    (tokenPlanProvider || tokenPlanContract?.family === "qwen") &&
    !explicitLegacyThinkingFormat &&
    thinkingFormat === undefined;
  const forceThinking = useWireConstraints && isQwenTokenPlanThinkingOnlyModelId(ctx.modelId);
  if (useWireConstraints || isTokenPlanEffortContract(tokenPlanContract)) {
    const underlying = ctx.streamFn ?? streamSimple;
    const defaultLevel =
      useWireConstraints && ctx.thinkingLevel === undefined
        ? resolveQwenDefault(ctx.provider, ctx.modelId)
        : undefined;
    const wireSourceApi = ctx.sourceApi;
    return (model, context, options) => {
      if (
        (wireSourceApi ?? model.api) !== "openai-completions" ||
        (!model.reasoning && !forceThinking)
      ) {
        return underlying(model, context, options);
      }
      const selection = resolveQwenThinking(
        model,
        ctx.thinkingLevel,
        options,
        forceThinking,
        tokenPlanContract,
        thinkingFormat ?? readQwenThinkingFormatFromModel(model, wireSourceApi),
        defaultLevel,
        ctx.extraParams,
      );
      return underlying(model, context, {
        ...options,
        onPayload: wrapProviderPayloadHook(
          options?.onPayload,
          (originalPayload, value) => {
            const payload = asPayloadRecord(value) ?? asPayloadRecord(originalPayload);
            if (payload) {
              const payloadThinking =
                selection.format === "qwen-chat-template"
                  ? asPayloadRecord(payload.chat_template_kwargs)?.enable_thinking
                  : payload.enable_thinking;
              const hasPayloadThinking = typeof payloadThinking === "boolean";
              let enableThinking =
                forceThinking || (hasPayloadThinking ? payloadThinking : selection.enabled);
              const rawThinkingLevel =
                typeof payload.reasoning_effort === "string"
                  ? payload.reasoning_effort
                  : hasPayloadThinking
                    ? undefined
                    : selection.level;
              if (
                !forceThinking &&
                (selection.disabled ||
                  rawThinkingLevel === "off" ||
                  (tokenPlanContract?.family === "qwen" && rawThinkingLevel === "none"))
              ) {
                enableThinking = false;
              }
              if (enableThinking && useWireConstraints) {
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
                      enableThinking = false;
                    } else {
                      payload.tool_choice = "auto";
                    }
                  }
                }
              }
              setThinkingEnabled(payload, selection, enableThinking);
              if (tokenPlanContract?.family === "qwen") {
                patchQwenEffortPayload(
                  payload,
                  normalizeQwenThinkingLevel(rawThinkingLevel),
                  enableThinking,
                  tokenPlanContract.modelGeneration,
                  selection.allowed,
                  payload === originalPayload && selection.acceptsEdit?.(rawThinkingLevel)
                    ? rawThinkingLevel
                    : selection.override,
                );
              } else if (isTokenPlanEffortContract(tokenPlanContract)) {
                if (
                  useWireConstraints &&
                  tokenPlanContract.family === "glm" &&
                  Array.isArray(payload.tools) &&
                  payload.tools.length > 0
                ) {
                  payload.tool_stream = true;
                }
                patchTokenPlanEffortPayload(
                  payload,
                  tokenPlanContract,
                  rawThinkingLevel,
                  enableThinking,
                  selection,
                );
              } else if (tokenPlanContract?.family === "kimi") {
                patchTokenPlanKimiPayload(payload, enableThinking);
              } else {
                delete payload.thinking;
                delete payload.reasoning_effort;
              }
              delete payload.reasoningEffort;
              delete payload.reasoning;
            }
            return value;
          },
          (payload) => {
            const payloadObj = asPayloadRecord(payload);
            if (payloadObj) {
              patchQwenThinkingPayload(payloadObj, selection, tokenPlanContract);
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
    ctx.extraParams,
  );
}

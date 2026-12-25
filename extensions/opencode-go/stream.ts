import { asPositiveFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import type {
  ProviderRuntimeModel,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { findNormalizedProviderValue } from "openclaw/plugin-sdk/provider-auth";
import { resolveProviderRequestHeaders } from "openclaw/plugin-sdk/provider-http";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import {
  createOpenAICompatibleCompletionsThinkingOffWrapper,
  createPayloadPatchStreamWrapper,
  stripReasoningReplayPayload,
} from "openclaw/plugin-sdk/provider-stream-shared";
import {
  isOpencodeGoFixedAnthropicReasoningModelId,
  isOpencodeGoKimiNoReasoningModelId,
} from "./provider-policy-api.js";

const proThinking = buildProviderStreamFamilyHooks("deepseek-v4-pro-thinking");
const flashThinking = buildProviderStreamFamilyHooks("deepseek-v4-flash-thinking");

export function createOpencodeGoWireWrapper(
  ctx: ProviderWrapStreamFnContext,
): ProviderWrapStreamFnContext["streamFn"] {
  const { streamFn: baseStreamFn, thinkingLevel } = ctx;
  if (!baseStreamFn) {
    return undefined;
  }
  const payloadStreamFn = createPayloadPatchStreamWrapper(
    baseStreamFn,
    ({ payload, model }) => {
      if (isOpencodeGoKimiNoReasoningModelId(model.id)) {
        stripReasoningReplayPayload(payload);
      } else if (isOpencodeGoFixedAnthropicReasoningModelId(model.id)) {
        delete payload.thinking;
        delete payload.output_config;
      }
    },
    { shouldPatch: ({ model }) => model.provider === "opencode-go" },
  );
  const thinkingOff = createOpenAICompatibleCompletionsThinkingOffWrapper(
    payloadStreamFn,
    thinkingLevel,
    ctx.sourceApi,
  );
  const selected: NonNullable<typeof baseStreamFn> = (model, context, options) =>
    model.provider === "opencode-go" && model.id === "kimi-k3"
      ? thinkingOff(model, context, options)
      : payloadStreamFn(model, context, options);
  const flashStream = flashThinking.wrapStreamFn!({ ...ctx, streamFn: selected }) ?? selected;
  const flashStreamFn: NonNullable<typeof baseStreamFn> = (model, context, options) =>
    model.provider === "opencode-go" &&
    (model.id === "deepseek-v4-flash" || model.id === "deepseek-v4.1-flash")
      ? flashStream(model, context, options)
      : selected(model, context, options);
  const proStream = proThinking.wrapStreamFn!({ ...ctx, streamFn: flashStreamFn }) ?? selected;
  const deepSeek: NonNullable<typeof baseStreamFn> = (model, context, options) =>
    model.provider === "opencode-go" && model.id === "deepseek-v4-pro"
      ? proStream(model, context, options)
      : (flashStreamFn ?? selected)(model, context, options);
  const sourceApi = ctx.sourceApi;
  return (model, context, options) => {
    const api = sourceApi ?? model.api;
    if (model.provider !== "opencode-go" || api !== "anthropic-messages") {
      return deepSeek(model, context, options);
    }
    return deepSeek(model, context, {
      ...options,
      headers: resolveProviderRequestHeaders({
        provider: model.provider,
        api,
        baseUrl: model.baseUrl,
        capability: "llm",
        transport: "stream",
        callerHeaders: options?.headers,
        precedence: "defaults-win",
      }),
    });
  };
}

export function createOpencodeGoWrapper(
  ctx: ProviderWrapStreamFnContext,
): ProviderWrapStreamFnContext["streamFn"] {
  const wrapped = createOpencodeGoWireWrapper(ctx);
  if (!wrapped) {
    return undefined;
  }
  const firstEventTimeoutSeconds = findNormalizedProviderValue(
    ctx.config?.models?.providers,
    "opencode-go",
  )?.firstEventTimeoutSeconds;
  return (model, context, options) => {
    const runtimeModel: ProviderRuntimeModel = model;
    const requestTimeoutMs = asPositiveFiniteNumber(runtimeModel.requestTimeoutMs);
    const requestOptions =
      model.provider === "opencode-go"
        ? {
            ...options,
            firstEventTimeoutMs:
              firstEventTimeoutSeconds === undefined
                ? (requestTimeoutMs ?? 300_000)
                : Math.min(firstEventTimeoutSeconds * 1000, requestTimeoutMs ?? Infinity),
          }
        : options;
    return wrapped(model, context, requestOptions);
  };
}

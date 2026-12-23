import { streamSimple, type Model } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import {
  createOpenAIHostedWebSearchAdmission,
  createOpenAIHostedWebSearchWrapper,
  inlineOpenAIResponsesAudio,
  mergeTransportHeaders,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { asOptionalRecord, normalizeFastMode } from "openclaw/plugin-sdk/string-coerce-runtime";
import { classifyOpenAIBaseUrl } from "./base-url.js";
import { resolveNativeWebSearch } from "./native-web-search-policy.js";
import { resolveOpenAIServiceTierPolicy } from "./service-tier-policy.js";
import { TOKEN_SHARING_AUTH_FLOW } from "./token-sharing.js";

const { wrapStreamFn } = buildProviderStreamFamilyHooks("openai-responses-defaults");
const AZURE_WEB_IQ_TARGET = Symbol.for("openclaw.azureWebIQTarget");
const SIWC_SERVICE_TIERS = ["default", "priority", "ultrafast", "slow"];

function addsHostedSearch(ctx: ProviderWrapStreamFnContext, model: Model) {
  return (
    (model.api === "azure-openai-responses"
      ? ctx.nativeWebSearchAllowedByToolPolicy === true
      : ctx.nativeWebSearchAllowedByToolPolicy !== false) &&
    resolveNativeWebSearch({
      config: ctx.config,
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      baseUrl: model.baseUrl,
      modelParams: model.params,
    })
  );
}

export function wrapOpenAIResponsesStream(ctx: ProviderWrapStreamFnContext) {
  let streamContext = ctx;
  const tierPolicy = ctx.model
    ? resolveOpenAIServiceTierPolicy({
        modelId: ctx.model.id,
        supportedServiceTiers: ctx.model.compat?.supportedServiceTiers,
        api: ctx.model.api,
        baseUrl: ctx.model.baseUrl,
      })
    : undefined;
  const fastAllowed = tierPolicy?.tiers.includes("priority") ?? true;
  const raw = ctx.extraParams?.fastMode ?? ctx.extraParams?.fast_mode;
  if (tierPolicy && raw !== undefined) {
    streamContext = {
      ...ctx,
      extraParams: {
        ...ctx.extraParams,
        ...(tierPolicy.enforceDeclaredTiers && !fastAllowed
          ? {
              serviceTier:
                ctx.extraParams?.serviceTier ?? ctx.extraParams?.service_tier ?? "default",
            }
          : {}),
        fastMode: () => {
          const requested = normalizeFastMode(typeof raw === "function" ? raw() : raw);
          if (requested === "ultrafast" && tierPolicy.tiers.includes("ultrafast")) {
            return requested;
          }
          return requested === true || requested === "ultrafast" ? fastAllowed : requested;
        },
      },
    };
  }
  if (tierPolicy?.enforceDeclaredTiers) {
    const underlying = ctx.streamFn ?? streamSimple;
    streamContext = {
      ...streamContext,
      streamFn: (model, context, options) =>
        underlying(
          !fastAllowed &&
            tierPolicy.tiers.includes("ultrafast") &&
            model.compat !== ctx.model?.compat
            ? {
                ...model,
                compat: { ...model.compat, supportedServiceTiers: [...tierPolicy.tiers] },
              }
            : model,
          context,
          {
            ...options,
            onPayload: wrapProviderPayloadHook(
              options?.onPayload,
              (payload, transformed) => {
                const tier = asOptionalRecord(transformed ?? payload)?.service_tier;
                if (
                  (tier === "ultrafast" || tier === "priority") &&
                  !tierPolicy.tiers.includes(tier)
                ) {
                  throw Object.assign(
                    new Error(
                      `${model.id} does not support ${tier === "ultrafast" ? "Ultrafast" : "Fast"}. Choose a supported speed.`,
                    ),
                    { type: "invalid_request_error", code: "unsupported_service_tier" },
                  );
                }
                return transformed;
              },
              undefined,
              true,
            ),
          },
        ),
    };
  }
  const configuredAccessPrograms = ctx.extraParams?.accessPrograms;
  if (configuredAccessPrograms !== undefined) {
    const accessPrograms = asOptionalRecord(configuredAccessPrograms);
    const cyber = accessPrograms?.cyber;
    if (
      !accessPrograms ||
      Object.keys(accessPrograms).some((key) => key !== "cyber") ||
      (cyber !== undefined &&
        !["standard", "daybreak_blue", "daybreak_red"].some((value) => value === cyber))
    ) {
      throw new Error(
        'OpenAI params.accessPrograms must be {} or { cyber: "standard" | "daybreak_blue" | "daybreak_red" }.',
      );
    }
    const underlying = streamContext.streamFn ?? streamSimple;
    streamContext = {
      ...streamContext,
      streamFn: (model, context, options) => {
        if (
          !(
            (model.api === "openai-responses" &&
              classifyOpenAIBaseUrl(model.baseUrl) === "platform") ||
            (model.api === "openai-chatgpt-responses" &&
              classifyOpenAIBaseUrl(model.baseUrl) === "chatgpt")
          )
        ) {
          if (cyber === "standard") {
            return underlying(model, context, options);
          }
          throw new Error(
            "OpenAI params.accessPrograms requires an official OpenAI Platform or ChatGPT Responses endpoint.",
          );
        }
        return underlying(model, context, {
          ...options,
          onPayload: wrapProviderPayloadHook(
            options?.onPayload,
            (payload, transformed) => {
              const request = asOptionalRecord(transformed ?? payload);
              if (!request) {
                throw new Error("OpenAI access programs require a Responses request object.");
              }
              return { ...request, access_programs: cyber === undefined ? {} : { cyber } };
            },
            undefined,
            true,
          ),
        });
      },
    };
  }
  if (ctx.auth?.mode === "oauth" && ctx.auth.authFlow === TOKEN_SHARING_AUTH_FLOW) {
    const underlying = streamContext.streamFn ?? streamSimple;
    streamContext = {
      ...streamContext,
      extraParams: {
        ...streamContext.extraParams,
        transport: "sse",
      },
      streamFn: (model, context, options) => {
        const sharingOptions = {
          ...options,
          headers: mergeTransportHeaders(options?.headers, {
            "x-openai-chatpass-test": "codex-direct",
          }),
          transport: "sse" as const,
          replayResponsesItemIds: false as const,
          onPayload: wrapProviderPayloadHook(
            options?.onPayload,
            (payload, transformed) => {
              const request = asOptionalRecord(transformed ?? payload);
              if (!request) {
                throw new Error("ChatGPT token sharing requires a Responses request object.");
              }
              if (
                request.service_tier != null &&
                !SIWC_SERVICE_TIERS.some((tier) => tier === request.service_tier)
              ) {
                throw Object.assign(
                  new Error(
                    "Sign in with ChatGPT does not support this service tier. " +
                      `Remove serviceTier/service_tier from the model params or select one of: ${SIWC_SERVICE_TIERS.join(", ")}.`,
                  ),
                  { type: "invalid_request_error", code: "unsupported_service_tier" },
                );
              }
              request.store = false;
              for (const field of [
                "context_management",
                "metadata",
                "max_output_tokens",
                "temperature",
                "top_p",
                "prompt_cache_retention",
              ]) {
                delete request[field];
              }
              return request;
            },
            undefined,
            true,
          ),
        };
        const sharingModel =
          model.compat && "sendSessionIdHeader" in model.compat
            ? model
            : { ...model, compat: { ...model.compat, sendSessionIdHeader: true } };
        return underlying(sharingModel, context, sharingOptions);
      },
    };
  }
  const baseStreamFn = wrapStreamFn?.(streamContext) ?? streamContext.streamFn;
  const audioStreamFn: typeof baseStreamFn = baseStreamFn
    ? (model, context, options) => {
        const endpoint = classifyOpenAIBaseUrl(model.baseUrl);
        const shouldInlineAudio =
          ((model.api === "openai-responses" ||
            model.api === "openclaw-openai-responses-transport") &&
            (endpoint === "unresolved" || endpoint === "platform")) ||
          ((model.api === "openai-chatgpt-responses" ||
            model.api === "openclaw-openai-chatgpt-responses-transport") &&
            endpoint === "chatgpt");
        return baseStreamFn(
          model,
          context,
          shouldInlineAudio
            ? {
                ...options,
                onPayload: wrapProviderPayloadHook(
                  options?.onPayload,
                  inlineOpenAIResponsesAudio,
                  undefined,
                  true,
                ),
              }
            : options,
        );
      }
    : undefined;
  const { allows, resolveRequestOutputTokens } = createOpenAIHostedWebSearchAdmission((model) =>
    addsHostedSearch(ctx, model),
  );
  const underlying = audioStreamFn ?? streamSimple;
  const hosted = createOpenAIHostedWebSearchWrapper(
    (model, context, options) => {
      const bound =
        model.api === "azure-openai-responses"
          ? { ...options, [AZURE_WEB_IQ_TARGET]: model.baseUrl }
          : options;
      return underlying(model, context, bound);
    },
    () => true,
  );
  const stream: NonNullable<typeof audioStreamFn> = (model, context, options) =>
    (allows(model) ? hosted : underlying)(model, context, options);
  return Object.assign(stream, { resolveRequestOutputTokens });
}

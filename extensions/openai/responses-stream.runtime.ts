import { streamSimple, type SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import {
  createOpenAIHostedWebSearchWrapper,
  mergeTransportHeaders,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { asOptionalRecord, normalizeFastMode } from "openclaw/plugin-sdk/string-coerce-runtime";
import { classifyOpenAIBaseUrl } from "./base-url.js";
import { resolveNativeWebSearch } from "./native-web-search-policy.js";
import { resolveOpenAIServiceTierPolicy } from "./service-tier-policy.js";
import { TOKEN_SHARING_AUTH_FLOW } from "./token-sharing.js";

const { wrapStreamFn } = buildProviderStreamFamilyHooks("openai-responses-defaults");
const SIWC_SERVICE_TIERS = ["default", "priority", "ultrafast", "slow"];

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
  if (tierPolicy && (!tierPolicy.enforceDeclaredTiers || !fastAllowed)) {
    const raw = ctx.extraParams?.fastMode ?? ctx.extraParams?.fast_mode;
    streamContext = {
      ...ctx,
      extraParams: {
        ...ctx.extraParams,
        ...(tierPolicy.enforceDeclaredTiers && raw !== undefined
          ? {
              serviceTier:
                ctx.extraParams?.serviceTier ?? ctx.extraParams?.service_tier ?? "default",
            }
          : {}),
        fastMode: () => {
          const requested = normalizeFastMode(typeof raw === "function" ? raw() : raw);
          if (tierPolicy.enforceDeclaredTiers) {
            return requested === true ? false : requested;
          }
          if (requested === undefined) {
            return undefined;
          }
          if (!fastAllowed) {
            return false;
          }
          return requested === "ultrafast" ? true : requested;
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
                    { type: "invalid_request_error" },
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
          // Standard is the session default, including routes without Daybreak support.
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
              // Program selection and speed are independent; neither grants account access.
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
        responsesServerCompaction: false,
      },
      streamFn: (model, context, options) => {
        // Required by the OSS preview; remove when OpenAI retires this header.
        // Shared provider policy can enable item references. This grant requires
        // complete-context replay before request payload transforms run.
        const sharingOptions: SimpleStreamOptions & { replayResponsesItemIds: false } = {
          ...options,
          headers: mergeTransportHeaders(options?.headers, {
            "x-openai-chatpass-test": "codex-direct",
          }),
          transport: "sse",
          replayResponsesItemIds: false,
          onPayload: wrapProviderPayloadHook(
            options?.onPayload,
            (payload, transformed) => {
              // Scoped credential policy wins after caller and provider transforms.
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
                  { type: "invalid_request_error" },
                );
              }
              request.store = false;
              // Direct SIWC rejects these API request controls, including the model's default token cap.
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
        // SIWC runs on the Platform route, where the transport's session_id affinity
        // header is off by default and the catalog guard drops a configured opt-in. The
        // subscription backend keys its prompt cache on that header, so opt this route in;
        // the transport still honours caller headers and cache-disabled turns.
        const sharingModel =
          model.compat && "sendSessionIdHeader" in model.compat
            ? model
            : { ...model, compat: { ...model.compat, sendSessionIdHeader: true } };
        return underlying(sharingModel, context, sharingOptions);
      },
    };
  }
  const baseStreamFn = wrapStreamFn?.(streamContext) ?? streamContext.streamFn;
  const config = ctx.config;
  const nativeWebSearchAllowedByToolPolicy = ctx.nativeWebSearchAllowedByToolPolicy;
  return createOpenAIHostedWebSearchWrapper(
    baseStreamFn,
    ({ model }) =>
      nativeWebSearchAllowedByToolPolicy !== false &&
      resolveNativeWebSearch({
        config,
        provider: model.provider,
        modelId: model.id,
        api: model.api,
        baseUrl: model.baseUrl,
      }),
  );
}

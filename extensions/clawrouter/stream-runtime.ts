import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { ModelRequestHeaders } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  createOpenAITextVerbosityWrapper,
  resolveOpenAITextVerbosity,
} from "openclaw/plugin-sdk/provider-stream";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream-family";
import {
  createAnthropicHostedWebSearchWrapper,
  createAnthropicThinkingPrefillPayloadWrapper,
  createOpenAIHostedWebSearchWrapper,
  inlineOpenAIResponsesAudio,
  mapAssistantMessageStream,
  streamWithPayloadPatch,
  transformProviderStreamMessages,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import {
  asOptionalRecord as readRecord,
  normalizeFastMode,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { containsAsciiControlCharacter } from "openclaw/plugin-sdk/string-normalization-runtime";
import {
  bridgeOpenCodeProxySession,
  restoreClawRouterResponseModel,
  wrapOpenCodeProxyStream,
} from "./opencode-session.js";
import { prepareClawRouterRequestModel } from "./provider-catalog.js";
import {
  resolveClawRouterServiceTiers,
  resolveNativeWebSearch,
  supportsTextVerbosity,
} from "./provider-policy-api.js";

export { resolveOpenCodeProxyTurnState } from "./opencode-session.js";

const ENV_API_KEY_MARKER = "CLAWROUTER_API_KEY";
const ATTRIBUTION_VALUE_MAX_LENGTH = 256;
const REQUEST_ID_MAX_LENGTH = 128;
const CLIENT_HEADER = "X-ClawRouter-Client";
const AGENT_HEADER = "X-ClawRouter-Agent-Id";
const SESSION_HEADER = "X-ClawRouter-Session-Id";
const REQUEST_ID_HEADER = "X-Request-ID";
const ID_HASH_LENGTH = 16;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._~:/+@=-]+$/u;
const REQUEST_ID_UNSAFE_CHARACTER_PATTERN = /[^A-Za-z0-9._~:/+@=-]/gu;
const ATTRIBUTION_PRINTABLE_ASCII_PATTERN = /^[\x20-\x7E]+$/u;
const ATTRIBUTION_NON_PRINTABLE_ASCII_PATTERN = /[^\x20-\x7E]/gu;
const ATTRIBUTION_ENCODED_SUFFIX_PATTERN = /~[a-f0-9]{16}$/u;
const REQUEST_ID_SUFFIX_PATTERN = /:model:\d+$/u;
const REQUEST_ID_ENCODED_SUFFIX_PATTERN = /~[a-f0-9]{16}(?::model:\d+)?$/u;

type BoundedIdPolicy = {
  encodedSuffixPattern: RegExp;
  maxLength: number;
  safePattern: RegExp;
  unsafeCharacterPattern: RegExp;
  preservedSuffixPattern?: RegExp;
};

const ATTRIBUTION_ID_POLICY: BoundedIdPolicy = {
  encodedSuffixPattern: ATTRIBUTION_ENCODED_SUFFIX_PATTERN,
  maxLength: ATTRIBUTION_VALUE_MAX_LENGTH,
  safePattern: ATTRIBUTION_PRINTABLE_ASCII_PATTERN,
  unsafeCharacterPattern: ATTRIBUTION_NON_PRINTABLE_ASCII_PATTERN,
};
const REQUEST_ID_POLICY: BoundedIdPolicy = {
  encodedSuffixPattern: REQUEST_ID_ENCODED_SUFFIX_PATTERN,
  maxLength: REQUEST_ID_MAX_LENGTH,
  safePattern: REQUEST_ID_PATTERN,
  unsafeCharacterPattern: REQUEST_ID_UNSAFE_CHARACTER_PATTERN,
  preservedSuffixPattern: REQUEST_ID_SUFFIX_PATTERN,
};

function normalizeHeaderId(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized || containsAsciiControlCharacter(normalized)) {
    return undefined;
  }
  return normalized;
}

function sanitizeBoundedId(value: string | undefined, policy: BoundedIdPolicy): string | undefined {
  const normalized = normalizeHeaderId(value);
  if (!normalized) {
    return undefined;
  }
  if (
    normalized.length <= policy.maxLength &&
    policy.safePattern.test(normalized) &&
    !policy.encodedSuffixPattern.test(normalized)
  ) {
    return normalized;
  }
  const hash = createHash("sha256")
    .update(Buffer.from(normalized, "utf16le"))
    .digest("hex")
    .slice(0, ID_HASH_LENGTH);
  const preservedSuffix = policy.preservedSuffixPattern?.exec(normalized)?.[0] ?? "";
  const rawPrefix = preservedSuffix ? normalized.slice(0, -preservedSuffix.length) : normalized;
  const safePrefix = rawPrefix.replace(policy.unsafeCharacterPattern, "_");
  const hashSuffix = `~${hash}`;
  const boundedSuffix = `${hashSuffix}${preservedSuffix}`;
  const suffix = boundedSuffix.length < policy.maxLength ? boundedSuffix : hashSuffix;
  return `${safePrefix.slice(0, policy.maxLength - suffix.length)}${suffix}`;
}

function findHeader(headers: ModelRequestHeaders, target: string): string | null | undefined {
  const normalizedTarget = target.toLowerCase();
  return Object.entries(headers).find(([name]) => name.toLowerCase() === normalizedTarget)?.[1];
}

function setHeaderDefault(
  headers: ModelRequestHeaders,
  name: string,
  value: string | undefined,
): void {
  if (value !== undefined && findHeader(headers, name) === undefined) {
    headers[name] = value;
  }
}

const openAiServiceTier = buildProviderStreamFamilyHooks("openai-responses-service-tier");
const cohereCompatibility = buildProviderStreamFamilyHooks("cohere-compatibility");
const xaiReasoning = buildProviderStreamFamilyHooks("xai-responses-reasoning");
const log = createSubsystemLogger("clawrouter-stream");

export function wrapClawRouterStream(
  ctx: ProviderWrapStreamFnContext,
  streamFn: StreamFn,
): StreamFn {
  const claudeStream = createAnthropicThinkingPrefillPayloadWrapper(streamFn, (stripped) => {
    log.warn(
      `removed ${stripped} trailing assistant prefill message${stripped === 1 ? "" : "s"} because Anthropic extended thinking requires conversations to end with a user turn`,
    );
  });
  const textVerbosity = supportsTextVerbosity(ctx.modelId)
    ? resolveOpenAITextVerbosity(ctx.extraParams)
    : undefined;
  const defaultStream = textVerbosity
    ? createOpenAITextVerbosityWrapper(streamFn, textVerbosity)
    : streamFn;
  const routedStream: StreamFn = (model, context, options) => {
    const underlying =
      model.api === "anthropic-messages"
        ? claudeStream
        : model.api === "openai-completions" && model.id.startsWith("cohere/")
          ? (cohereCompatibility.wrapStreamFn?.({ ...ctx, streamFn }) ?? streamFn)
          : model.api === "openai-responses" && model.id.startsWith("xai/")
            ? (xaiReasoning.wrapStreamFn?.({ ...ctx, streamFn }) ?? streamFn)
            : defaultStream;
    const decorated = wrapOpenCodeProxyStream(ctx, model, underlying);
    const apiKey = options?.apiKey?.trim();
    const dispatchKey = apiKey && apiKey !== ENV_API_KEY_MARKER ? apiKey : undefined;
    const preparedModel = prepareClawRouterRequestModel(model);
    const hasExplicitRequestId =
      findHeader(options?.headers ?? {}, REQUEST_ID_HEADER) !== undefined;
    const headers: ModelRequestHeaders = {};
    for (const [name, value] of Object.entries(preparedModel.headers ?? {})) {
      if (name.toLowerCase() !== "authorization" || !dispatchKey) {
        headers[name] = value;
      }
    }
    setHeaderDefault(headers, CLIENT_HEADER, "openclaw");
    setHeaderDefault(headers, AGENT_HEADER, sanitizeBoundedId(ctx.agentId, ATTRIBUTION_ID_POLICY));
    setHeaderDefault(
      headers,
      SESSION_HEADER,
      sanitizeBoundedId(options?.sessionId, ATTRIBUTION_ID_POLICY),
    );
    setHeaderDefault(
      headers,
      REQUEST_ID_HEADER,
      sanitizeBoundedId(hasExplicitRequestId ? undefined : options?.requestId, REQUEST_ID_POLICY),
    );
    if (dispatchKey) {
      headers.Authorization = `Bearer ${dispatchKey}`;
    }
    const tiers = resolveClawRouterServiceTiers(model);
    const preference = ctx.extraParams?.fastMode ?? ctx.extraParams?.fast_mode;
    const stream = tiers
      ? (openAiServiceTier.wrapStreamFn?.({
          ...ctx,
          streamFn: (requestModel, requestContext, requestOptions) =>
            decorated(requestModel, requestContext, {
              ...requestOptions,
              onPayload: wrapProviderPayloadHook(
                requestOptions?.onPayload,
                (payload, replacement) => {
                  const body = readRecord(replacement ?? payload);
                  if (body?.service_tier === "ultrafast" && !tiers.includes("ultrafast")) {
                    throw new Error(
                      "ClawRouter model " +
                        model.id +
                        " does not advertise ultrafast; supported tiers: " +
                        tiers.join(", "),
                    );
                  }
                  return replacement;
                },
              ),
            }),
          extraParams: {
            ...ctx.extraParams,
            fastMode: () => {
              const fast = normalizeFastMode(
                typeof preference === "function" ? preference() : preference,
              );
              if (fast === "ultrafast" && tiers.includes("ultrafast")) {
                return fast;
              }
              if (fast === true || fast === "ultrafast") {
                return tiers.includes("priority");
              }
              return fast;
            },
          },
        }) ?? decorated)
      : decorated;
    const requestOptions = bridgeOpenCodeProxySession({
      model,
      sourceApi: ctx.sourceApi,
      headers,
      options,
    });
    if (
      model.api === "anthropic-messages" &&
      model.id.startsWith("anthropic/") &&
      preparedModel.id !== model.id
    ) {
      return streamWithPayloadPatch(
        stream,
        {
          ...preparedModel,
          id: model.id,
          wireModelId: preparedModel.id,
          params: { ...preparedModel.params, canonicalModelId: preparedModel.id },
          headers,
        },
        context,
        requestOptions,
        (payload) => {
          payload.model = preparedModel.id;
        },
      );
    }
    const response = stream(
      { ...preparedModel, headers },
      context,
      model.api === "openai-responses" && model.id.startsWith("openai/")
        ? {
            ...requestOptions,
            onPayload: wrapProviderPayloadHook(
              requestOptions?.onPayload,
              inlineOpenAIResponsesAudio,
              undefined,
              true,
            ),
          }
        : requestOptions,
    );
    if (preparedModel.id === model.id) {
      return response;
    }
    return restoreClawRouterResponseModel(response, model);
  };
  const canSearch = ({ model }: { model: Parameters<StreamFn>[0] }) =>
    resolveNativeWebSearch({
      config: ctx.config,
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      baseUrl: model.baseUrl,
      modelParams: model.params,
    });
  const messagesSearch = createAnthropicHostedWebSearchWrapper(
    routedStream,
    ctx.nativeWebSearchAllowedByToolPolicy,
    canSearch,
  );
  const responsesSearch = createOpenAIHostedWebSearchWrapper(
    routedStream,
    (input) => ctx.nativeWebSearchAllowedByToolPolicy !== false && canSearch(input),
  );
  return (model, context, options) => {
    if (model.api !== "anthropic-messages") {
      return responsesSearch(model, context, options);
    }
    let denial: { status: string; code: string } | undefined;
    const response = messagesSearch(model, context, {
      ...options,
      onResponse(received, requestModel) {
        const { status, headers } = received;
        const code = headers["x-clawrouter-error-code"];
        denial =
          (status === 402 && code === "provider_budget_exhausted") ||
          (status === 403 && code === "model_not_allowed")
            ? { status: String(status), code }
            : undefined;
        return options?.onResponse?.(received, requestModel);
      },
    });
    return mapAssistantMessageStream(response, (output) =>
      transformProviderStreamMessages(
        output,
        (message) => {
          if (denial && message.stopReason === "error" && message.errorCode === denial.status) {
            message.errorCode = denial.code;
          }
        },
        { includeError: true },
      ),
    );
  };
}

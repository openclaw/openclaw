import type { Stream as AnthropicStream } from "@anthropic-ai/sdk/core/streaming.js";
import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages.js";
import { getEnvApiKey } from "../env-api-keys.js";
import { getAiTransportHost, resolveAiTransportHeaderSentinels } from "../host.js";
import type { AnthropicContextManagementOptions, AnthropicOptions } from "../provider-options.js";
import {
  isDirectAnthropicModel,
  resolveAnthropicRequestCache,
  supportsAnthropicServerSideFallback,
} from "../transports/anthropic-payload-policy.js";
import { runAnthropicStreamLifecycle } from "../transports/anthropic-stream-lifecycle.js";
import { applyAnthropicThinkingOptions } from "../transports/anthropic-transport-options.js";
import { withRequestCompression } from "../transports/compressed-request-fetch.js";
import {
  preservesCanonicalMessagesPayload,
  withModelRequestBodyBytes,
} from "../transports/model-request-body.js";
import { resolveOpencodeSessionHeaders } from "../transports/session-affinity.js";
import { streamFragmentError } from "../transports/transport-utils.js";
import type { Model, SimpleStreamOptions, StreamFunction } from "../types.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { parseJsonWithRepair } from "../utils/json-parse.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import { requireApiKey } from "../utils/required-api-key.js";
import {
  isAnthropicOAuthApiKey,
  omitFoundryBearerCredentialHeaders,
  usesFoundryBearerAuth,
} from "./anthropic-auth-headers.js";
import {
  buildAnthropicClaudeCodeIdentity,
  prepareClaudeNoPrefillRequestContext,
  supportsClaudeAdaptiveThinking,
} from "./anthropic-model-contract.js";
import { resolveCloudflareBaseUrl } from "./cloudflare.js";
import { buildCopilotDynamicHeaders } from "./github-copilot-headers.js";
import { buildBaseOptions, clampMaxTokensToModel } from "./simple-options.js";

type AnthropicStreamOptions = AnthropicOptions & {
  authProfileId?: string;
};

export type {
  AnthropicEffort,
  AnthropicOptions,
  AnthropicThinkingDisplay,
} from "../provider-options.js";

const FINE_GRAINED_TOOL_STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const ANTHROPIC_MIN_THINKING_BUDGET_TOKENS = 1024;
let anthropicSdkModule: Promise<typeof import("@anthropic-ai/sdk")> | undefined;

function getAnthropicCompat(model: Model<"anthropic-messages">) {
  const isFireworks = model.provider === "fireworks";
  const isCloudflareAiGatewayAnthropic =
    model.provider === "cloudflare-ai-gateway" && model.baseUrl.includes("anthropic");
  return {
    supportsEagerToolInputStreaming: model.compat?.supportsEagerToolInputStreaming ?? !isFireworks,
    sendSessionAffinityHeaders:
      model.compat?.sendSessionAffinityHeaders ?? (isFireworks || isCloudflareAiGatewayAnthropic),
  };
}

const ANTHROPIC_MESSAGE_EVENTS: ReadonlySet<string> = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
]);

async function* iterateAnthropicEvents(
  response: Response,
  decoder: typeof AnthropicStream,
  signal?: AbortSignal,
): AsyncGenerator<RawMessageStreamEvent | { type: "error"; error: Error }> {
  if (!response.body) {
    throw new Error("Attempted to iterate over an Anthropic response with no body");
  }

  for await (const sse of decoder.rawEvents(response)) {
    if (sse.event === "error") {
      yield { type: "error", error: new Error(sse.data) };
      return;
    }

    notifyLlmRequestActivity(signal);
    if (!ANTHROPIC_MESSAGE_EVENTS.has(sse.event ?? "")) {
      continue;
    }

    try {
      const event = parseJsonWithRepair(sse.data) as RawMessageStreamEvent;
      yield event;
    } catch (error) {
      throw streamFragmentError(error);
    }
  }
}

const stockMessagesOptions = new WeakSet<object>();

function isVertexMessagesPredictionPath(pathname: string): boolean {
  return /\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/(?!count-tokens:)[^/]+:(?:streamRawPredict|rawPredict)$/u.test(
    pathname,
  );
}

export const streamAnthropic: StreamFunction<"anthropic-messages", AnthropicStreamOptions> = (
  model,
  context,
  options,
) => {
  const stream = new AssistantMessageEventStream();
  const observeMessages = {
    modelInRequestPath: options?.createClient ? isVertexMessagesPredictionPath : undefined,
    canonicalProjection:
      options !== undefined &&
      stockMessagesOptions.has(options) &&
      preservesCanonicalMessagesPayload(options.onPayload),
  };
  const requestContext = prepareClaudeNoPrefillRequestContext(model, context, options);
  let requestOptions = options;
  if (options?.thinkingEnabled === true && !supportsClaudeAdaptiveThinking(model)) {
    const budgetTokens = options.thinkingBudgetTokens ?? ANTHROPIC_MIN_THINKING_BUDGET_TOKENS;
    const maxTokens = options.maxTokens ?? model.maxTokens;
    if (!(budgetTokens >= ANTHROPIC_MIN_THINKING_BUDGET_TOKENS && budgetTokens < maxTokens)) {
      requestOptions = { ...options, thinkingEnabled: false, thinkingBudgetTokens: undefined };
    }
  }

  const observeFetch = (fetch: typeof globalThis.fetch | undefined, compress = false) =>
    typeof fetch === "function"
      ? withModelRequestBodyBytes(
          requestOptions,
          compress ? withRequestCompression(fetch) : fetch,
          { ...observeMessages, forwardsToNativeFetch: fetch === globalThis.fetch },
        )
      : undefined;

  void runAnthropicStreamLifecycle({
    model,
    stream,
    options: requestOptions,
    profile: "provider",
    prepare: async () => {
      let client = requestOptions?.client;
      let isOAuthToken = false;
      let serverSideFallback = false;
      let directApiKeyBetaHeader: string | undefined;
      let claudeCodeVersion: string | undefined;
      if (!client && requestOptions?.createClient) {
        const modelFetch = getAiTransportHost().buildModelFetch(model);
        client = await requestOptions.createClient({
          baseURL: model.baseUrl,
          fetch: observeFetch(modelFetch),
          maxRetries: 0,
        });
        // Payload policy reads the built client (for example the Vertex region for cache TTLs).
        requestOptions = { ...requestOptions, client };
      }
      if (!client) {
        const apiKey = requestOptions?.apiKey ?? getEnvApiKey(model.provider) ?? "";
        const dynamicHeaders =
          model.provider === "github-copilot"
            ? buildCopilotDynamicHeaders(requestContext.messages)
            : undefined;
        const thinkingEnabled = requestOptions?.thinkingEnabled === true;
        const interleavedThinking = requestOptions?.interleavedThinking ?? true;
        const useFineGrainedToolStreamingBeta =
          Boolean(requestContext.tools?.length) &&
          !getAnthropicCompat(model).supportsEagerToolInputStreaming;
        const optionsHeaders = resolveOpencodeSessionHeaders(model, requestOptions);
        const needsInterleavedBeta = interleavedThinking && !supportsClaudeAdaptiveThinking(model);
        const betaFeatures: string[] = [];
        if (useFineGrainedToolStreamingBeta) {
          betaFeatures.push(FINE_GRAINED_TOOL_STREAMING_BETA);
        }
        if (needsInterleavedBeta) {
          betaFeatures.push(INTERLEAVED_THINKING_BETA);
        }
        const fetchOptions =
          /^kimi(?:-|$)/.test(model.provider) && thinkingEnabled
            ? { sanitizeSse: false as const }
            : undefined;
        const modelFetch = getAiTransportHost().buildModelFetch(model, undefined, fetchOptions);
        const clientOptions = {
          baseURL: model.baseUrl,
          dangerouslyAllowBrowser: true,
          maxRetries: 0,
        };
        const baseHeaders = {
          accept: "application/json",
          "anthropic-dangerous-direct-browser-access": "true",
          ...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
        };
        let configuredApiKey: string | null = apiKey;
        let authToken: string | null = null;
        let defaultHeaders: Record<string, string | null>;
        const isCopilot = model.provider === "github-copilot";
        if (model.provider === "cloudflare-ai-gateway") {
          clientOptions.baseURL = resolveCloudflareBaseUrl(model);
          defaultHeaders = Object.assign(
            {},
            baseHeaders,
            { Authorization: null },
            model.headers,
            optionsHeaders,
          );
        } else if (
          isCopilot ||
          usesFoundryBearerAuth({
            ...model,
            headers: resolveAiTransportHeaderSentinels(model.headers),
          })
        ) {
          configuredApiKey = null;
          authToken = apiKey;
          defaultHeaders = Object.assign(
            {},
            baseHeaders,
            isCopilot ? model.headers : omitFoundryBearerCredentialHeaders(model.headers),
            dynamicHeaders,
            optionsHeaders,
          );
        } else if (isAnthropicOAuthApiKey(apiKey)) {
          const identity = buildAnthropicClaudeCodeIdentity(
            ["claude-code-20250219", "oauth-2025-04-20", ...betaFeatures].join(","),
            model.headers,
            optionsHeaders,
          );
          configuredApiKey = null;
          authToken = apiKey;
          defaultHeaders = identity.headers;
          isOAuthToken = true;
          claudeCodeVersion = identity.version;
        } else {
          serverSideFallback =
            model.provider === "anthropic" && supportsAnthropicServerSideFallback(model);
          defaultHeaders = Object.assign(
            {},
            baseHeaders,
            requestOptions?.sessionId &&
              getAnthropicCompat(model).sendSessionAffinityHeaders &&
              resolveAnthropicRequestCache(model, requestOptions, "provider").cacheControl
              ? { "x-session-affinity": requestOptions.sessionId }
              : {},
            model.headers,
            optionsHeaders,
          );
          if (isDirectAnthropicModel(model)) {
            directApiKeyBetaHeader =
              Object.entries(defaultHeaders).findLast(
                ([name]) => name.toLowerCase() === "anthropic-beta",
              )?.[1] ?? "";
          }
        }
        const { default: Anthropic } = await (anthropicSdkModule ??= import("@anthropic-ai/sdk"));
        client = new Anthropic({
          ...clientOptions,
          fetch: observeFetch(modelFetch ?? globalThis.fetch, modelFetch !== undefined),
          apiKey: configuredApiKey,
          authToken,
          defaultHeaders,
        });
      }
      const { Stream } = await import("@anthropic-ai/sdk/core/streaming.js");
      return {
        isOAuthToken,
        serverSideFallback,
        directApiKeyBetaHeader,
        claudeCodeVersion,
        context: requestContext,
        options: requestOptions,
        request: async (body, headers) => {
          const response = await client.messages
            .create(body, {
              ...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
              ...(requestOptions?.timeoutMs !== undefined
                ? { timeout: requestOptions.timeoutMs }
                : {}),
              maxRetries: 0,
              headers,
            })
            .asResponse();
          return {
            response,
            events: iterateAnthropicEvents(response, Stream, requestOptions?.signal),
          };
        },
      };
    },
  });

  return stream;
};

export const streamSimpleAnthropic: StreamFunction<
  "anthropic-messages",
  SimpleStreamOptions &
    AnthropicContextManagementOptions & {
      authProfileId?: string;
      toolChoice?: AnthropicStreamOptions["toolChoice"];
      thinkingDisplay?: AnthropicOptions["thinkingDisplay"];
      onClaudeCodeVersionRequired?: AnthropicOptions["onClaudeCodeVersionRequired"];
      onFastModeUnsupported?: AnthropicOptions["onFastModeUnsupported"];
    }
> = (model, context, options) => {
  const apiKey = requireApiKey(model.provider, options?.apiKey);

  const base = {
    ...buildBaseOptions(model, options, apiKey),
    cacheTtlPruning: options?.cacheTtlPruning,
    onClaudeCodeVersionRequired: options?.onClaudeCodeVersionRequired,
    onFastModeUnsupported: options?.onFastModeUnsupported,
    authProfileId: options?.authProfileId,
    maxTokens: clampMaxTokensToModel(model, options?.maxTokens ?? model.maxTokens),
    toolChoice: options?.toolChoice,
    thinkingDisplay: options?.thinkingDisplay,
  };
  applyAnthropicThinkingOptions(model, base, options, "provider");
  stockMessagesOptions.add(base);
  return streamAnthropic(model, context, base);
};

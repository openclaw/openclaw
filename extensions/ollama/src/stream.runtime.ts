import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import { shouldUseEnvHttpProxyForUrl } from "openclaw/plugin-sdk/fetch-runtime";
import type {
  AssistantMessage,
  ModelRequestHeaders,
  TextContent,
  ThinkingContent,
  ToolCall,
  Tool,
  Usage,
} from "openclaw/plugin-sdk/llm";
import { createAssistantMessageEventStream, transformMessages } from "openclaw/plugin-sdk/llm";
import type { ImageDescriptionRequest } from "openclaw/plugin-sdk/media-understanding";
import { asNonNegativeFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { isNonSecretApiKeyMarker } from "openclaw/plugin-sdk/provider-auth-markers";
import type { redactProviderResponseErrorText } from "openclaw/plugin-sdk/provider-http";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import {
  applyProviderPayloadHook,
  buildAssistantMessage as buildStreamAssistantMessage,
  createEmptyTransportUsage,
  mergeTransportHeaders,
  createPlainTextToolCallCompatWrapper,
  createProviderWaitObserver,
  failTransportStream,
  MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE,
  notifyLlmRequestActivity,
  notifyProviderHttpResponse,
  parseTerminalToolCallArguments,
  providerRequestObservation,
  recordSuppressedReasoning,
  sortPromptCacheToolsByName,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  isRecord,
  normalizeOptionalString,
  readStringValue,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { estimateStringChars } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  isOllamaCloudOrigin,
  OLLAMA_CLOUD_PROVIDER_ID,
  OLLAMA_DEFAULT_BASE_URL,
} from "./defaults.js";
import { isLocalOllamaBaseUrl, OLLAMA_PROVIDER_ID } from "./discovery-shared.js";
import { normalizeOllamaWireModelId } from "./model-id.js";
import { applyOllamaThinkingFloor } from "./model-reasoning.js";
import { resolveOllamaBaseUrlForRun, resolveOllamaChatUrl } from "./provider-base-url.js";
import { buildOllamaBaseUrlSsrFPolicy, isOllamaCloudModel } from "./provider-models.js";
import {
  createOllamaVisibleContentSanitizer,
  isLikelyGarbledVisibleText,
  sanitizeOllamaFinalVisibleContent,
} from "./sanitizers/visible-content.js";
import { openOllamaChatResponse } from "./stream-chat-http.js";
import {
  type OllamaThinkValue,
  resolveOllamaConfiguredNumCtx,
  resolveOllamaThink,
} from "./stream-compat.js";
import { OLLAMA_INCOMPLETE_STREAM_ERROR, resolveOllamaStopReason } from "./stream-contract.js";
import {
  convertToOllamaMessages,
  type OllamaChatMessage,
  type OllamaToolCall,
  type OllamaToolCallNameOptions,
} from "./stream-messages.js";
import { parseOllamaNdjsonRecord } from "./stream-ndjson-record.js";
import { readOllamaNdjsonLines, type OllamaChatResponse } from "./stream-ndjson.js";
import type { OllamaLocalService } from "./stream-registration.js";
import {
  createOllamaStreamCooperativeScheduler,
  throwIfOllamaStreamAborted,
} from "./stream-scheduler.js";
import { applyOllamaTerminalTiming } from "./stream-timing.js";
import { normalizeOllamaToolCallName, wrapOllamaToolNames } from "./tool-name-aliases.js";
import { normalizeOllamaToolSchema } from "./tool-schema.runtime.js";

export { createConfiguredOllamaCompatStreamWrapper } from "./stream-compat.js";

export const OLLAMA_NATIVE_BASE_URL = OLLAMA_DEFAULT_BASE_URL;

export { resolveOllamaBaseUrlForRun } from "./provider-base-url.js";

const OLLAMA_OPTION_PARAM_KEYS = new Set([
  "num_keep",
  "seed",
  "num_predict",
  "top_k",
  "top_p",
  "min_p",
  "typical_p",
  "repeat_last_n",
  "temperature",
  "repeat_penalty",
  "presence_penalty",
  "frequency_penalty",
  "stop",
  "num_batch",
  "num_gpu",
  "main_gpu",
  "use_mmap",
  "num_thread",
]);

const OLLAMA_TOP_LEVEL_PARAM_KEYS = new Set(["keep_alive", "truncate", "shift"]);

function resolveOllamaNativeNumCtx(model: ProviderRuntimeModel): number | undefined {
  const configured = resolveOllamaConfiguredNumCtx(model);
  if (configured !== undefined) {
    return configured;
  }
  const effective = model.contextTokens;
  return effective !== undefined && effective > 0 ? Math.floor(effective) : undefined;
}

export function resolveOllamaModelOptions(
  model: ProviderRuntimeModel,
  maxTokens?: number,
): Record<string, unknown> {
  const numCtx = resolveOllamaNativeNumCtx(model);
  return {
    num_predict: model.maxTokens,
    ...pickOllamaParams(model.params, OLLAMA_OPTION_PARAM_KEYS),
    ...(typeof maxTokens === "number" ? { num_predict: maxTokens } : {}),
    ...(numCtx !== undefined ? { num_ctx: numCtx } : {}),
  };
}

function pickOllamaParams(
  params: ProviderRuntimeModel["params"],
  keys: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params ?? {}).filter(([key, value]) => value !== undefined && keys.has(key)),
  );
}

function normalizeOllamaGreedySamplingOptions(options: Record<string, unknown>): void {
  if (options.temperature !== 0) {
    return;
  }
  if (
    options.top_p === undefined ||
    (typeof options.top_p === "number" && Number.isFinite(options.top_p) && options.top_p !== 1)
  ) {
    options.top_p = 1;
  }
}

function resolveStreamingTextDelta(previousText: string, nextText: string): string {
  return nextText.startsWith(previousText) ? nextText.slice(previousText.length) : nextText;
}

type OllamaChatRequestParams = {
  modelId: string;
  providerId?: string;
  messages: OllamaChatMessage[];
  tools?: OllamaTool[];
  options?: Record<string, unknown>;
  requestParams?: Record<string, unknown>;
  stream?: boolean;
};

export function buildOllamaChatRequest(params: OllamaChatRequestParams): OllamaChatRequest {
  return buildChatRequest(params, "reference");
}

function buildChatRequest(
  params: OllamaChatRequestParams,
  source: "reference" | "selected",
): OllamaChatRequest {
  // A selected ID already excludes the provider. Its first segment can be
  // an installed namespace, even if it matches the configured provider key.
  return {
    model:
      source === "selected"
        ? params.modelId.trim()
        : normalizeOllamaWireModelId(params.modelId, params.providerId, "active"),
    messages: params.messages,
    stream: params.stream ?? true,
    ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
    ...(params.options ? { options: params.options } : {}),
    ...params.requestParams,
  };
}

export function resolveOllamaRequestFormat(
  model: ProviderRuntimeModel,
  hasTools: boolean,
  responseFormat?: Record<string, unknown>,
  baseUrl = model.baseUrl,
) {
  return hasTools
    ? { omitsResponseFormat: true, format: undefined }
    : {
        omitsResponseFormat: false,
        format:
          resolveOllamaResponseFormat(responseFormat, { baseUrl, modelId: model.id }) ??
          model.params?.format,
      };
}

function resolveOllamaResponseFormat(
  responseFormat: Record<string, unknown> | undefined,
  params: { baseUrl: string; modelId: string },
): "json" | Record<string, unknown> | undefined {
  if (
    !responseFormat ||
    isOllamaCloudModel(params.modelId) ||
    isOllamaCloudOrigin(params.baseUrl)
  ) {
    return undefined;
  }
  if (responseFormat.type === "json_object") {
    return "json";
  }
  if (responseFormat.type === "text") {
    return undefined;
  }
  if (responseFormat.type === "json_schema" && isRecord(responseFormat.json_schema)) {
    const schema = responseFormat.json_schema.schema;
    return isRecord(schema) ? schema : undefined;
  }
  return responseFormat;
}

type StreamModelDescriptor = {
  api: string;
  provider: string;
  id: string;
  reasoning?: boolean;
};

type OllamaUsageFallback = Partial<Record<"input" | "output", number | (() => number)>>;

const CHARS_PER_TOKEN_ESTIMATE = 4;

interface OllamaChatRequest {
  model: string;
  messages: OllamaChatMessage[];
  stream: boolean;
  tools?: OllamaTool[];
  options?: Record<string, unknown>;
  think?: OllamaThinkValue;
  format?: "json" | Record<string, unknown>;
}

interface OllamaTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

function estimateJsonChars(value: unknown): number {
  return estimateStringChars(JSON.stringify(value) ?? "");
}

function estimateTokensFromChars(chars: number): number {
  if (chars <= 0) {
    return 0;
  }
  return Math.max(1, Math.round(chars / CHARS_PER_TOKEN_ESTIMATE));
}

function estimateOllamaPromptTokens(params: {
  messages: OllamaChatMessage[];
  tools: OllamaTool[];
}): number {
  let chars = 0;
  for (const message of params.messages) {
    chars += estimateStringChars(message.content);
    chars += message.thinking ? estimateStringChars(message.thinking) : 0;
    chars += estimateJsonChars(message.images);
    chars += estimateJsonChars(message.tool_calls);
    chars += message.tool_name ? estimateStringChars(message.tool_name) : 0;
  }
  chars += estimateJsonChars(params.tools);
  return estimateTokensFromChars(chars);
}

function estimateOllamaCompletionTokens(
  response: OllamaChatResponse,
  extraOutputChars = 0,
): number {
  const chars =
    extraOutputChars +
    estimateStringChars(response.message.content) +
    (response.message.thinking ? estimateStringChars(response.message.thinking) : 0) +
    (response.message.reasoning ? estimateStringChars(response.message.reasoning) : 0) +
    estimateJsonChars(response.message.tool_calls);
  return estimateTokensFromChars(chars);
}

function resolveUsageFallback(fallback: OllamaUsageFallback["input"]): number {
  const estimate = typeof fallback === "function" ? fallback() : fallback;
  return asNonNegativeFiniteNumber(estimate) ?? 0;
}

type OllamaAssistantMessageBuildOptions = OllamaToolCallNameOptions & {
  sanitizeVisibleContent?: boolean;
  localGeneration?: boolean;
};

function buildOllamaToolNameSet(tools: Tool[] | undefined): ReadonlySet<string> | undefined {
  const names = new Set(tools?.map((tool) => tool.name.trim()).filter(Boolean));
  return names.size > 0 ? names : undefined;
}

function extractOllamaTools(tools: Tool[] | undefined): OllamaTool[] {
  return sortPromptCacheToolsByName(tools ?? []).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: normalizeOllamaToolSchema(tool.parameters, true),
    },
  }));
}

export function buildAssistantMessage(
  response: OllamaChatResponse,
  modelInfo: StreamModelDescriptor,
  usageFallback?: OllamaUsageFallback,
  options: OllamaAssistantMessageBuildOptions = {},
): AssistantMessage {
  const content: (TextContent | ThinkingContent | ToolCall)[] = [];
  const thinking =
    modelInfo.reasoning === false
      ? ""
      : (response.message.thinking ?? response.message.reasoning ?? "");
  if (thinking) {
    content.push({ type: "thinking", thinking });
  }
  const rawText = response.message.content || "";
  const text =
    options.sanitizeVisibleContent === false
      ? rawText
      : sanitizeOllamaFinalVisibleContent({
          modelId: modelInfo.id,
          provider: modelInfo.provider,
          text: rawText,
        });
  if (text) {
    content.push({ type: "text", text });
  }

  const toolCalls = response.message.tool_calls;
  if (toolCalls && toolCalls.length > 0) {
    for (const toolCall of toolCalls) {
      content.push({
        type: "toolCall",
        id: normalizeOptionalString(toolCall.id) ?? `ollama_call_${randomUUID()}`,
        name: normalizeOllamaToolCallName(toolCall.function.name, options),
        arguments: parseTerminalToolCallArguments(toolCall.function.arguments),
      });
    }
  }

  const reportedPromptTokens = asNonNegativeFiniteNumber(response.prompt_eval_count);
  const reportedOutputTokens = asNonNegativeFiniteNumber(response.eval_count);
  const promptTokens = reportedPromptTokens ?? resolveUsageFallback(usageFallback?.input);
  const outputTokens = reportedOutputTokens ?? resolveUsageFallback(usageFallback?.output);
  const reportedCacheRead = asNonNegativeFiniteNumber(response.prompt_eval_cached_count);
  const cacheRead =
    reportedCacheRead === undefined ? undefined : Math.min(reportedCacheRead, promptTokens);
  const contextUsage: NonNullable<Usage["contextUsage"]> =
    reportedPromptTokens !== undefined && reportedOutputTokens !== undefined
      ? { state: "available", promptTokens, totalTokens: promptTokens + outputTokens }
      : { state: "unavailable" };

  const message = buildStreamAssistantMessage({
    model: modelInfo,
    content,
    stopReason: resolveOllamaStopReason(response),
    usage: {
      ...createEmptyTransportUsage(),
      input: promptTokens - (cacheRead ?? 0),
      output: outputTokens,
      cacheRead: cacheRead ?? 0,
      cacheTelemetry: { state: cacheRead === undefined ? "unavailable" : "available" },
      usageReport: { state: contextUsage.state },
      totalTokens: promptTokens + outputTokens,
      contextUsage,
    },
  });
  applyOllamaTerminalTiming(message, response, reportedOutputTokens, options.localGeneration);
  return message;
}

function resolveOllamaRequestTimeoutMs(
  model: object,
  options: { requestTimeoutMs?: unknown; timeoutMs?: unknown } | undefined,
): number | undefined {
  const raw =
    options?.requestTimeoutMs ??
    options?.timeoutMs ??
    (model as { requestTimeoutMs?: unknown }).requestTimeoutMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

type OllamaStreamOptions = NonNullable<Parameters<StreamFn>[2]> & {
  requestEndpoint?: ImageDescriptionRequest["requestEndpoint"] & {
    originBoundHeaderNames?: string[];
    redactErrorText?: typeof redactProviderResponseErrorText;
    buildCaptureOptions?: <T extends object>(capture: T) => T;
    buildLocalServiceTarget?: (
      target: Parameters<OllamaLocalService["acquire"]>[0],
      createHeaders: (headers?: Record<string, string>) => HeadersInit,
    ) => Parameters<OllamaLocalService["acquire"]>[0];
  };
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
};

function refusedConfiguredSocket(error: unknown, url: string): boolean {
  const endpoint = URL.parse(url);
  if (!endpoint || !isLoopbackHost(endpoint.hostname)) {
    return false;
  }
  if (process.env["OPENCLAW_PROXY_ACTIVE"] === "1" && shouldUseEnvHttpProxyForUrl(url)) {
    return false;
  }
  const host = endpoint.hostname.replace(/^\[|\]$/gu, "");
  const port = Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80));
  const cause = error instanceof TypeError ? error.cause : error;
  const sockets = cause instanceof AggregateError ? cause.errors : [cause];
  return (
    sockets.length > 0 &&
    sockets.every(
      (socket: unknown) =>
        isRecord(socket) &&
        socket.code === "ECONNREFUSED" &&
        socket.syscall === "connect" &&
        socket.port === port &&
        typeof socket.address === "string" &&
        (isIP(host) ? socket.address === host : isLoopbackHost(socket.address)),
    )
  );
}

function createRawOllamaStreamFn(
  modelIdSource: "reference" | "selected",
  providerBaseUrl: string,
  defaultHeaders?: ModelRequestHeaders,
  providerService?: OllamaLocalService,
  allowCloudProviderHint = true,
): StreamFn {
  const providerChatUrl = resolveOllamaChatUrl(providerBaseUrl);
  return (model, context, options?: OllamaStreamOptions) => {
    const endpoint = options?.requestEndpoint;
    const baseUrl = endpoint?.baseUrl ?? providerBaseUrl;
    const chatUrl = endpoint ? resolveOllamaChatUrl(baseUrl) : providerChatUrl;
    const providerOwnsEndpoint = chatUrl === providerChatUrl;
    const localService = providerOwnsEndpoint ? providerService : undefined;
    const stream = createAssistantMessageEventStream();
    const localModel =
      model.provider !== OLLAMA_CLOUD_PROVIDER_ID &&
      !isOllamaCloudModel(model.id) &&
      !isOllamaCloudOrigin(baseUrl);
    const wait = createProviderWaitObserver(localModel ? options : undefined);

    const run = async () => {
      let suppressedThinkingChars = 0;
      let finishPartialContent: (() => AssistantMessage["content"]) | undefined;
      try {
        const availableToolNames = buildOllamaToolNameSet(context.tools);
        const toolCallNameOptions: OllamaToolCallNameOptions = availableToolNames
          ? { availableToolNames }
          : {};
        const ollamaMessages = convertToOllamaMessages(
          transformMessages(context.messages, model, { preserveUnsignedThinkingForApi: "ollama" }),
          context.systemPrompt,
          toolCallNameOptions,
        );
        const ollamaTools = extractOllamaTools(context.tools);

        const ollamaOptions: Record<string, unknown> = resolveOllamaModelOptions(
          model,
          options?.maxTokens,
        );
        for (const [option, wireKey] of [
          ["temperature", "temperature"],
          ["topP", "top_p"],
          ["frequencyPenalty", "frequency_penalty"],
          ["presencePenalty", "presence_penalty"],
          ["seed", "seed"],
        ] as const) {
          if (typeof options?.[option] === "number") {
            ollamaOptions[wireKey] = options[option];
          }
        }
        if (options?.stop && options.stop.length > 0) {
          ollamaOptions.stop = options.stop;
        }
        normalizeOllamaGreedySamplingOptions(ollamaOptions);

        const { format: responseFormat } = resolveOllamaRequestFormat(
          model,
          ollamaTools.length > 0,
          options?.responseFormat,
          baseUrl,
        );
        const think = resolveOllamaThink(
          model,
          baseUrl,
          options?.reasoning,
          allowCloudProviderHint ? model.provider : undefined,
        );
        const requestParams = {
          ...(localModel ? { truncate: false, shift: false } : {}),
          ...pickOllamaParams(model.params, OLLAMA_TOP_LEVEL_PARAM_KEYS),
          ...(think !== undefined ? { think } : {}),
          ...(responseFormat !== undefined ? { format: responseFormat } : {}),
        };

        const body = buildChatRequest(
          {
            modelId: model.id,
            providerId: model.provider,
            messages: ollamaMessages,
            stream: true,
            tools: ollamaTools,
            options: ollamaOptions,
            requestParams,
          },
          modelIdSource,
        );
        const exactModel = body.model;
        const requestBody = await applyProviderPayloadHook(options, body, model);
        const createHeaders = (endpointHeaders?: ModelRequestHeaders) => {
          const headers =
            omitNullRequestHeaders(
              mergeTransportHeaders(
                { "Content-Type": "application/json" },
                providerOwnsEndpoint ? defaultHeaders : undefined,
                providerOwnsEndpoint ? options?.headers : undefined,
                endpointHeaders,
              ),
            ) ?? {};
          const endpointHasAuthorization =
            endpointHeaders &&
            Object.keys(endpointHeaders).some((name) => name.toLowerCase() === "authorization");
          if (
            providerOwnsEndpoint &&
            options?.apiKey &&
            !endpointHasAuthorization &&
            (!headers.Authorization || !isNonSecretApiKeyMarker(options.apiKey))
          ) {
            headers.Authorization = `Bearer ${options.apiKey}`;
          }
          return headers;
        };
        const headers = createHeaders(endpoint?.headers);
        const requestTimeoutMs = resolveOllamaRequestTimeoutMs(
          model,
          options as { requestTimeoutMs?: unknown; timeoutMs?: unknown } | undefined,
        );
        const payload = applyOllamaThinkingFloor(requestBody, model);
        let buffered = isRecord(payload) && payload.stream === false;
        const serializedBody = JSON.stringify(payload);

        const acquisitionDeadline = localService
          ? buildTimeoutAbortSignal({
              timeoutMs: requestTimeoutMs,
              signal: options?.signal,
              operation: "ollama-stream.local-service",
            })
          : undefined;
        const localServiceLease = await localService
          ?.acquire(
            endpoint?.buildLocalServiceTarget
              ? endpoint.buildLocalServiceTarget(
                  { providerId: localService.providerId, baseUrl },
                  createHeaders,
                )
              : { providerId: localService.providerId, baseUrl, headers },
            acquisitionDeadline?.signal,
          )
          .finally(acquisitionDeadline?.cleanup);
        wait.start();
        let receivedHeaders = false;
        const requestObservation = providerRequestObservation.get(options);
        const capture = {
          sensitiveRequestHeaderNames: Object.keys(headers).filter(
            (name) => name.toLowerCase() !== "content-type" || headers[name] !== "application/json",
          ),
        };
        const { response, release, refreshTimeout } = await openOllamaChatResponse({
          request: {
            url: chatUrl,
            onDispatch: requestObservation?.onDispatch,
            init: { method: "POST", headers },
            capture: endpoint?.buildCaptureOptions?.(capture) ?? capture,
            policy: buildOllamaBaseUrlSsrFPolicy(chatUrl),
            originBoundHeaderNames: options?.requestEndpoint?.originBoundHeaderNames,
            ...(options?.signal ? { signal: options.signal } : {}),
            timeoutMs: requestTimeoutMs,
            onResponse: () => {
              receivedHeaders = true;
            },
            auditContext: "ollama-stream.chat",
          },
          body: serializedBody,
          exactModel,
          shortcutModel: normalizeOllamaWireModelId(model.id, model.provider),
          redactErrorText: endpoint?.redactErrorText,
          onResponse: (received) =>
            notifyProviderHttpResponse({ options, response: received, model }),
        }).catch((error: unknown) => {
          localServiceLease?.release();
          if (
            !receivedHeaders &&
            !options?.signal?.aborted &&
            !localServiceLease &&
            localModel &&
            !model.remote &&
            model.provider === OLLAMA_PROVIDER_ID &&
            refusedConfiguredSocket(error, chatUrl)
          ) {
            throw Object.assign(new Error("connect ECONNREFUSED", { cause: error }), {
              type: "local_daemon_connection_refused",
              code: "ECONNREFUSED",
            });
          }
          throw error;
        });

        try {
          if (!response.body) {
            throw new Error("Ollama API returned empty response body");
          }

          const reader = response.body.getReader();
          let accumulatedRawContent = "";
          let accumulatedVisibleContent = "";
          let accumulatedThinking = "";
          const accumulatedToolCalls: OllamaToolCall[] = [];
          const streamedToolCalls: ToolCall[] = [];
          let finalResponse: OllamaChatResponse | undefined;
          let finalRecordAt: number | undefined;
          let toolTiming: { snapshotAt: number; provisional: true } | undefined;
          const trackTextAppends = providerRequestObservation.tracksTextAppends(options);
          let pendingFinalVisibleContent: string | undefined;
          const modelInfo = {
            api: model.api,
            provider: model.provider,
            id: model.id,
            reasoning: model.reasoning,
          };
          const shouldEmitThinking = model.reasoning;
          const visibleContentSanitizer = createOllamaVisibleContentSanitizer(
            model.id,
            model.provider,
          );
          const cooperativeScheduler = createOllamaStreamCooperativeScheduler(options?.signal);
          let streamStarted = false;
          let thinkingStarted = false;
          let thinkingEnded = false;
          let textBlockStarted = false;
          let textBlockClosed = false;
          const textContentIndex = () => (thinkingStarted ? 1 : 0);

          const buildCurrentContent = (): (TextContent | ThinkingContent | ToolCall)[] => {
            const parts: (TextContent | ThinkingContent | ToolCall)[] = [];
            if (accumulatedThinking) {
              parts.push({
                type: "thinking",
                thinking: accumulatedThinking,
              });
            }
            if (accumulatedVisibleContent) {
              parts.push({ type: "text", text: accumulatedVisibleContent });
            }
            parts.push(...streamedToolCalls);
            return parts;
          };
          const buildPartial = (content = buildCurrentContent()) =>
            buildStreamAssistantMessage({
              model: modelInfo,
              content,
              stopReason: "stop",
              usage: { ...createEmptyTransportUsage(), cacheTelemetry: { state: "unavailable" } },
            });

          const ensureStreamStarted = () => {
            if (streamStarted) {
              return;
            }
            streamStarted = true;
            stream.push({ type: "start", partial: buildPartial([]) });
          };

          const closeThinkingBlock = () => {
            if (!thinkingStarted || thinkingEnded) {
              return;
            }
            thinkingEnded = true;
            stream.push({
              type: "thinking_end",
              contentIndex: 0,
              content: accumulatedThinking,
              partial: buildPartial(),
            });
          };

          const closeTextBlock = () => {
            if (!textBlockStarted || textBlockClosed) {
              return;
            }
            textBlockClosed = true;
            stream.push({
              type: "text_end",
              contentIndex: textContentIndex(),
              content: accumulatedVisibleContent,
              partial: buildPartial(),
            });
          };

          let discardPartialContent = false;
          finishPartialContent = () => {
            closeThinkingBlock();
            if (discardPartialContent) {
              return [];
            }
            closeTextBlock();
            return buildCurrentContent().filter((part) => part.type !== "toolCall");
          };

          const flushVisibleText = (nextVisibleContent: string | undefined, rawDelta?: string) => {
            if (nextVisibleContent === undefined) {
              return;
            }
            const previousVisibleContent = accumulatedVisibleContent;
            const delta =
              visibleContentSanitizer || rawDelta === undefined
                ? resolveStreamingTextDelta(previousVisibleContent, nextVisibleContent)
                : rawDelta;
            if (!delta) {
              return;
            }
            if (thinkingStarted && !thinkingEnded) {
              closeThinkingBlock();
            }

            ensureStreamStarted();
            if (!textBlockStarted) {
              textBlockStarted = true;
              stream.push({
                type: "text_start",
                contentIndex: textContentIndex(),
                partial: buildPartial(),
              });
            }

            accumulatedVisibleContent = nextVisibleContent;
            const liveSuffix =
              rawDelta && visibleContentSanitizer && !delta.endsWith(rawDelta)
                ? rawDelta.trimEnd()
                : rawDelta;
            const held =
              liveSuffix && delta.endsWith(liveSuffix) ? delta.length - liveSuffix.length : 0;
            stream.push(
              {
                type: "text_delta",
                contentIndex: textContentIndex(),
                delta,
                ...(buffered || rawDelta === undefined || held > 0 || delta.length > rawDelta.length
                  ? { buffered: true }
                  : {}),
              },
              !buffered && held > 0
                ? {
                    ...toolTiming,
                    trackTextAppends: {
                      held,
                      length: delta.length,
                      trimmedSuffix: liveSuffix !== rawDelta,
                      deliveryOnly: !trackTextAppends,
                    },
                  }
                : trackTextAppends
                  ? { ...toolTiming, trackTextAppends: true }
                  : toolTiming,
            );
          };

          const resolveVisibleContent = (final: boolean): string | undefined => {
            return visibleContentSanitizer
              ? visibleContentSanitizer({ text: accumulatedRawContent, final })
              : accumulatedRawContent;
          };

          for await (const line of readOllamaNdjsonLines(reader)) {
            const chunk = parseOllamaNdjsonRecord(line, headers, endpoint?.redactErrorText);
            wait.stop();
            throwIfOllamaStreamAborted(options?.signal);
            notifyLlmRequestActivity(options?.signal);
            if (finalResponse) {
              throw new Error(MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE);
            }
            refreshTimeout?.();
            buffered ||= chunk.done && !textBlockStarted && !accumulatedThinking.trim();
            const thinkingDelta = chunk.message?.thinking || chunk.message?.reasoning;
            if (thinkingDelta && shouldEmitThinking) {
              ensureStreamStarted();
              if (!thinkingStarted) {
                thinkingStarted = true;
                stream.push({ type: "thinking_start", contentIndex: 0, partial: buildPartial() });
              }
              accumulatedThinking += thinkingDelta;
              stream.push(
                {
                  type: "thinking_delta",
                  contentIndex: 0,
                  delta: thinkingDelta,
                  ...(buffered ? { buffered: true } : {}),
                  partial: buildPartial(),
                },
                toolTiming,
              );
            }
            if (thinkingDelta && !shouldEmitThinking) {
              suppressedThinkingChars += estimateStringChars(thinkingDelta);
            }

            if (chunk.message?.content) {
              const rawDelta = chunk.message.content;
              accumulatedRawContent += rawDelta;
              flushVisibleText(resolveVisibleContent(false), rawDelta);
            }
            if (chunk.message?.tool_calls?.length) {
              flushVisibleText(resolveVisibleContent(true));
              closeThinkingBlock();
              closeTextBlock();
              for (const rawToolCall of chunk.message.tool_calls) {
                const args = rawToolCall.function?.arguments;
                if (!toolTiming && (isRecord(args) || (typeof args === "string" && args.trim()))) {
                  toolTiming = { snapshotAt: Date.now(), provisional: true };
                }
                const id = normalizeOptionalString(rawToolCall.id) ?? `ollama_call_${randomUUID()}`;
                accumulatedToolCalls.push({ ...rawToolCall, id });
              }
            }
            if (chunk.done) {
              finalRecordAt = Date.now();
              pendingFinalVisibleContent = resolveVisibleContent(true);
              finalResponse = chunk;
              continue;
            }
            await cooperativeScheduler.afterEvent();
          }

          if (!finalResponse) {
            throw new Error(OLLAMA_INCOMPLETE_STREAM_ERROR);
          }

          if (
            isLikelyGarbledVisibleText({
              text: pendingFinalVisibleContent || accumulatedVisibleContent,
              modelId: model.id,
            })
          ) {
            discardPartialContent = true;
            throw new Error(
              `Ollama returned non-linguistic garbled visible text for ${model.id}; retry or switch models`,
            );
          }

          flushVisibleText(pendingFinalVisibleContent);

          finalResponse.message.content = accumulatedVisibleContent;
          if (accumulatedThinking) {
            finalResponse.message.thinking = accumulatedThinking;
          }
          if (finalResponse.done_reason === "length") {
            delete finalResponse.message.tool_calls;
          } else if (accumulatedToolCalls.length > 0) {
            finalResponse.message.tool_calls = accumulatedToolCalls;
          }

          const completedResponse = finalResponse;
          const usageFallback = {
            input: () =>
              estimateOllamaPromptTokens({ messages: ollamaMessages, tools: ollamaTools }),
            output: () =>
              estimateOllamaCompletionTokens(completedResponse, suppressedThinkingChars),
          };
          const assistantMessage = buildAssistantMessage(finalResponse, modelInfo, usageFallback, {
            ...toolCallNameOptions,
            sanitizeVisibleContent: false,
            localGeneration: localModel && !model.remote && isLocalOllamaBaseUrl(baseUrl),
          });
          closeThinkingBlock();
          closeTextBlock();

          if (suppressedThinkingChars > 0) {
            const error = recordSuppressedReasoning(assistantMessage);
            if (error) {
              failTransportStream({
                stream,
                output: assistantMessage,
                error,
                signal: options?.signal,
              });
              return;
            }
          }

          const reason = resolveOllamaStopReason(finalResponse);
          if (reason === "toolUse") {
            const accepted = toolTiming && { snapshotAt: toolTiming.snapshotAt };
            if (requestObservation && toolTiming) {
              requestObservation.snapshot = {
                kind: "subsequent",
                timestamp: toolTiming.snapshotAt,
              };
            }
            for (const completedToolCall of assistantMessage.content) {
              if (completedToolCall.type !== "toolCall") {
                continue;
              }
              ensureStreamStarted();
              const placeholder: ToolCall = { ...completedToolCall, arguments: {} };
              streamedToolCalls.push(placeholder);
              const contentIndex = buildCurrentContent().length - 1;
              stream.push(
                { type: "toolcall_start", contentIndex, partial: buildPartial() },
                accepted,
              );
              const partialJson = JSON.stringify(completedToolCall.arguments);
              const streamingCall = { ...completedToolCall, partialJson };
              streamedToolCalls[streamedToolCalls.length - 1] = streamingCall;
              stream.push(
                {
                  type: "toolcall_delta",
                  contentIndex,
                  delta: partialJson,
                  buffered: true,
                  partial: buildPartial(),
                },
                accepted,
              );
              streamedToolCalls[streamedToolCalls.length - 1] = completedToolCall;
              stream.push({
                type: "toolcall_end",
                contentIndex,
                toolCall: completedToolCall,
                partial: buildPartial(),
              });
            }
          }

          stream.push({ type: "done", reason, message: assistantMessage }, finalRecordAt);
        } finally {
          try {
            await release();
          } finally {
            localServiceLease?.release();
          }
        }
      } catch (err) {
        const content = finishPartialContent?.() ?? [];
        const stopReason = options?.signal?.aborted ? "aborted" : "error";
        const output = buildStreamAssistantMessage({
          model,
          content,
          stopReason,
          usage: { ...createEmptyTransportUsage(), cacheTelemetry: { state: "unavailable" } },
        });
        if (suppressedThinkingChars > 0) {
          recordSuppressedReasoning(output);
        }
        failTransportStream({
          stream,
          signal: options?.signal,
          error: err,
          output,
        });
      } finally {
        wait.stop();
        stream.end();
      }
    };

    queueMicrotask(() => void run());
    return stream;
  };
}

export function createOllamaStreamFn(
  baseUrl: string,
  defaultHeaders?: ModelRequestHeaders,
): StreamFn {
  return wrapOllamaToolNames(
    createPlainTextToolCallCompatWrapper(
      createRawOllamaStreamFn("reference", baseUrl, defaultHeaders),
    ),
  );
}

export function createConfiguredOllamaStreamFn(params: {
  model: Pick<Partial<ProviderRuntimeModel>, "baseUrl" | "headers">;
  localService?: OllamaLocalService;
  providerBaseUrl?: string;
  allowCloudProviderHint?: boolean;
}): StreamFn {
  const modelBaseUrl = readStringValue(params.model.baseUrl)?.trim();
  const baseUrl = resolveOllamaBaseUrlForRun({
    modelBaseUrl,
    providerBaseUrl: params.providerBaseUrl,
  });
  return wrapOllamaToolNames(
    createPlainTextToolCallCompatWrapper(
      createRawOllamaStreamFn(
        "selected",
        baseUrl,
        params.model.headers,
        params.providerBaseUrl?.trim() || !modelBaseUrl ? params.localService : undefined,
        params.allowCloudProviderHint,
      ),
    ),
  );
}

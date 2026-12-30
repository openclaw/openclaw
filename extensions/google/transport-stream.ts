import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  getApiProvider,
  getEnvApiKey,
  resolveProviderContext,
  type Context,
  type Model,
  type ModelRequestHeaders,
  type ProviderCallStreamOptions,
  type ProviderContext,
  type ProviderModel,
  type SimpleStreamOptions,
} from "openclaw/plugin-sdk/llm";
import { parseStrictNonNegativeInteger } from "openclaw/plugin-sdk/number-runtime";
import { executeWithApiKeyRotation } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  createProviderHttpError,
  ProviderHttpError,
  providerOperationRetryConfig,
  resolveProviderRequestHeaders,
} from "openclaw/plugin-sdk/provider-http";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import {
  buildAssistantMessage,
  buildGoogleGenerationConfig,
  buildGoogleSimpleThinking,
  buildGuardedModelFetch,
  consumeGoogleGenerateContentStream,
  projectGoogleMessages,
  createGoogleVideoPlaceholder,
  GOOGLE_VIDEO_SLOT_OMISSION,
  materializeGoogleVideoSlots,
  type GoogleVideoSlots,
  requiresGoogleToolCallId,
  convertGoogleTools,
  type GoogleStreamChunk as GoogleSseChunk,
  applyProviderPayloadHook,
  createEmptyTransportUsage,
  createWritableTransportEventStream,
  failTransportStream,
  mergeTransportHeaders,
  notifyProviderHttpResponse,
  sanitizeTransportPayloadText,
  stripSystemPromptCacheBoundary,
  transformTransportMessages,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGeminiAuth } from "./gemini-auth.js";
import { openGoogleInteraction } from "./interactions-opening.js";
import { stripGoogleProviderPrefix } from "./model-id.js";
import { isGoogleGeminiTextModelId } from "./provider-models.js";
import {
  isOfficialGoogleAiStudioBaseUrl,
  normalizeGoogleApiBaseUrl,
  resolveHeliumThinkingFloor,
  shouldStreamGoogleToolArguments,
} from "./provider-policy.js";
import {
  normalizeGoogleVertexEndpointBaseUrl,
  resolveGoogleVertexLocationId,
  resolveGoogleVertexProjectId,
  resolveGoogleVertexOrigin,
} from "./src/google-api-base-url.js";
import {
  isGoogleGemini3FlashModel,
  isGoogleGemini3ProModel,
  resolveGoogleGemini3ThinkingLevel,
  type GoogleThinkingLevel,
} from "./thinking-api.js";
import { collectGoogleTransportApiKeys } from "./transport-api-keys.js";
import { hasGoogleFirstResponseActivity, parseGoogleSseChunks } from "./transport-stream-sse.js";
import { isGoogleVertexCredentialsMarker } from "./vertex-adc-config.js";
import { resolveGoogleVertexAuthorizedUserHeaders } from "./vertex-adc.js";

type CanonicalGoogleTransportApi = "google-generative-ai" | "google-vertex";
type GoogleTransportApi = CanonicalGoogleTransportApi | "openclaw-google-generative-ai-transport";

type GoogleTransportModel = ProviderModel<GoogleTransportApi> & {
  headers?: ModelRequestHeaders;
  provider: string;
};

type GoogleTransportOptions = SimpleStreamOptions &
  ProviderCallStreamOptions & {
    openclawProviderRetryManaged?: boolean;
    cachedContent?: string;
    topP?: number;
    seed?: number;
    toolChoice?:
      | "auto"
      | "none"
      | "any"
      | "required"
      | {
          type: "function";
          function: {
            name: string;
          };
        };
    thinking?: {
      enabled: boolean;
      budgetTokens?: number;
      level?: GoogleThinkingLevel;
    };
  };

type GoogleGenerateContentRequest = {
  cachedContent?: string;
  contents: Array<Record<string, unknown>>;
  generationConfig?: Record<string, unknown>;
  systemInstruction?: Record<string, unknown>;
  tools?: Array<Record<string, unknown>>;
  toolConfig?: Record<string, unknown>;
};

const GOOGLE_NATIVE_VIDEO_MIME: ReadonlySet<string> = new Set([
  "video/mp4",
  "video/mpeg",
  "video/quicktime",
  "video/avi",
  "video/x-flv",
  "video/mpg",
  "video/webm",
  "video/wmv",
  "video/3gpp",
]);
const GOOGLE_VIDEO_MIME_OMISSION = "(video omitted: unsupported Google video MIME type)";
const GOOGLE_REQUEST_BYTES_EXCLUSIVE = 20_000_000;

const GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_DEFAULT_MS = 45_000;
const GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_ENV = "OPENCLAW_GOOGLE_GEMINI_FIRST_RESPONSE_RETRY_MS";
// Compare Google-owned publisher resources without changing outbound request paths.
const GOOGLE_VERTEX_MODEL_RESOURCE_PREFIX =
  /^(?:projects\/[^/]+\/locations\/[^/]+\/)?publishers\/google\/models\//u;

const GOOGLE_VERTEX_DEFAULT_API_VERSION = "v1";

let toolCallCounter = 0;

function normalizeGoogleTransportRouteApi(
  api: string | undefined,
): CanonicalGoogleTransportApi | undefined {
  switch (api) {
    case "google-generative-ai":
    case "openclaw-google-generative-ai-transport":
      return "google-generative-ai";
    case "google-vertex":
      return "google-vertex";
    default:
      return undefined;
  }
}

function normalizeGoogleTransportModelRoute(model: GoogleTransportModel): GoogleTransportModel {
  const api = normalizeGoogleTransportRouteApi(model.api);
  return api && api !== model.api ? Object.assign({}, model, { api }) : model;
}

function canonicalGoogleModel(model: GoogleTransportModel): Model<GoogleTransportApi> {
  return {
    ...model,
    input: model.input.filter((type) => type !== "video"),
  } as Model<GoogleTransportApi>;
}

function supportsGoogleNativeVideo(model: GoogleTransportModel): boolean {
  return (
    model.provider === "google" &&
    normalizeGoogleTransportRouteApi(model.api) === "google-generative-ai" &&
    isOfficialGoogleAiStudioBaseUrl(model.baseUrl) &&
    isGoogleGeminiTextModelId(model.id) &&
    model.input.includes("video")
  );
}

function normalizeGoogleTransportMessageRoutes(messages: Context["messages"]): Context["messages"] {
  return messages.map((msg) => {
    if (msg.role !== "assistant") {
      return msg;
    }
    const api = normalizeGoogleTransportRouteApi(msg.api);
    return api && api !== msg.api ? Object.assign({}, msg, { api }) : msg;
  });
}

function mapToolChoice(
  choice: GoogleTransportOptions["toolChoice"],
): { mode: "AUTO" | "NONE" | "ANY"; allowedFunctionNames?: string[] } | undefined {
  if (!choice) {
    return undefined;
  }
  if (typeof choice === "object" && choice.type === "function") {
    return { mode: "ANY", allowedFunctionNames: [choice.function.name] };
  }
  switch (choice) {
    case "none":
      return { mode: "NONE" };
    case "any":
    case "required":
      return { mode: "ANY" };
    default:
      return { mode: "AUTO" };
  }
}

function mapStopReasonString(reason: string): "stop" | "length" | "error" {
  if (reason === "STOP") {
    return "stop";
  }
  return reason === "MAX_TOKENS" || reason === "CONTINUATION" ? "length" : "error";
}

function normalizeToolCallId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function resolveGoogleModelPath(modelId: string): string {
  if (modelId.startsWith("models/") || modelId.startsWith("tunedModels/")) {
    return modelId;
  }
  return `models/${stripGoogleProviderPrefix(modelId)}`;
}

function resolveGoogleVertexProject(options: GoogleTransportOptions | undefined): string {
  const project = resolveGoogleVertexProjectId({
    project: (options as { project?: unknown } | undefined)?.project,
  });
  if (!project) {
    throw new Error(
      "Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT or pass project in options.",
    );
  }
  return project;
}

function resolveGoogleVertexLocation(
  model: GoogleTransportModel,
  options: GoogleTransportOptions | undefined,
): string {
  const location = resolveGoogleVertexLocationId({
    location: (options as { location?: unknown } | undefined)?.location,
    baseUrl: model.baseUrl,
  });
  if (!location) {
    throw new Error(
      "Vertex AI requires a location. Set a Vertex model baseUrl, GOOGLE_CLOUD_LOCATION, or pass location in options.",
    );
  }
  return location;
}

function resolveGoogleVertexBaseOrigin(model: GoogleTransportModel, location: string): string {
  const configured = normalizeOptionalString(model.baseUrl);
  if (configured && !configured.includes("{location}")) {
    return normalizeGoogleVertexEndpointBaseUrl(configured, { preserveProxyPath: false });
  }
  return resolveGoogleVertexOrigin(location);
}

export function buildGoogleGenerativeAiParams(
  model: GoogleTransportModel,
  context: Context | ProviderContext,
  options?: GoogleTransportOptions,
  videoSlots?: GoogleVideoSlots,
): GoogleGenerateContentRequest {
  const generationConfig: Record<string, unknown> = buildGoogleGenerationConfig(
    model,
    options?.thinking ?? buildGoogleSimpleThinking(canonicalGoogleModel(model), options),
    options?.maxTokens,
  );
  for (const key of ["temperature", "topP", "seed"] as const) {
    if (typeof options?.[key] === "number") {
      generationConfig[key] = options[key];
    }
  }
  if (options?.stop !== undefined && options.stop.length > 0) {
    generationConfig.stopSequences = options.stop;
  }

  const routeModel = normalizeGoogleTransportModelRoute(model);
  const contents = projectGoogleMessages({
    model: routeModel,
    messages: transformTransportMessages(
      normalizeGoogleTransportMessageRoutes(context.messages as Context["messages"]),
      canonicalGoogleModel(routeModel),
      (id) => (requiresGoogleToolCallId(model.id) ? normalizeToolCallId(id) : id),
      // Projection replays only same-route signatures; keep them through route aliases.
      { preserveCrossModelToolCallThoughtSignature: true },
    ) as ProviderContext["messages"],
    tools: context.tools,
    replay: "managed",
    // Every Gemini API model accepts the skip sentinel; Gemini 3+ requires it. Gating
    // on the model id breaks when Google serves an id with a newer model.
    requiresToolCallSignature: true,
    videoPart: (video) =>
      createGoogleVideoPlaceholder(video, videoSlots, { text: GOOGLE_VIDEO_SLOT_OMISSION }),
  });
  const params: GoogleGenerateContentRequest = { contents };
  const cachedContent =
    typeof options?.cachedContent === "string" ? options.cachedContent.trim() : "";
  if (cachedContent) {
    params.cachedContent = cachedContent;
  }
  if (Object.keys(generationConfig).length > 0) {
    params.generationConfig = generationConfig;
  }
  if (!cachedContent && context.systemPrompt) {
    params.systemInstruction = {
      parts: [
        {
          text: sanitizeTransportPayloadText(stripSystemPromptCacheBoundary(context.systemPrompt)),
        },
      ],
    };
  }
  if (!cachedContent && context.tools?.length) {
    params.tools = convertGoogleTools(context.tools);
    const toolChoice = mapToolChoice(options?.toolChoice);
    if (toolChoice) {
      params.toolConfig = {
        functionCallingConfig: toolChoice,
      };
    }
  }
  return params;
}

function replaceGooglePartWithText(part: Record<string, unknown>, text: string): void {
  Object.keys(part).forEach((key) => Reflect.deleteProperty(part, key));
  part.text = text;
}

function serializeGoogleRequest(
  request: GoogleGenerateContentRequest,
  videoSlots: Record<string, unknown>[],
): string {
  let body = JSON.stringify(request);
  for (const slot of videoSlots.toReversed()) {
    if (Buffer.byteLength(body, "utf8") < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
    replaceGooglePartWithText(slot, GOOGLE_VIDEO_SLOT_OMISSION);
    body = JSON.stringify(request);
  }
  if (Buffer.byteLength(body, "utf8") >= GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    throw new Error(
      `Google request body must be smaller than ${GOOGLE_REQUEST_BYTES_EXCLUSIVE} bytes`,
    );
  }
  return body;
}

function resolveGoogleGemini3FirstResponseRetryMs(): number {
  const raw = process.env[GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_ENV];
  return parseStrictNonNegativeInteger(raw) ?? GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_DEFAULT_MS;
}

function buildGoogleGemini3FirstResponseRetryParams(params: {
  model: GoogleTransportModel;
  request: GoogleGenerateContentRequest;
}): GoogleGenerateContentRequest | undefined {
  const thinkingLevel =
    resolveHeliumThinkingFloor(params.model.id, params.model.thinkingLevelMap) ??
    resolveGoogleGemini3ThinkingLevel({ modelId: params.model.id, thinkingLevel: "off" });
  if (!thinkingLevel) {
    return undefined;
  }
  const generationConfig = params.request.generationConfig;
  const thinkingConfig = {
    ...(generationConfig?.thinkingConfig as Record<string, unknown> | undefined),
  };

  // Gemini 3 defaults to dynamic high thinking when the request omits an
  // explicit level. On a zero-output stall, retry with the smallest supported
  // native level and suppress thought streaming so the recovery call prioritizes
  // producing a visible first token.
  delete thinkingConfig.thinkingBudget;
  delete thinkingConfig.includeThoughts;
  thinkingConfig.thinkingLevel = thinkingLevel;
  return {
    ...params.request,
    generationConfig: { ...generationConfig, thinkingConfig },
  };
}

function createChildSignal(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (!signal.aborted && timeoutMs > 0) {
    timeout = setTimeout(() => {
      timedOut = true;
      timeout = undefined;
      controller.abort(new Error("Google Gemini first response retry deadline reached"));
    }, timeoutMs);
    timeout.unref?.();
  }
  const clearDeadline = () => {
    clearTimeout(timeout);
    timeout = undefined;
  };
  return {
    signal,
    timedOut: () => timedOut,
    clearDeadline,
  };
}

type GoogleSseAttempt =
  | {
      type: "ready";
      chunks: AsyncGenerator<GoogleSseChunk>;
      [Symbol.asyncDispose](): Promise<void>;
    }
  | { type: "timeout" };

async function openGoogleSseAttempt(params: {
  guardedFetch: ReturnType<typeof buildGuardedModelFetch>;
  url: string;
  headers: Record<string, string>;
  kind: CanonicalGoogleTransportApi;
  request: GoogleGenerateContentRequest;
  videoSlots: Record<string, unknown>[];
  parentSignal?: AbortSignal;
  firstResponseTimeoutMs: number;
  errorPrefix: string;
  model: GoogleTransportModel;
  options: GoogleTransportOptions | undefined;
}): Promise<GoogleSseAttempt> {
  const attemptSignal =
    params.firstResponseTimeoutMs > 0
      ? createChildSignal(params.parentSignal, params.firstResponseTimeoutMs)
      : undefined;
  const signal = attemptSignal?.signal ?? params.parentSignal;
  try {
    const response = await params.guardedFetch(params.url, {
      method: "POST",
      headers: params.headers,
      body: serializeGoogleRequest(params.request, params.videoSlots),
      signal,
    });
    // Response hooks share the first-response deadline. A stalled hook must cancel
    // the unread body and enter the same Gemini fallback as a stalled fetch or body.
    await notifyProviderHttpResponse({
      options: params.options,
      response,
      model: canonicalGoogleModel(params.model),
      signal,
    });
    if (!response.ok) {
      attemptSignal?.clearDeadline();
      const errorOptions = {
        signal,
        includeRetryFloor:
          params.kind === "google-vertex" &&
          params.options?.openclawProviderRetryManaged &&
          (response.status === 429 || response.status === 503),
      };
      throw await createProviderHttpError(response, params.errorPrefix, errorOptions);
    }
    const chunks = parseGoogleSseChunks(response, signal);
    const prefetched: GoogleSseChunk[] = [];
    for (;;) {
      // Opening owns first-frame errors, including when no retry timer is active.
      const first = await chunks.next();
      if (first.done) {
        break;
      }
      prefetched.push(first.value);
      if (!attemptSignal || hasGoogleFirstResponseActivity(first.value)) {
        break;
      }
    }
    attemptSignal?.clearDeadline();
    return {
      type: "ready",
      chunks: (async function* () {
        yield* prefetched;
        yield* chunks;
      })(),
      async [Symbol.asyncDispose]() {
        await chunks.return(undefined);
      },
    };
  } catch (error) {
    attemptSignal?.clearDeadline();
    if (attemptSignal?.timedOut() && !params.parentSignal?.aborted) {
      return { type: "timeout" };
    }
    throw error;
  }
}

function createGoogleTransportStreamFn(kind: CanonicalGoogleTransportApi): StreamFn {
  return (rawModel, context, rawOptions) => {
    const model = rawModel as GoogleTransportModel;
    const canonicalModel = canonicalGoogleModel(model);
    const options = rawOptions as GoogleTransportOptions | undefined;
    const { eventStream, stream } = createWritableTransportEventStream();
    void (async () => {
      const output = buildAssistantMessage({
        model: { api: kind, provider: model.provider, id: model.id },
        content: [],
        usage: createEmptyTransportUsage(),
        stopReason: "stop",
      });
      try {
        const apiKey = options?.apiKey ?? getEnvApiKey(model.provider);
        const guardedFetch = buildGuardedModelFetch(canonicalModel);
        const providerContext = supportsGoogleNativeVideo(model)
          ? await resolveProviderContext(context, options)
          : context;
        const videoSlots: GoogleVideoSlots = new Map();
        let params = buildGoogleGenerativeAiParams(model, providerContext, options, videoSlots);
        const nextParams = await applyProviderPayloadHook(options, params, canonicalModel);
        params = nextParams as GoogleGenerateContentRequest;
        const trustedVideoSlots: Record<string, unknown>[] = [];
        materializeGoogleVideoSlots(
          params,
          videoSlots,
          (slot, video) => {
            if (!GOOGLE_NATIVE_VIDEO_MIME.has(video.mimeType)) {
              replaceGooglePartWithText(slot, GOOGLE_VIDEO_MIME_OMISSION);
              return;
            }
            slot.inlineData = { mimeType: video.mimeType, data: video.data };
            trustedVideoSlots.push(slot);
          },
          (part) => {
            const inlineData = isRecord(part.inlineData) ? part.inlineData : undefined;
            if (normalizeLowercaseStringOrEmpty(inlineData?.mimeType).startsWith("video/")) {
              replaceGooglePartWithText(part, GOOGLE_VIDEO_SLOT_OMISSION);
            }
          },
        );
        let requestUrl: string;
        if (kind === "google-vertex") {
          const project = encodeURIComponent(resolveGoogleVertexProject(options));
          const location = encodeURIComponent(resolveGoogleVertexLocation(model, options));
          // Mirror resolveGoogleModelPath: strip the google/ provider prefix so a
          // provider-qualified id does not become an invalid models/google%2F... path.
          const modelId = encodeURIComponent(stripGoogleProviderPrefix(model.id));
          const origin = resolveGoogleVertexBaseOrigin(model, decodeURIComponent(location));
          requestUrl = `${origin}/${GOOGLE_VERTEX_DEFAULT_API_VERSION}/projects/${project}/locations/${location}/publishers/google/models/${modelId}:streamGenerateContent?alt=sse`;
        } else {
          const baseUrl = normalizeGoogleApiBaseUrl(model.baseUrl);
          requestUrl = `${baseUrl}/${resolveGoogleModelPath(model.id)}:streamGenerateContent?alt=sse`;
        }
        const fetchImpl = (options as { fetch?: typeof fetch } | undefined)?.fetch;
        const openSse = async (apiKeyForRequest: string | undefined) => {
          const optionHeaders = options?.headers;
          let requestHeaders: ModelRequestHeaders;
          if (kind === "google-vertex") {
            const authHeaders = isGoogleVertexCredentialsMarker(apiKeyForRequest)
              ? await resolveGoogleVertexAuthorizedUserHeaders(fetchImpl)
              : { "x-goog-api-key": apiKeyForRequest };
            requestHeaders = mergeTransportHeaders(
              {
                "Content-Type": "application/json",
                accept: "text/event-stream",
              },
              authHeaders,
              model.headers,
              optionHeaders,
            ) ?? {
              "Content-Type": "application/json",
              accept: "text/event-stream",
            };
          } else {
            const authHeaders = apiKeyForRequest
              ? parseGeminiAuth(apiKeyForRequest).headers
              : undefined;
            requestHeaders = resolveProviderRequestHeaders({
              provider: model.provider,
              api: normalizeGoogleTransportRouteApi(model.api),
              baseUrl: model.baseUrl,
              capability: "llm",
              transport: "stream",
              defaultHeaders: mergeTransportHeaders(
                {
                  "Content-Type": "application/json",
                  accept: "text/event-stream",
                },
                authHeaders,
                model.headers,
              ),
              callerHeaders: optionHeaders,
              precedence: "caller-wins",
            }) ?? {
              "Content-Type": "application/json",
              accept: "text/event-stream",
            };
          }
          const request = params;
          const requestContext = {
            kind,
            model,
            options,
            guardedFetch,
            url: requestUrl,
            headers: omitNullRequestHeaders(requestHeaders) ?? {},
            request,
            videoSlots: trustedVideoSlots,
          };
          const errorPrefix =
            kind === "google-vertex"
              ? "Google Vertex AI API error"
              : "Google Generative AI API error";
          const retryMs =
            !options?.openclawProviderRetryManaged &&
            kind === "google-generative-ai" &&
            isOfficialGoogleAiStudioBaseUrl(model.baseUrl) &&
            (isGoogleGemini3ProModel(model.id) || isGoogleGemini3FlashModel(model.id))
              ? resolveGoogleGemini3FirstResponseRetryMs()
              : 0;
          const firstAttempt = await openGoogleSseAttempt({
            ...requestContext,
            parentSignal: options?.signal,
            firstResponseTimeoutMs: retryMs,
            errorPrefix,
          });
          if (firstAttempt.type === "ready") {
            return firstAttempt;
          }

          // The first serialization owns video shedding. Clone only after it times out
          // so the retry inherits those exact omissions instead of restoring stale bytes.
          const retryRequest = buildGoogleGemini3FirstResponseRetryParams({ model, request })!;
          const retryAttempt = await openGoogleSseAttempt({
            ...requestContext,
            request: retryRequest,
            parentSignal: options?.signal,
            firstResponseTimeoutMs: 0,
            errorPrefix,
          });
          if (retryAttempt.type === "timeout") {
            throw new Error("Google Gemini first response retry timed out unexpectedly");
          }
          return retryAttempt;
        };
        const apiKeys =
          kind === "google-generative-ai"
            ? collectGoogleTransportApiKeys(model, options, apiKey)
            : [];
        await using sse =
          apiKeys.length > 0
            ? await executeWithApiKeyRotation({
                provider: model.provider,
                apiKeys,
                transientRetry: options?.openclawProviderRetryManaged
                  ? false
                  : providerOperationRetryConfig("read"),
                execute: openSse,
              })
            : await openSse(apiKey);
        await consumeGoogleGenerateContentStream({
          chunks: sse.chunks,
          model: canonicalModel,
          output,
          tools: providerContext.tools,
          stream,
          signal: options?.signal,
          nextToolCallId: (name) => `${name || "tool"}_${Date.now()}_${++toolCallCounter}`,
          // Managed SSE has always accumulated text deltas; the SDK preserves signed Parts.
          profile: "managed",
          normalizeModelId: (id) =>
            resolveGoogleModelPath(id.replace(GOOGLE_VERTEX_MODEL_RESOURCE_PREFIX, "")),
          resolveStopReason: mapStopReasonString,
        });
      } catch (error) {
        // Reuse the projection's timing parser without retaining provider headers.
        // The clipped error body may omit RetryInfo or carry a shorter wait.
        if (
          kind === "google-vertex" &&
          options?.openclawProviderRetryManaged &&
          !options.signal?.aborted &&
          error instanceof ProviderHttpError &&
          (error.status === 429 || error.status === 503) &&
          error.retryAfterMs !== undefined
        ) {
          Object.defineProperty(error, "headers", {
            value: { "retry-after-ms": error.retryAfterMs },
          });
        }
        failTransportStream({ stream, output, signal: options?.signal, error });
      }
    })();
    return eventStream;
  };
}

export function createGoogleGenerativeAiTransportStreamFn(): StreamFn {
  return createGoogleTransportStreamFn("google-generative-ai");
}

export function createGoogleVertexTransportStreamFn(): StreamFn {
  return createGoogleTransportStreamFn("google-vertex");
}

export function createGoogleInteractionsTransportStreamFn(): StreamFn {
  return (model, context, rawOptions) => {
    // SAFETY: the retry wrapper adds an optional boolean flag to the standard stream options.
    const options = rawOptions as GoogleTransportOptions | undefined;
    const { eventStream, stream } = createWritableTransportEventStream();
    void (async () => {
      const output = buildAssistantMessage({
        model,
        content: [],
        usage: createEmptyTransportUsage(),
        stopReason: "stop",
      });
      try {
        const provider = getApiProvider("google-interactions");
        if (!provider) {
          throw new Error("Google Interactions transport is unavailable");
        }
        const apiKey = options?.apiKey ?? getEnvApiKey(model.provider);
        const openStream = async (requestApiKey: string | undefined) => {
          // Google plan tokens use the per-user-quota endpoint; other providers retain
          // their existing bearer-header translation.
          const bearer = requestApiKey
            ? parseGeminiAuth(requestApiKey).headers.Authorization
            : undefined;
          const perUserQuota = model.provider === "google" && bearer !== undefined;
          const streamFunctionCallArguments = shouldStreamGoogleToolArguments(model, perUserQuota);
          const source = provider.streamSimple(model, context, {
            ...options,
            apiKey: perUserQuota ? bearer.slice("Bearer ".length) : requestApiKey,
            ...(streamFunctionCallArguments ? { streamFunctionCallArguments } : {}),
            ...(perUserQuota
              ? { perUserQuota }
              : bearer
                ? {
                    headers: { Authorization: bearer, "x-goog-api-key": null, ...options?.headers },
                  }
                : {}),
          });
          return openGoogleInteraction(source, perUserQuota);
        };
        const apiKeys = collectGoogleTransportApiKeys(model, options, apiKey);
        const opened =
          apiKeys.length > 0
            ? await executeWithApiKeyRotation({
                provider: model.provider,
                apiKeys,
                transientRetry: options?.openclawProviderRetryManaged
                  ? false
                  : providerOperationRetryConfig("read"),
                execute: openStream,
              })
            : await openStream(apiKey);
        if (!opened.first.done) {
          stream.push(opened.first.value);
        }
        for (;;) {
          const next = await opened.iterator.next();
          if (next.done) {
            break;
          }
          stream.push(next.value);
        }
        stream.end();
      } catch (error) {
        failTransportStream({ stream, output, signal: options?.signal, error });
      }
    })();
    return eventStream;
  };
}

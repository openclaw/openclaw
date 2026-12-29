import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  PROVIDER_MODEL_INPUT,
  getApiProvider,
  getEnvApiKey,
  resolveProviderContext,
  type Context,
  type Model,
  type ModelRequestHeaders,
  type ProviderContext,
} from "openclaw/plugin-sdk/llm";
import { parseStrictNonNegativeInteger } from "openclaw/plugin-sdk/number-runtime";
import { executeWithApiKeyRotation } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  createProviderHttpError,
  ProviderHttpError,
  providerOperationRetryConfig,
  readResponseTextLimited,
  resolveGoogleVertexOrigin,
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
  prepareFinalModelRequestJson,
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
  prepareSystemPrompt,
  transformTransportMessages,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import {
  resolveHttpResponseRetryFloorSeconds,
  sleepWithAbort,
} from "openclaw/plugin-sdk/retry-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { parseGeminiAuth } from "./gemini-auth.js";
import { stripGoogleProviderPrefix } from "./model-id.js";
import { readGooglePlanAuthError } from "./plan-errors.js";
import { GOOGLE_STREAMED_TOOL_ARGUMENT_MODEL_IDS } from "./plan-models.js";
import { isGoogleGeminiTextModelId } from "./provider-models.js";
import { isOfficialGoogleAiStudioBaseUrl, normalizeGoogleApiBaseUrl } from "./provider-policy.js";
import {
  normalizeGoogleVertexEndpointBaseUrl,
  resolveGoogleVertexLocationId,
  resolveGoogleVertexProjectId,
} from "./src/google-api-base-url.js";
import {
  isGoogleGemini3FlashModel,
  isGoogleGemini3ProModel,
  resolveGoogleGemini3ThinkingLevel,
} from "./thinking-api.js";
import { collectGoogleTransportApiKeys, hasGoogleAuthHeader } from "./transport-api-keys.js";
import {
  finalizeGoogleContinuationRequest,
  type prepareGoogleContinuation,
} from "./transport-continuation.js";
import {
  assertGoogleRequestSize,
  replaceGooglePartWithText,
  serializeGoogleRequest,
} from "./transport-request-body.js";
import { hasGoogleFirstResponseActivity, parseGoogleSseChunks } from "./transport-stream-sse.js";
import type {
  CanonicalGoogleTransportApi,
  GoogleGenerateContentRequest,
  GoogleSseAttempt,
  GoogleSseAttemptParams,
  GoogleTransportApi,
  GoogleTransportModel,
  GoogleTransportOptions,
} from "./transport-stream-types.js";
import { isGoogleVertexCredentialsMarker } from "./vertex-adc-config.js";
import {
  clearGoogleVertexAdcTokenCache,
  resolveGoogleVertexAuthorizedUserHeaders,
} from "./vertex-adc.js";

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

const GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_DEFAULT_MS = 45_000;
const GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_ENV = "OPENCLAW_GOOGLE_GEMINI_FIRST_RESPONSE_RETRY_MS";
const GOOGLE_VERTEX_STREAM_MAX_RETRIES = 2;
const GOOGLE_VERTEX_STREAM_RETRY_BASE_DELAY_MS = 250;
const GOOGLE_VERTEX_STREAM_RETRY_MAX_DELAY_MS = 2_000;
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
    input: model.input.filter((type) => type === "text" || type === "image"),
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
  historicalAudio?: WeakSet<object>,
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
      { preserveCrossModelToolCallThoughtSignature: true },
    ) as ProviderContext["messages"],
    tools: context.tools,
    replay: "managed",
    historicalAudio,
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
    const prompt = prepareSystemPrompt(context.systemPrompt, context.preparedSystemPrompt);
    const relocation = prompt.relocation;
    if (relocation) {
      contents.unshift({ role: "user", parts: [{ text: relocation.relocatable }] });
    }
    params.systemInstruction = {
      parts: [{ text: relocation?.remainingPrompt ?? prompt.instructions }],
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

function resolveGoogleGemini3FirstResponseRetryMs(): number {
  const raw = process.env[GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_ENV];
  return parseStrictNonNegativeInteger(raw) ?? GOOGLE_GEMINI3_FIRST_RESPONSE_RETRY_DEFAULT_MS;
}

function buildGoogleGemini3FirstResponseRetryParams(params: {
  model: GoogleTransportModel;
  request: GoogleGenerateContentRequest;
}): GoogleGenerateContentRequest | undefined {
  const thinkingLevel = resolveGoogleGemini3ThinkingLevel({
    modelId: params.model.id,
    thinkingLevel: "off",
    thinkingLevelMap: params.model.thinkingLevelMap,
  });
  if (!thinkingLevel) {
    return undefined;
  }
  const generationConfig = params.request.generationConfig;
  const thinkingConfig = {
    ...(generationConfig?.thinkingConfig as Record<string, unknown> | undefined),
  };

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

function rejectsVertexRequestParameter(body: string): boolean {
  let value: unknown = safeParseJson(body);
  for (let depth = 0; depth <= 4; depth++) {
    if (typeof value === "string") {
      value = safeParseJson(value);
    }
    const response: unknown = Array.isArray(value) && value.length === 1 ? value[0] : value;
    if (!isRecord(response)) {
      return false;
    }
    const error = isRecord(response.error) ? response.error : response;
    const attempts = error.attempts ?? response.attempts;
    if (attempts === undefined) {
      return (
        normalizeLowercaseStringOrEmpty(error.code) === "unknown_parameter" ||
        (normalizeLowercaseStringOrEmpty(error.type) === "invalid_request_error" &&
          Boolean(normalizeOptionalString(error.param)))
      );
    }
    const selected: unknown = Array.isArray(attempts) ? attempts.at(-1) : undefined;
    if (!isRecord(selected)) {
      return false;
    }
    value = selected.details ?? selected;
  }
  return false;
}

async function resolveGoogleVertexStreamRetryDelayMs(
  response: Response,
  retryIndex: number,
  maxDelayMs: number,
  signal?: AbortSignal,
): Promise<number | undefined> {
  let bodyText: string | undefined;
  try {
    bodyText = await readResponseTextLimited(response.clone(), 16 * 1024, { signal });
  } catch {
    signal?.throwIfAborted();
  }
  if (bodyText && rejectsVertexRequestParameter(bodyText)) {
    return undefined;
  }
  const floorSeconds = resolveHttpResponseRetryFloorSeconds({
    headers: response.headers,
    status: response.status,
    bodyText,
  });
  if (floorSeconds !== undefined) {
    const floorMs = Math.ceil(floorSeconds * 1_000);
    return floorMs > maxDelayMs ? undefined : floorMs;
  }
  const backoffMs = GOOGLE_VERTEX_STREAM_RETRY_BASE_DELAY_MS * 2 ** (retryIndex - 1);
  return Math.min(maxDelayMs, Math.round(backoffMs * (1 + 0.25 * Math.random())));
}

function usesEffectiveGoogleVertexAdc(
  apiKey: string | undefined,
  modelHeaders: ModelRequestHeaders | undefined,
  optionHeaders: ModelRequestHeaders | undefined,
): boolean {
  return (
    isGoogleVertexCredentialsMarker(apiKey) &&
    !hasGoogleAuthHeader(modelHeaders) &&
    !hasGoogleAuthHeader(optionHeaders)
  );
}

async function fetchGooglePreStreamResponse(params: {
  kind: CanonicalGoogleTransportApi;
  guardedFetch: ReturnType<typeof buildGuardedModelFetch>;
  url: string;
  headers: Record<string, string>;
  body: BodyInit;
  options: GoogleSseAttemptParams["options"];
  signal?: AbortSignal;
}): Promise<Response> {
  const maxRetries =
    params.kind === "google-vertex" && !params.options?.openclawProviderRetryManaged
      ? GOOGLE_VERTEX_STREAM_MAX_RETRIES
      : 0;
  const requestedMaxDelayMs = params.options?.maxRetryDelayMs;
  const maxDelayMs =
    requestedMaxDelayMs !== undefined &&
    Number.isFinite(requestedMaxDelayMs) &&
    requestedMaxDelayMs >= 0
      ? Math.min(Math.floor(requestedMaxDelayMs), GOOGLE_VERTEX_STREAM_RETRY_MAX_DELAY_MS)
      : GOOGLE_VERTEX_STREAM_RETRY_MAX_DELAY_MS;
  for (let retryIndex = 1; ; retryIndex += 1) {
    const response = await params.guardedFetch(params.url, {
      method: "POST",
      headers: params.headers,
      body: params.body,
      signal: params.signal,
    });
    if (
      response.ok ||
      retryIndex > maxRetries ||
      (response.status !== 429 && response.status !== 503) ||
      params.signal?.aborted
    ) {
      return response;
    }
    const delayMs = await resolveGoogleVertexStreamRetryDelayMs(
      response,
      retryIndex,
      maxDelayMs,
      params.signal,
    );
    if (delayMs === undefined) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    await sleepWithAbort(delayMs, params.signal, { ref: false });
  }
}

async function openGoogleSseAttempt(params: GoogleSseAttemptParams): Promise<GoogleSseAttempt> {
  const attemptSignal =
    params.firstResponseTimeoutMs > 0
      ? createChildSignal(params.parentSignal, params.firstResponseTimeoutMs)
      : undefined;
  const signal = attemptSignal?.signal ?? params.parentSignal;
  try {
    const wireJson = serializeGoogleRequest(
      params.request,
      params.videoSlots,
      params.historicalAudio,
      params.originalContents,
    );
    const body = params.finalJson ? await params.finalJson(wireJson) : wireJson;
    if (typeof body !== "string") {
      assertGoogleRequestSize(body.byteLength);
    }
    signal?.throwIfAborted();
    const response = await fetchGooglePreStreamResponse({
      kind: params.kind,
      guardedFetch: params.guardedFetch,
      url: params.url,
      headers: params.headers,
      body,
      options: params.options,
      signal,
    });
    await notifyProviderHttpResponse({
      options: params.options,
      response,
      model: canonicalGoogleModel(params.model),
      signal,
    });
    if (!response.ok) {
      attemptSignal?.clearDeadline();
      throw await createProviderHttpError(response, params.errorPrefix, {
        includeRetryFloor:
          params.kind === "google-vertex" &&
          params.options?.openclawProviderRetryManaged &&
          (response.status === 429 || response.status === 503),
      });
    }
    if (
      params.requireEof &&
      response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "text/event-stream"
    ) {
      await response.body?.cancel();
      throw new Error("Google continuation requires the native SSE response format");
    }
    const chunks = parseGoogleSseChunks(response, signal, params.requireEof);
    const prefetched: GoogleSseChunk[] = [];
    for (;;) {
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
        const clawRouterRequestUrl =
          kind === "google-generative-ai" && model.provider === "clawrouter"
            ? `${normalizeGoogleApiBaseUrl(model.baseUrl)}/${resolveGoogleModelPath(model.id)}:streamGenerateContent?alt=sse`
            : undefined;
        const routedContinuation =
          clawRouterRequestUrl !== undefined &&
          new URL(clawRouterRequestUrl).pathname.includes("/v1/native/google-gemini/");
        let continuation: ReturnType<typeof prepareGoogleContinuation> | undefined;
        let continuationHeaders: Record<string, string> | undefined;
        const input = options?.[PROVIDER_MODEL_INPUT] ?? model.input;
        const requestModel = input === model.input ? model : { ...model, input };
        const providerContext =
          supportsGoogleNativeVideo(requestModel) ||
          ((kind === "google-generative-ai" || kind === "google-vertex") && input.includes("audio"))
            ? await resolveProviderContext(context, options)
            : context;
        const videoSlots: GoogleVideoSlots = new Map();
        const historicalAudio = input.includes("audio") ? new WeakSet<object>() : undefined;
        let params = buildGoogleGenerativeAiParams(
          requestModel,
          providerContext,
          options,
          videoSlots,
          historicalAudio,
        );
        const finalJson = prepareFinalModelRequestJson(
          options,
          routedContinuation
            ? (payload) => {
                const finalized = finalizeGoogleContinuationRequest(payload, {
                  model: canonicalModel,
                  url: clawRouterRequestUrl,
                  headers: continuationHeaders,
                  options,
                });
                continuation = finalized.continuation;
                return finalized.request;
              }
            : undefined,
        );
        const originalContents = params.contents;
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
          const modelId = encodeURIComponent(stripGoogleProviderPrefix(model.id));
          const origin = resolveGoogleVertexBaseOrigin(model, decodeURIComponent(location));
          requestUrl = `${origin}/${GOOGLE_VERTEX_DEFAULT_API_VERSION}/projects/${project}/locations/${location}/publishers/google/models/${modelId}:streamGenerateContent?alt=sse`;
        } else {
          requestUrl =
            clawRouterRequestUrl ??
            `${normalizeGoogleApiBaseUrl(model.baseUrl)}/${resolveGoogleModelPath(model.id)}:streamGenerateContent?alt=sse`;
        }
        const fetchImpl = (options as { fetch?: typeof fetch } | undefined)?.fetch;
        const guardedFetch = routedContinuation
          ? buildGuardedModelFetch(canonicalModel, undefined, { sanitizeSse: false })
          : buildGuardedModelFetch(canonicalModel);
        if (options?.googleContinuation && !routedContinuation) {
          throw new Error("Google continuation requires the original ClawRouter native route");
        }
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
          const headers = omitNullRequestHeaders(requestHeaders) ?? {};
          if (routedContinuation) {
            if ("continuationToken" in request || "continuation_token" in request) {
              throw new Error("Google continuation requires a completed response receipt");
            }
            continuationHeaders = headers;
          }
          const requestContext = {
            kind,
            model,
            options,
            guardedFetch,
            url: requestUrl,
            headers,
            request,
            videoSlots: trustedVideoSlots,
            historicalAudio,
            originalContents,
            finalJson,
            requireEof: routedContinuation,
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
        const openGoogleVertexSseWithAdcRefresh = async (apiKeyForRequest: string | undefined) => {
          try {
            return await openSse(apiKeyForRequest);
          } catch (error) {
            if (
              kind !== "google-vertex" ||
              !usesEffectiveGoogleVertexAdc(apiKeyForRequest, model.headers, options?.headers) ||
              !(error instanceof Error && "status" in error && error.status === 401) ||
              options?.signal?.aborted
            ) {
              throw error;
            }
            clearGoogleVertexAdcTokenCache();
            return await openSse(apiKeyForRequest);
          }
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
            : await openGoogleVertexSseWithAdcRefresh(apiKey);
        await consumeGoogleGenerateContentStream({
          chunks: continuation ? continuation.observe(sse.chunks, output) : sse.chunks,
          model: canonicalModel,
          output,
          tools: providerContext.tools,
          stream,
          signal: options?.signal,
          nextToolCallId: (name) => `${name || "tool"}_${Date.now()}_${++toolCallCounter}`,
          profile: "managed",
          normalizeModelId: (id) =>
            resolveGoogleModelPath(id.replace(GOOGLE_VERTEX_MODEL_RESOURCE_PREFIX, "")),
          resolveStopReason: mapStopReasonString,
        });
      } catch (error) {
        delete output.providerReplay;
        failTransportStream({
          stream,
          output,
          signal: options?.signal,
          error,
          retryAfterMs:
            kind === "google-vertex" &&
            options?.openclawProviderRetryManaged &&
            error instanceof ProviderHttpError &&
            (error.status === 429 || error.status === 503)
              ? error.retryAfterMs
              : undefined,
        });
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
  return (model, context, options) => {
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
          const bearer = requestApiKey
            ? parseGeminiAuth(requestApiKey).headers.Authorization
            : undefined;
          const perUserQuota = model.provider === "google" && bearer !== undefined;
          // Google otherwise buffers a whole tool call, which can outlast the idle watchdog.
          const streamFunctionCallArguments =
            GOOGLE_STREAMED_TOOL_ARGUMENT_MODEL_IDS.has(model.id) &&
            (perUserQuota ||
              (model.provider === "google" && isOfficialGoogleAiStudioBaseUrl(model.baseUrl)));
          const source = provider.streamSimple(model, context, {
            ...options,
            apiKey:
              model.provider === "google" && bearer
                ? bearer.slice("Bearer ".length)
                : requestApiKey,
            ...(streamFunctionCallArguments ? { streamFunctionCallArguments } : {}),
            ...(perUserQuota
              ? { perUserQuota }
              : bearer
                ? {
                    headers: { Authorization: bearer, "x-goog-api-key": null, ...options?.headers },
                  }
                : {}),
          });
          const iterator = source[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (!first.done && first.value.type === "error" && perUserQuota) {
            const planAuthError = readGooglePlanAuthError(first.value.error.errorMessage ?? "");
            if (planAuthError) {
              first.value.error.errorCode =
                planAuthError === "scope-missing"
                  ? "google_plan_scope_missing"
                  : "google_plan_client_disabled";
            }
          }
          if (!first.done && first.value.type === "error" && !perUserQuota) {
            await iterator.return?.();
            const failure = new Error(
              first.value.error.errorMessage ?? "Google Interactions request failed",
            );
            throw first.value.error.errorCode === "openclaw.provider_headers_timeout"
              ? Object.assign(failure, { code: Symbol.for("openclaw.provider_headers_timeout") })
              : failure;
          }
          return { first, iterator };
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

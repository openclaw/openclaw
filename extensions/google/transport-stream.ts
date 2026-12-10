import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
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
  sanitizeTransportPayloadText,
  stripSystemPromptCacheBoundary,
  splitSystemPromptRelocatableBoundary,
  transformTransportMessages,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGeminiAuth } from "./gemini-auth.js";
import { stripGoogleProviderPrefix } from "./model-id.js";
import { readGooglePlanAuthError } from "./plan-errors.js";
import { isGoogleGeminiTextModelId } from "./provider-models.js";
import { isOfficialGoogleAiStudioBaseUrl, normalizeGoogleApiBaseUrl } from "./provider-policy.js";
import { resolveGoogleVertexBaseUrlLocation } from "./src/google-api-base-url.js";
import {
  isGoogleGemini3FlashModel,
  isGoogleGemini3ProModel,
  resolveGoogleGemini3ThinkingLevel,
} from "./thinking-api.js";
import { collectGoogleTransportApiKeys } from "./transport-api-keys.js";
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
import { resolveGoogleVertexAuthorizedUserHeaders } from "./vertex-adc.js";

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
  const project =
    normalizeOptionalString((options as { project?: unknown } | undefined)?.project) ||
    normalizeOptionalString(process.env.GOOGLE_CLOUD_PROJECT) ||
    normalizeOptionalString(process.env.GCLOUD_PROJECT);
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
  const location =
    normalizeOptionalString((options as { location?: unknown } | undefined)?.location) ||
    resolveGoogleVertexBaseUrlLocation(model.baseUrl) ||
    normalizeOptionalString(process.env.GOOGLE_CLOUD_LOCATION);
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
    try {
      const url = new URL(configured);
      url.pathname = "";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/$/u, "");
    } catch {
      return configured.replace(/\/+$/u, "");
    }
  }
  if (location === "global") {
    return "https://aiplatform.googleapis.com";
  }
  // Multi-region locations (eu, us) use the dedicated .rep.googleapis.com host
  // with the location embedded in the host, matching @google/genai SDK behavior.
  // A regional prefix (eu-aiplatform.googleapis.com) returns an HTML 404.
  if (location === "eu" || location === "us") {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return `https://${location}-aiplatform.googleapis.com`;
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
    const relocation = splitSystemPromptRelocatableBoundary(context.systemPrompt);
    const runtime = relocation?.relocatable;
    if (runtime) {
      contents.unshift({
        role: "user",
        parts: [{ text: sanitizeTransportPayloadText(stripSystemPromptCacheBoundary(runtime)) }],
      });
    }
    params.systemInstruction = {
      parts: [
        {
          text: sanitizeTransportPayloadText(
            stripSystemPromptCacheBoundary(
              runtime ? relocation.remainingPrompt : context.systemPrompt,
            ),
          ),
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
  });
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

async function openGoogleSseAttempt(params: GoogleSseAttemptParams): Promise<GoogleSseAttempt> {
  const attemptSignal =
    params.firstResponseTimeoutMs > 0
      ? createChildSignal(params.parentSignal, params.firstResponseTimeoutMs)
      : undefined;
  const signal = attemptSignal?.signal ?? params.parentSignal;
  try {
    const wireJson = serializeGoogleRequest(params.request, params.videoSlots);
    const body = params.finalJson ? await params.finalJson(wireJson) : wireJson;
    if (typeof body !== "string") {
      assertGoogleRequestSize(body.byteLength);
    }
    signal?.throwIfAborted();
    const response = await params.guardedFetch(params.url, {
      method: "POST",
      headers: params.headers,
      body,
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
      throw await createProviderHttpError(response, params.errorPrefix);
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
        try {
          yield* prefetched;
          yield* chunks;
        } finally {
          // A blocked prefetched prompt can end consumption before delegation begins.
          await chunks.return(undefined);
        }
      })(),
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
        const providerContext = supportsGoogleNativeVideo(model)
          ? await resolveProviderContext(context, options)
          : context;
        const videoSlots: GoogleVideoSlots = new Map();
        let params = buildGoogleGenerativeAiParams(model, providerContext, options, videoSlots);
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
          requestUrl =
            clawRouterRequestUrl ??
            `${normalizeGoogleApiBaseUrl(model.baseUrl)}/${resolveGoogleModelPath(model.id)}:streamGenerateContent?alt=sse`;
        }
        const fetchImpl = (options as { fetch?: typeof fetch } | undefined)?.fetch;
        // Continuation receipts require every terminal error to survive through HTTP EOF.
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
            model,
            options,
            guardedFetch,
            url: requestUrl,
            headers,
            request,
            videoSlots: trustedVideoSlots,
            finalJson,
            requireEof: routedContinuation,
          };
          const errorPrefix =
            kind === "google-vertex"
              ? "Google Vertex AI API error"
              : "Google Generative AI API error";
          const retryMs =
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
        const sse =
          apiKeys.length > 0
            ? await executeWithApiKeyRotation({
                provider: model.provider,
                apiKeys,
                transientRetry: providerOperationRetryConfig("read"),
                execute: openSse,
              })
            : await openSse(apiKey);
        await consumeGoogleGenerateContentStream({
          chunks: continuation ? continuation.observe(sse.chunks, output) : sse.chunks,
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
        delete output.providerReplay;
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
          // Google plan tokens use the per-user-quota endpoint; other providers retain
          // their existing bearer-header translation.
          const bearer = requestApiKey
            ? parseGeminiAuth(requestApiKey).headers.Authorization
            : undefined;
          const perUserQuota = model.provider === "google" && bearer !== undefined;
          const source = provider.streamSimple(model, context, {
            ...options,
            apiKey:
              model.provider === "google" && bearer
                ? bearer.slice("Bearer ".length)
                : requestApiKey,
            ...(perUserQuota
              ? { perUserQuota }
              : bearer
                ? {
                    headers: { Authorization: bearer, "x-goog-api-key": null, ...options?.headers },
                  }
                : {}),
          });
          const iterator = source[Symbol.asyncIterator]();
          // The adapter emits start only after the guarded HTTP request succeeds.
          // Retry opening failures, never an error after streaming has started.
          const first = await iterator.next();
          if (!first.done && first.value.type === "error" && perUserQuota) {
            const planAuthError = readGooglePlanAuthError(first.value.error.errorMessage ?? "");
            if (planAuthError) {
              first.value.error.errorCode =
                planAuthError === "scope-missing"
                  ? "google_plan_scope_missing"
                  : "google_plan_client_disabled";
              if (planAuthError === "scope-missing") {
                const { requestGooglePlanReconsent } = await import("./plan-oauth.js");
                await requestGooglePlanReconsent();
              }
            }
          }
          if (!first.done && first.value.type === "error" && !perUserQuota) {
            await iterator.return?.();
            throw new Error(first.value.error.errorMessage ?? "Google Interactions request failed");
          }
          return { first, iterator };
        };
        const apiKeys = collectGoogleTransportApiKeys(model, options, apiKey);
        const opened =
          apiKeys.length > 0
            ? await executeWithApiKeyRotation({
                provider: model.provider,
                apiKeys,
                transientRetry: providerOperationRetryConfig("read"),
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

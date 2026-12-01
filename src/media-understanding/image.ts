import { randomUUID } from "node:crypto";
import { prepareHeadersForSimpleCompletion } from "@openclaw/ai/transports";
import {
  asPositiveFiniteNumber,
  clampPositiveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenAIModelReasoningEfforts } from "../../packages/ai/src/providers/openai-reasoning-effort.js";
import { resolveOpenAIRequestReasoning } from "../../packages/ai/src/providers/openai-request-reasoning.js";
import { normalizeMediaProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import type {
  ImageDescriptionResult,
  ImagesDescriptionResult,
} from "../../packages/media-understanding-common/src/types.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { isMinimaxVlmModel, minimaxUnderstandImage } from "../agents/minimax-vlm.js";
import { requireApiKey, resolveApiKeyForProviderCore } from "../agents/model-auth.js";
import { resolveProviderRequestCapabilities } from "../agents/provider-attribution.js";
import {
  getModelProviderRequestRouteFacts,
  getModelProviderRequestTransport,
} from "../agents/provider-request-config.js";
import type { ModelProviderRequestTransportOverrides } from "../agents/provider-request-config.types.js";
import {
  unwrapModelHeaderSentinelsForProviderEgress,
  unwrapSecretSentinelsForProviderEgress,
} from "../agents/provider-secret-egress.js";
import { registerProviderStreamForModel } from "../agents/provider-stream.js";
import { isSecretRef } from "../config/types.secrets.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { complete } from "../llm/stream.js";
import type { AssistantMessage, Context, Model, ProviderStreamOptions } from "../llm/types.js";
import { runPluginStreamConsumer } from "../plugins/plugin-instance-scope.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createMediaAssistantTextCoercer, MediaAssistantNoTextError } from "./assistant-text.js";
import { resolveImageRuntime } from "./image-model-runtime.js";
import type { ImageDescriptionRequest, ImagesDescriptionRequest } from "./provider-types.js";

const coerceImageAssistantText = createMediaAssistantTextCoercer("Image");

const IMAGE_REASONING_FALLBACK_SIGNATURES = new Set([
  "reasoning_content",
  "reasoning",
  "reasoning_details",
  "reasoning_text",
]);
const MAX_IMAGE_REASONING_FALLBACK_BLOCKS = 50;
const MAX_IMAGE_REASONING_SIGNATURE_PARSE_CHARS = 2_048;
const MAX_IMAGE_REASONING_SIGNATURE_SCAN_CHARS = 65_536;

function isImageReasoningFallbackSignature(value: unknown): boolean {
  if (!value) {
    return false;
  }
  if (typeof value === "string") {
    if (IMAGE_REASONING_FALLBACK_SIGNATURES.has(value)) {
      return true;
    }
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      return false;
    }
    if (trimmed.length > MAX_IMAGE_REASONING_SIGNATURE_PARSE_CHARS) {
      const scanned = trimmed.slice(0, MAX_IMAGE_REASONING_SIGNATURE_SCAN_CHARS);
      return /"id"\s*:\s*"rs_/.test(scanned) && /"type"\s*:\s*"reasoning(?:[."])/.test(scanned);
    }
    try {
      return isImageReasoningFallbackSignature(JSON.parse(trimmed));
    } catch {
      return false;
    }
  }
  const record = asOptionalObjectRecord(value);
  if (!record) {
    return false;
  }
  const id = typeof record.id === "string" ? record.id : "";
  const type = typeof record.type === "string" ? record.type : "";
  return id.startsWith("rs_") && (type === "reasoning" || type.startsWith("reasoning."));
}

function hasImageReasoningOnlyResponse(message: AssistantMessage): boolean {
  if (!Array.isArray(message.content)) {
    return false;
  }
  return message.content.slice(0, MAX_IMAGE_REASONING_FALLBACK_BLOCKS).some((block) => {
    const record = asOptionalObjectRecord(block);
    if (!record) {
      return false;
    }
    return (
      record.type === "thinking" &&
      typeof record.thinking === "string" &&
      isImageReasoningFallbackSignature(record.thinkingSignature)
    );
  });
}

type ImageReasoningModel = Omit<Model, "reasoning"> & { reasoning?: boolean };

function resolveOpenAICodexImageReasoningEffort(model: ImageReasoningModel): string | undefined {
  if (model.api !== "openai-chatgpt-responses" || model.reasoning === false) {
    return undefined;
  }
  return resolveOpenAIRequestReasoning(
    {
      ...model,
      reasoning: model.reasoning ?? true,
    },
    "low",
  ).effort;
}

function resolveOpenAIImageRetryReasoningEffort(model: ImageReasoningModel): string | undefined {
  if (model.reasoning === false) {
    return undefined;
  }
  const reasoningModel = {
    ...model,
    reasoning: model.reasoning ?? true,
  };
  const noneEffort = resolveOpenAIRequestReasoning(reasoningModel, "none").effort;
  if (noneEffort !== undefined) {
    return noneEffort;
  }
  const supported = resolveOpenAIModelReasoningEfforts(reasoningModel);
  if (supported?.length === 0) {
    return undefined;
  }
  if (supported === undefined && model.api !== "openai-chatgpt-responses") {
    return "none";
  }
  return resolveOpenAIRequestReasoning(reasoningModel, "low").effort;
}

function disableReasoningForImageRetryPayload(payload: unknown, model: Model): unknown {
  // Empty-text image responses can be caused by reasoning-only payloads; retry
  // with reasoning stripped while preserving provider-specific Responses shape.
  if (!isRecord(payload)) {
    return undefined;
  }
  const next = { ...payload };
  delete next.reasoning;
  delete next.reasoning_effort;

  const include = Array.isArray(next.include)
    ? next.include.filter((entry) => entry !== "reasoning.encrypted_content")
    : next.include;
  if (include === undefined || (Array.isArray(include) && include.length === 0)) {
    delete next.include;
  } else {
    next.include = include;
  }

  if (
    (model.api === "openai-responses" ||
      model.api === "azure-openai-responses" ||
      model.api === "openai-chatgpt-responses") &&
    resolveProviderRequestCapabilities({
      provider: model.provider,
      api: model.api,
      baseUrl: model.baseUrl,
      capability: "image",
      transport: "media-understanding",
      providerMetadataOwners: getModelProviderRequestRouteFacts(model)?.providerMetadataOwners,
    }).usesKnownNativeOpenAIRoute
  ) {
    const retryEffort = resolveOpenAIImageRetryReasoningEffort(model);
    if (retryEffort !== undefined) {
      next.reasoning = { effort: retryEffort };
    }
  }
  return next;
}

function shouldPlaceImagePromptInUserContent(model: Model): boolean {
  // GitHub Copilot models (including Gemini 3.1 Pro Preview) require the
  // prompt text to be in the user message alongside the image. Placing it
  // in a separate system message produces "Request must contain at least
  // one non-empty message" (400).
  if (model.provider === "github-copilot") {
    return true;
  }
  const capabilities = resolveProviderRequestCapabilities({
    provider: model.provider,
    api: model.api,
    baseUrl: model.baseUrl,
    capability: "image",
    transport: "media-understanding",
    providerMetadataOwners: getModelProviderRequestRouteFacts(model)?.providerMetadataOwners,
  });
  return (
    capabilities.endpointClass === "openrouter" ||
    capabilities.endpointClass === "modelstudio-native" ||
    (model.provider.toLowerCase() === "openrouter" && capabilities.endpointClass === "default")
  );
}

async function describeImagesWithMinimax(params: {
  runtimeValue: string;
  provider: string;
  modelId: string;
  modelBaseUrl?: string;
  prompt: string;
  timeoutMs?: number;
  images: Array<{ buffer: Buffer; mime?: string }>;
  allowPrivateNetwork?: boolean;
  request?: ModelProviderRequestTransportOverrides;
  signal?: AbortSignal;
  assertResourcesOpen?: () => void;
}): Promise<ImagesDescriptionResult> {
  const responses: string[] = [];
  // MiniMax VLM handles its own outbound fetch, so unwrap only at this final handoff.
  const apiKey = unwrapSecretSentinelsForProviderEgress(params.runtimeValue, "MiniMax VLM request");
  for (const [index, image] of params.images.entries()) {
    // One MiniMax request is issued per image, so cancellation must gate every
    // iteration or a dead run can continue buying calls after the first image.
    params.signal?.throwIfAborted();
    params.assertResourcesOpen?.();
    const prompt =
      params.images.length > 1
        ? `${params.prompt}\n\nDescribe image ${index + 1} of ${params.images.length} independently.`
        : params.prompt;
    const text = await minimaxUnderstandImage({
      apiKey,
      provider: params.provider,
      prompt,
      imageDataUrl: `data:${image.mime ?? "image/jpeg"};base64,${image.buffer.toString("base64")}`,
      modelBaseUrl: params.modelBaseUrl,
      timeoutMs: params.timeoutMs,
      allowPrivateNetwork: params.allowPrivateNetwork,
      request: params.request,
      signal: params.signal,
    });
    responses.push(params.images.length > 1 ? `Image ${index + 1}:\n${text.trim()}` : text.trim());
  }
  return {
    text: responses.join("\n\n").trim(),
    model: params.modelId,
  };
}

function resolveConfiguredProviderBaseUrl(
  cfg: ImageDescriptionRequest["cfg"],
  provider: string,
): string | undefined {
  const direct = cfg.models?.providers?.[provider];
  if (typeof direct?.baseUrl === "string" && direct.baseUrl.trim()) {
    return direct.baseUrl.trim();
  }
  const normalizedProvider = normalizeMediaProviderId(provider);
  const normalized = cfg.models?.providers?.[normalizedProvider];
  if (typeof normalized?.baseUrl === "string" && normalized.baseUrl.trim()) {
    if (isMinimaxCnAlias(provider) && !isMinimaxCnBaseUrl(normalized.baseUrl)) {
      return undefined;
    }
    return normalized.baseUrl.trim();
  }
  return undefined;
}

function resolveConfiguredProviderAllowPrivateNetwork(
  cfg: ImageDescriptionRequest["cfg"],
  provider: string,
): boolean | undefined {
  const direct = cfg.models?.providers?.[provider]?.request?.allowPrivateNetwork;
  if (typeof direct === "boolean") {
    return direct;
  }
  const normalizedProvider = normalizeMediaProviderId(provider);
  const normalized = cfg.models?.providers?.[normalizedProvider]?.request?.allowPrivateNetwork;
  if (typeof normalized === "boolean") {
    return normalized;
  }
  return undefined;
}

function isMinimaxCnAlias(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return normalized === "minimax-cn" || normalized === "minimax-portal-cn";
}

function isMinimaxCnBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return parsed.hostname.toLowerCase() === "api.minimaxi.com";
  } catch {
    return false;
  }
}

function hasConfiguredProviderApiKey(
  cfg: ImageDescriptionRequest["cfg"],
  provider: string,
): boolean {
  const apiKey = cfg.models?.providers?.[provider]?.apiKey;
  return (typeof apiKey === "string" && apiKey.trim().length > 0) || isSecretRef(apiKey);
}

function buildImageDescriptionTimeoutError(params: {
  phase: "setup" | "request";
  timeoutMs: number;
  setupDurationMs?: number;
}): Error {
  if (params.phase === "setup") {
    return new Error(
      `image description setup timed out after ${params.timeoutMs}ms before provider request started`,
    );
  }
  const setupDurationMs = params.setupDurationMs ?? 0;
  return new Error(
    setupDurationMs > 0
      ? `image description request timed out after ${params.timeoutMs}ms (setup took ${setupDurationMs}ms before provider request started)`
      : `image description request timed out after ${params.timeoutMs}ms`,
  );
}

async function withImageDescriptionTimeout<T>(params: {
  task: Promise<T>;
  timeoutMs: number | undefined;
  controller: AbortController;
  signal?: AbortSignal;
  createTimeoutError: (timeoutMs: number) => Error;
}): Promise<T> {
  params.signal?.throwIfAborted();
  const abortError = (signal: AbortSignal) =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error("image description aborted", { cause: signal.reason });
  if (params.timeoutMs === undefined) {
    return await racePromiseWithAbortSignal(params.task, params.signal, abortError);
  }
  const timeoutMs = params.timeoutMs;
  return await raceWithTimeout(
    params.task,
    timeoutMs,
    () => {
      params.controller.abort();
      throw params.createTimeoutError(timeoutMs);
    },
    {
      signal: params.signal,
      onAbort: (signal) => {
        throw abortError(signal);
      },
    },
  );
}

export async function describeImagesWithModelPayloadTransformCore(
  params: ImagesDescriptionRequest,
  onPayload: ProviderStreamOptions["onPayload"],
): Promise<ImagesDescriptionResult> {
  return await runWithAsyncWorkResources(async (onAcquired) => {
    let assertResourcesOpen: (() => void) | undefined;
    let runPrepared: (<T>(run: () => T) => T) | undefined;
    const prompt = params.prompt ?? "Describe the image.";
    params.signal?.throwIfAborted();
    const startedAtMs = Date.now();
    const controller = new AbortController();
    const requestSignal = params.signal
      ? AbortSignal.any([params.signal, controller.signal])
      : controller.signal;
    const configuredTimeoutMs = clampPositiveTimerTimeoutMs(params.timeoutMs);
    const allowPrivateNetwork = resolveConfiguredProviderAllowPrivateNetwork(
      params.cfg,
      params.provider,
    );
    let resolved: Awaited<ReturnType<typeof resolveImageRuntime>>;
    const resolutionTask = trackAsyncWork(() =>
      resolveImageRuntime({ ...params, signal: requestSignal }, (resources) => {
        onAcquired({ release: async () => await resources[Symbol.asyncDispose]() });
        assertResourcesOpen = resources.assertResourcesOpen;
        runPrepared = resources.run;
      }),
    );

    try {
      resolved = await withImageDescriptionTimeout({
        controller,
        signal: params.signal,
        timeoutMs: configuredTimeoutMs,
        createTimeoutError: (timeoutMs) =>
          buildImageDescriptionTimeoutError({ phase: "setup", timeoutMs }),
        task: resolutionTask,
      });
    } catch (err) {
      params.signal?.throwIfAborted();
      if (
        !isMinimaxVlmModel(params.provider, params.model) ||
        !(err instanceof Error && /^Unknown model:/i.test(err.message))
      ) {
        throw err;
      }
      const describeFallback = async () => {
        const fallback = await withImageDescriptionTimeout({
          controller,
          signal: params.signal,
          timeoutMs: configuredTimeoutMs,
          createTimeoutError: (timeoutMs) =>
            buildImageDescriptionTimeoutError({ phase: "setup", timeoutMs }),
          task: trackAsyncWork(async () => {
            const authConfig = params.cfg;
            const requestedProvider = params.provider;
            const authProvider =
              !isMinimaxCnAlias(requestedProvider) ||
              hasConfiguredProviderApiKey(authConfig, requestedProvider)
                ? requestedProvider
                : normalizeMediaProviderId(requestedProvider);
            const auth = await resolveApiKeyForProviderCore({
              provider: authProvider,
              cfg: params.cfg,
              secretSentinels: true,
              profileId: params.profile,
              preferredProfile: params.preferredProfile,
              agentDir: params.agentDir,
              ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
            });
            return {
              runtimeValue: requireApiKey(auth, authProvider),
              modelBaseUrl: resolveConfiguredProviderBaseUrl(params.cfg, params.provider),
            };
          }),
        });
        return await describeImagesWithMinimax({
          assertResourcesOpen,
          runtimeValue: fallback.runtimeValue,
          provider: params.provider,
          modelId: params.model,
          modelBaseUrl: fallback.modelBaseUrl,
          prompt,
          timeoutMs: params.timeoutMs,
          images: params.images,
          allowPrivateNetwork,
          signal: params.signal,
        });
      };
      return await (runPrepared ? runPrepared(describeFallback) : describeFallback());
    }

    return await resolved.run(async () => {
      const { runtimeValue, model, cfg, agentDir, workspaceDir } = resolved;
      const apiKey = runtimeValue;
      params.signal?.throwIfAborted();
      assertResourcesOpen?.();
      const setupDurationMs = Date.now() - startedAtMs;

      if (isMinimaxVlmModel(model.provider, model.id)) {
        return await describeImagesWithMinimax({
          assertResourcesOpen,
          runtimeValue,
          provider: model.provider,
          modelId: model.id,
          modelBaseUrl: model.baseUrl,
          prompt,
          timeoutMs: params.timeoutMs,
          images: params.images,
          request: getModelProviderRequestTransport(model),
          signal: params.signal,
        });
      }

      // Prepared auth may carry sentinel-protected request headers. Resolve them only at this
      // final direct-completion boundary so provider SDKs never receive sentinel placeholders.
      const requestModel = unwrapModelHeaderSentinelsForProviderEgress(
        model,
        "image description provider request",
      );
      const providerStreamFn = registerProviderStreamForModel({
        model: requestModel,
        cfg,
        agentDir,
        wrapProviderStream: true,
        ...(workspaceDir ? { workspaceDir } : {}),
      });

      const promptInUserContent = shouldPlaceImagePromptInUserContent(model);
      const context: Context = {
        ...(promptInUserContent ? {} : { systemPrompt: prompt }),
        messages: [
          {
            role: "user",
            content: [
              ...(promptInUserContent ? [{ type: "text" as const, text: prompt }] : []),
              ...params.images.map((image) => ({
                type: "image" as const,
                data: image.buffer.toString("base64"),
                mimeType: image.mime ?? "image/jpeg",
              })),
            ],
            timestamp: Date.now(),
          },
        ],
      };

      const maxTokens = Math.min(
        params.maxTokens ?? 4096,
        asPositiveFiniteNumber(model.maxTokens) ?? Number.POSITIVE_INFINITY,
      );
      // One image request carries one routing identity across the reasoning-only retry: re-rolling
      // it per attempt would split a single image request across two provider conversations. The
      // identity stays a routing header because a stream sessionId would also give unrelated
      // providers prompt-cache affinity and retained WebSocket sessions.
      const imageRequestHeaders = prepareHeadersForSimpleCompletion(requestModel, {
        sessionId: randomUUID(),
        ...(requestModel.provider === "github-copilot"
          ? { headers: { "x-initiator": "user", "Copilot-Vision-Request": "true" } }
          : {}),
      });
      const completeImage = async (retry = false) => {
        params.signal?.throwIfAborted();
        assertResourcesOpen?.();
        const payloadHandler: ProviderStreamOptions["onPayload"] = retry
          ? (payload, payloadModel) => {
              const stripped = disableReasoningForImageRetryPayload(payload, payloadModel);
              const result = onPayload?.(stripped === undefined ? payload : stripped, payloadModel);
              const fallback = (value: unknown) => (value === undefined ? stripped : value);
              return isPromiseLike(result)
                ? Promise.resolve(result).then(fallback)
                : fallback(result);
            }
          : onPayload;
        const timeoutMs = configuredTimeoutMs;
        const codexReasoningEffort = resolveOpenAICodexImageReasoningEffort(requestModel);
        const streamOptions: ProviderStreamOptions & { reasoningEffort?: string } = {
          apiKey,
          maxTokens,
          signal: requestSignal,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(imageRequestHeaders ? { headers: imageRequestHeaders } : {}),
          ...(codexReasoningEffort !== undefined ? { reasoningEffort: codexReasoningEffort } : {}),
          ...(payloadHandler ? { onPayload: payloadHandler } : {}),
        };
        const task: Promise<AssistantMessage> = trackAsyncWork(() => {
          if (!providerStreamFn) {
            return complete(requestModel, context, streamOptions, assertResourcesOpen);
          }
          const stream = providerStreamFn(requestModel, context, streamOptions);
          // Acquire consumption before yielding so retirement cannot strand the returned stream.
          return runPluginStreamConsumer(stream, async () => await (await stream).result());
        });
        return await withImageDescriptionTimeout({
          controller,
          signal: params.signal,
          timeoutMs,
          createTimeoutError: (requestTimeoutMs) =>
            buildImageDescriptionTimeoutError({
              phase: "request",
              timeoutMs: requestTimeoutMs,
              setupDurationMs,
            }),
          task,
        });
      };

      const message = await completeImage();
      try {
        const text = coerceImageAssistantText({
          message,
          provider: model.provider,
          model: model.id,
        });
        return { text, model: model.id };
      } catch (err) {
        if (
          !(err instanceof MediaAssistantNoTextError) ||
          !hasImageReasoningOnlyResponse(message)
        ) {
          throw err;
        }
      }

      params.signal?.throwIfAborted();
      const retryMessage = await completeImage(true);
      const text = coerceImageAssistantText({
        message: retryMessage,
        provider: model.provider,
        model: model.id,
      });
      return { text, model: model.id };
    });
  });
}

function toImagesDescriptionRequest(params: ImageDescriptionRequest): ImagesDescriptionRequest {
  const {
    buffer,
    fileName,
    mime,
    signal,
    agentId,
    workspaceDir,
    preparedModelRuntime,
    ...request
  } = params;
  return {
    ...request,
    images: [{ buffer, fileName, mime }],
    ...(signal ? { signal } : {}),
    ...(agentId ? { agentId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(preparedModelRuntime ? { preparedModelRuntime } : {}),
  };
}

export async function describeImagesWithModelCore(
  params: ImagesDescriptionRequest,
): Promise<ImagesDescriptionResult> {
  return await describeImagesWithModelPayloadTransformCore(params, undefined);
}

export async function describeImageWithModelCore(
  params: ImageDescriptionRequest,
): Promise<ImageDescriptionResult> {
  return await describeImagesWithModelCore(toImagesDescriptionRequest(params));
}

export async function describeImageWithModelPayloadTransformCore(
  params: ImageDescriptionRequest,
  onPayload: ProviderStreamOptions["onPayload"],
): Promise<ImageDescriptionResult> {
  return await describeImagesWithModelPayloadTransformCore(
    toImagesDescriptionRequest(params),
    onPayload,
  );
}

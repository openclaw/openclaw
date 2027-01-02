import { toImageDataUrl } from "openclaw/plugin-sdk/image-generation";
import {
  readGeneratedVideoAsset,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  assertOkOrThrowHttpError,
  createProviderHttpError,
  createProviderOperationDeadline,
  createProviderOperationTimeoutError,
  extractProviderRequestId,
  formatProviderHttpErrorMessage,
  inspectTlsCertificateError,
  pollProviderOperation,
  postJsonResponse,
  ProviderHttpError,
  readProviderJsonObjectResponse,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
} from "openclaw/plugin-sdk/provider-http";
import {
  isTransientNetworkError,
  parseRetryAfterHeaderSeconds,
} from "openclaw/plugin-sdk/retry-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeVideoGenerationDuration,
  type GeneratedVideoAsset,
  type VideoGenerationProvider,
  type VideoGenerationRequest,
  type VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";
import { resolveOpenRouterGenerationRequestContext } from "./generation-request-context.js";
import {
  fetchOpenRouterVideoGet,
  resolveOpenRouterVideoUrl,
  usesOpenRouterVideoAuth,
} from "./video-http.js";
import { resolveOpenRouterVideoModelCapabilities } from "./video-model-catalog.js";

export { listOpenRouterVideoModelCatalog } from "./video-model-catalog.js";

const DEFAULT_MODEL = "google/veo-3.1-fast";
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_POLL_ATTEMPTS = 120;
const SUPPORTED_ASPECT_RATIOS = ["16:9", "9:16"] as const;
const OPENROUTER_VIDEO_MALFORMED_RESPONSE = "OpenRouter video generation response malformed";
const SUPPORTED_DURATION_SECONDS = [4, 6, 8] as const;
const SUPPORTED_DURATIONS_HINT = Symbol.for("openclaw.videoGeneration.supportedDurations");
const SUPPORTED_RESOLUTIONS = ["720P", "1080P"] as const;

type OpenRouterImagePart = {
  type: "image_url";
  image_url: { url: string };
};

type OpenRouterFrameImagePart = OpenRouterImagePart & {
  frame_type: "first_frame" | "last_frame";
};

function readOpenRouterVideoResponse(payload: Record<string, unknown>) {
  const unsignedUrls = payload.unsigned_urls;
  if (unsignedUrls !== undefined && unsignedUrls !== null && !Array.isArray(unsignedUrls)) {
    throw new Error(OPENROUTER_VIDEO_MALFORMED_RESPONSE);
  }
  const usage = payload.usage;
  if (usage !== undefined && usage !== null && !isRecord(usage)) {
    throw new Error(OPENROUTER_VIDEO_MALFORMED_RESPONSE);
  }
  return {
    id: normalizeOptionalString(payload.id),
    generation_id: normalizeOptionalString(payload.generation_id) ?? null,
    polling_url: normalizeOptionalString(payload.polling_url),
    status: normalizeOptionalString(payload.status),
    unsigned_urls: unsignedUrls?.map((url) => {
      const normalized = normalizeOptionalString(url);
      if (!normalized) {
        throw new Error(OPENROUTER_VIDEO_MALFORMED_RESPONSE);
      }
      return normalized;
    }),
    error: normalizeOptionalString(payload.error) ?? null,
    model: normalizeOptionalString(payload.model) ?? null,
    usage:
      usage == null
        ? undefined
        : {
            cost: typeof usage.cost === "number" ? usage.cost : null,
            is_byok: typeof usage.is_byok === "boolean" ? usage.is_byok : undefined,
          },
  };
}

function toDataUrl(asset: VideoGenerationSourceAsset): string {
  if (asset.buffer) {
    return toImageDataUrl({ ...asset, buffer: asset.buffer, defaultMimeType: "image/png" });
  }
  const url = normalizeOptionalString(asset.url);
  if (url) {
    return url;
  }
  throw new Error(
    "OpenRouter video generation requires image references to include a URL or buffer.",
  );
}

function toImagePart(asset: VideoGenerationSourceAsset): OpenRouterImagePart {
  return {
    type: "image_url",
    image_url: { url: toDataUrl(asset) },
  };
}

function isOpenRouterVideoJobComplete(
  payload: ReturnType<typeof readOpenRouterVideoResponse>,
): boolean {
  const status = payload.status;
  if (status === "completed") {
    return true;
  }
  if (status === "failed" || status === "cancelled" || status === "expired") {
    throw new Error(payload.error ?? `OpenRouter video generation ${status}`);
  }
  if (status && ["queued", "pending", "in_progress", "processing", "running"].includes(status)) {
    return false;
  }
  throw new Error(OPENROUTER_VIDEO_MALFORMED_RESPONSE);
}

class OversizedOpenRouterVideoStatusError extends Error {}

function createOpenRouterVideoStatusError(response: Response, label: string): ProviderHttpError {
  const { headers, status } = response;
  const requestId = extractProviderRequestId(response);
  const retryAfterSeconds = parseRetryAfterHeaderSeconds(headers.get("retry-after"));
  return new ProviderHttpError(
    formatProviderHttpErrorMessage({ label, status, requestId, statusPrefix: "HTTP " }),
    { status, requestId, retryAfterMs: retryAfterSeconds && Math.ceil(retryAfterSeconds * 1_000) },
  );
}

export function buildOpenRouterVideoGenerationProvider(): VideoGenerationProvider {
  const createModeCapabilities = () => ({
    maxVideos: 1,
    supportedDurationSeconds: [...SUPPORTED_DURATION_SECONDS],
    supportsAspectRatio: true,
    supportsResolution: true,
    supportsSize: true,
    supportsAudio: true,
    aspectRatios: [...SUPPORTED_ASPECT_RATIOS],
    resolutions: [...SUPPORTED_RESOLUTIONS],
  });
  const generateCapabilities = createModeCapabilities();
  const { maxVideos, ...imageToVideoCapabilities } = createModeCapabilities();
  return {
    id: "openrouter",
    label: "OpenRouter",
    defaultModel: DEFAULT_MODEL,
    models: [DEFAULT_MODEL],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "openrouter", ...ctx }),
    resolveModelCapabilities: resolveOpenRouterVideoModelCapabilities,
    capabilities: {
      providerOptions: {
        callback_url: "string",
        seed: "number",
      },
      generate: generateCapabilities,
      imageToVideo: {
        enabled: true,
        maxVideos,
        maxInputImages: 4,
        supportedImageRoles: ["first_frame", "last_frame", "reference_image"],
        ...imageToVideoCapabilities,
      },
      videoToVideo: {
        enabled: false,
      },
    },
    async generateVideo(req) {
      if ((req.inputVideos?.length ?? 0) > 0) {
        throw new Error("OpenRouter video generation does not support video reference inputs.");
      }

      const model = normalizeOptionalString(req.model) ?? DEFAULT_MODEL;
      const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
        await resolveOpenRouterGenerationRequestContext({
          cfg: req.cfg,
          agentDir: req.agentDir,
          authStore: req.authStore,
          capability: "video",
          jsonContentType: true,
        });
      const deadline = createProviderOperationDeadline({
        timeoutMs: req.timeoutMs,
        label: "OpenRouter video generation",
      });
      const frameImages: OpenRouterFrameImagePart[] = [];
      const inputReferences: OpenRouterImagePart[] = [];
      const frameTypes = new Set<OpenRouterFrameImagePart["frame_type"]>();

      for (const image of req.inputImages ?? []) {
        const role = normalizeOptionalString(image.role);
        if (role === "reference_image") {
          inputReferences.push(toImagePart(image));
          continue;
        }

        const frameType =
          role === "first_frame" || role === "last_frame"
            ? role
            : frameTypes.has("first_frame")
              ? "last_frame"
              : "first_frame";

        if (!frameTypes.has(frameType)) {
          frameImages.push({ ...toImagePart(image), frame_type: frameType });
          frameTypes.add(frameType);
          continue;
        }
        if (role === "first_frame" || role === "last_frame") {
          throw new Error(
            `OpenRouter already has a ${role} image. Supply one image for each frame.`,
          );
        }
        inputReferences.push(toImagePart(image));
      }

      const supportedDurations =
        (req as VideoGenerationRequest & { [SUPPORTED_DURATIONS_HINT]?: readonly number[] })[
          SUPPORTED_DURATIONS_HINT
        ] ?? SUPPORTED_DURATION_SECONDS;
      const body: Record<string, unknown> = {
        model,
        prompt: req.prompt,
      };

      const duration = normalizeVideoGenerationDuration({
        durationSeconds: req.durationSeconds,
        supportedDurationSeconds:
          supportedDurations.length > 0 ? supportedDurations : SUPPORTED_DURATION_SECONDS,
      });
      if (duration != null) {
        body.duration = duration;
      }
      const resolution = normalizeOptionalString(req.resolution)?.toLowerCase();
      if (resolution) {
        body.resolution = resolution;
      }
      const aspectRatio = normalizeOptionalString(req.aspectRatio);
      if (aspectRatio) {
        body.aspect_ratio = aspectRatio;
      }
      const size = normalizeOptionalString(req.size);
      if (size) {
        body.size = size;
      }
      if (typeof req.audio === "boolean") {
        body.generate_audio = req.audio;
      }
      if (frameImages.length > 0) {
        body.frame_images = frameImages;
      }
      if (inputReferences.length > 0) {
        body.input_references = inputReferences;
      }

      const seed = req.providerOptions?.seed;
      if (typeof seed === "number") {
        if (!Number.isSafeInteger(seed)) {
          throw new Error("OpenRouter video seed must be an integer");
        }
        body.seed = seed;
      }
      const callbackUrl =
        typeof req.providerOptions?.callback_url === "string"
          ? normalizeOptionalString(req.providerOptions.callback_url)
          : undefined;
      if (callbackUrl) {
        body.callback_url = callbackUrl;
      }

      const submittedPayload = await postJsonResponse({
        url: `${baseUrl}/videos`,
        errorLabel: "OpenRouter video generation failed",
        responseLabel: "OpenRouter video generation",
        objectResponse: true,
        readOptions: { malformedResponseError: OPENROUTER_VIDEO_MALFORMED_RESPONSE },
        headers,
        body,
        timeoutMs: resolveProviderOperationTimeoutMs({
          deadline,
          defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
        }),
        fetchFn: fetch,
        allowPrivateNetwork,
        dispatcherPolicy,
        auditContext: "openrouter-video-submit",
      });

      const submitted = readOpenRouterVideoResponse(submittedPayload);
      const jobId = submitted.id;
      const pollingUrl = submitted.polling_url;
      if (!jobId || !pollingUrl) {
        throw new Error("OpenRouter video generation response missing job details");
      }
      deadline.label = `OpenRouter video generation job ${jobId}`;
      let completed = submitted;
      if (!submitted.status || !isOpenRouterVideoJobComplete(submitted)) {
        const pollDeadline = createProviderOperationDeadline({
          timeoutMs: resolveProviderOperationTimeoutMs({
            deadline,
            defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
          }),
          label: deadline.label,
        });
        let lastFailure: unknown;
        completed = await pollProviderOperation({
          deadline: pollDeadline,
          maxAttempts: MAX_POLL_ATTEMPTS,
          timeoutMessage: `${deadline.label} did not finish in time`,
          wait: async () => {
            const retryAfterMs =
              (lastFailure instanceof ProviderHttpError && lastFailure.retryAfterMs) || 0;
            const pollIntervalMs = Math.max(POLL_INTERVAL_MS, retryAfterMs);
            const remainingMs = resolveProviderOperationTimeoutMs({
              deadline: pollDeadline,
              defaultTimeoutMs: pollIntervalMs + 1,
            });
            if (remainingMs <= retryAfterMs) {
              throw new Error(
                `Stopped checking ${deadline.label}: OpenRouter asked to wait ${retryAfterMs / 1_000}s before the next check, but checking ends in ${remainingMs / 1_000}s. The job may still finish; look it up at OpenRouter by its ID.`,
              );
            }
            await waitProviderOperationPollInterval({ deadline: pollDeadline, pollIntervalMs });
            if (remainingMs <= pollIntervalMs) {
              throw createProviderOperationTimeoutError(pollDeadline);
            }
          },
          read: async () => {
            const stillPending = { ...submitted, status: "pending" };
            const timeoutMs = resolveProviderOperationTimeoutMs({
              deadline: pollDeadline,
              defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
            });
            lastFailure = undefined;
            const poll = await fetchOpenRouterVideoGet({
              url: pollingUrl,
              baseUrl,
              headers,
              timeoutMs,
              allowPrivateNetwork,
              dispatcherPolicy,
              auditContext: "openrouter-video-status",
            }).catch((error: unknown) => {
              if (inspectTlsCertificateError(error) || !isTransientNetworkError(error)) {
                throw error;
              }
              lastFailure = error;
              return undefined;
            });
            if (!poll) {
              return stillPending;
            }
            const { response: pollResponse, release: releasePoll } = poll;
            try {
              if (!pollResponse.ok) {
                const label = `OpenRouter video status request failed for job ${jobId}`;
                const failure = createOpenRouterVideoStatusError(pollResponse, label);
                const { status } = failure;
                if (status === 408 || status === 429 || status >= 500) {
                  lastFailure = failure;
                  return stillPending;
                }
                throw await createProviderHttpError(pollResponse, label, {
                  statusPrefix: "HTTP ",
                }).catch(() => failure);
              }
              const payload = await readProviderJsonObjectResponse(
                pollResponse,
                "OpenRouter video generation",
                {
                  onOverflow: ({ maxBytes }) =>
                    new OversizedOpenRouterVideoStatusError(
                      `OpenRouter video generation: JSON response exceeds ${maxBytes} bytes`,
                    ),
                },
              ).catch((error: unknown) => {
                if (error instanceof OversizedOpenRouterVideoStatusError) {
                  throw error;
                }
                lastFailure = error;
                return undefined;
              });
              return payload ? readOpenRouterVideoResponse(payload) : stillPending;
            } finally {
              await releasePoll();
            }
          },
          isComplete: isOpenRouterVideoJobComplete,
        }).catch((error: unknown) => {
          if (lastFailure && error instanceof Error) {
            error.cause ??= lastFailure;
          }
          throw error;
        });
      }
      const completedJobId = completed.id ?? jobId;
      const unsignedUrl = completed.unsigned_urls?.[0];
      const videoUrl =
        unsignedUrl ??
        resolveOpenRouterVideoUrl(
          `videos/${encodeURIComponent(completedJobId)}/content?index=0`,
          baseUrl,
        );
      const downloadTimeoutMs = resolveProviderOperationTimeoutMs({
        deadline,
        defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      });
      const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
      const { response: downloadResponse, release: releaseDownload } =
        await fetchOpenRouterVideoGet({
          url: videoUrl,
          baseUrl,
          headers,
          timeoutMs: downloadTimeoutMs,
          allowPrivateNetwork,
          dispatcherPolicy,
          auditContext: "openrouter-video-download",
        });
      let video: GeneratedVideoAsset;
      try {
        await assertOkOrThrowHttpError(
          downloadResponse,
          "OpenRouter generated video download failed",
        );
        video = await readGeneratedVideoAsset(downloadResponse, {
          label: "OpenRouter generated video download",
          maxBytes,
          validateBinaryResponse: true,
          overflowUrl:
            unsignedUrl && !usesOpenRouterVideoAuth(unsignedUrl, baseUrl) ? unsignedUrl : undefined,
          readOptions: { chunkTimeoutMs: 0 },
        });
      } finally {
        await releaseDownload();
      }

      return {
        videos: [video],
        model: completed.model ?? model,
        metadata: {
          jobId,
          status: completed.status,
          ...(completed.generation_id ? { generationId: completed.generation_id } : {}),
          ...(completed.usage ? { usage: completed.usage } : {}),
        },
      };
    },
  };
}

import { toImageDataUrl } from "openclaw/plugin-sdk/image-generation";
import {
  downloadGeneratedVideoAsset,
  runAsyncJsonVideoGeneration,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  assertOkOrThrowHttpError,
  pollProviderOperation,
  readProviderJsonObjectResponse,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
} from "openclaw/plugin-sdk/provider-http";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeVideoGenerationDuration,
  type VideoGenerationProvider,
  type VideoGenerationRequest,
  type VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";
import { resolveOpenRouterGenerationRequestContext } from "./generation-request-context.js";
import { fetchOpenRouterVideoGet, resolveOpenRouterVideoUrl } from "./video-http.js";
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

      type OpenRouterVideoPayload = ReturnType<typeof readOpenRouterVideoResponse>;
      const {
        videos,
        taskId: jobId,
        completed,
      } = await runAsyncJsonVideoGeneration<OpenRouterVideoPayload, OpenRouterVideoPayload>({
        provider: "openrouter",
        displayName: "OpenRouter",
        req,
        defaultBaseUrl: "https://openrouter.ai/api/v1",
        resolveHttp: () =>
          resolveOpenRouterGenerationRequestContext({
            cfg: req.cfg,
            agentDir: req.agentDir,
            authStore: req.authStore,
            capability: "video",
            jsonContentType: true,
          }),
        defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
        pollOperationTimeoutMs: DEFAULT_TIMEOUT_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        maxPollAttempts: MAX_POLL_ATTEMPTS,
        submitPath: "/videos",
        body,
        submitResponseLabel: "OpenRouter video generation",
        submitAuditContext: "openrouter-video-submit",
        submitObjectResponse: true,
        submitReadOptions: { malformedResponseError: OPENROUTER_VIDEO_MALFORMED_RESPONSE },
        parseSubmitted: (raw) => readOpenRouterVideoResponse(raw as Record<string, unknown>), // SAFETY: readOpenRouterVideoResponse validates payload shape
        extractTaskId: (submitted) =>
          submitted.id && submitted.polling_url ? submitted.id : undefined,
        missingTaskIdMessage: "OpenRouter video generation response missing job details",
        isSubmittedComplete: (submitted) =>
          Boolean(submitted.status && isOpenRouterVideoJobComplete(submitted)),
        buildPollUrl: (_baseUrl, _taskId, submitted) => submitted.polling_url ?? "",
        isComplete: isOpenRouterVideoJobComplete,
        pollCustom: async ({ http, pollDeadline, submitted }) =>
          await pollProviderOperation({
            deadline: pollDeadline,
            maxAttempts: MAX_POLL_ATTEMPTS,
            timeoutMessage: "OpenRouter video generation did not finish in time",
            wait: () =>
              waitProviderOperationPollInterval({
                deadline: pollDeadline,
                pollIntervalMs: POLL_INTERVAL_MS,
              }),
            read: async () => {
              const { response: pollResponse, release: releasePoll } =
                await fetchOpenRouterVideoGet({
                  url: submitted.polling_url ?? "",
                  baseUrl: http.baseUrl,
                  headers: http.headers,
                  timeoutMs: resolveProviderOperationTimeoutMs({
                    deadline: pollDeadline,
                    defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
                  }),
                  allowPrivateNetwork: http.allowPrivateNetwork,
                  dispatcherPolicy: http.dispatcherPolicy,
                  auditContext: "openrouter-video-status",
                });
              try {
                await assertOkOrThrowHttpError(
                  pollResponse,
                  "OpenRouter video status request failed",
                );
                return readOpenRouterVideoResponse(
                  await readProviderJsonObjectResponse(
                    pollResponse,
                    "OpenRouter video generation",
                    {
                      malformedResponseError: OPENROUTER_VIDEO_MALFORMED_RESPONSE,
                    },
                  ),
                );
              } finally {
                await releasePoll();
              }
            },
            isComplete: isOpenRouterVideoJobComplete,
          }),
        extractVideoUrls: (result, { baseUrl, taskId }) => {
          const completedJobId = result.id ?? taskId;
          const unsignedUrl = result.unsigned_urls?.[0];
          return [
            unsignedUrl ??
              resolveOpenRouterVideoUrl(
                `videos/${encodeURIComponent(completedJobId)}/content?index=0`,
                baseUrl,
              ),
          ];
        },
        resolveAssets: async (videoUrls, { maxBytes, http, timeoutMs, completed: result }) => {
          const videoUrl = videoUrls[0]!;
          const unsignedUrl = result.unsigned_urls?.[0];
          const deliveryProtocol = unsignedUrl ? URL.parse(unsignedUrl)?.protocol : undefined;
          const deliveryUrl =
            deliveryProtocol === "https:" || deliveryProtocol === "http:" ? unsignedUrl : undefined;
          const video = await downloadGeneratedVideoAsset({
            url: videoUrl,
            timeoutMs,
            defaultTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
            fetchFn: fetch,
            provider: "openrouter",
            label: "OpenRouter generated video download",
            requestFailedMessage: "OpenRouter generated video download failed",
            maxBytes,
            validateBinaryResponse: true,
            overflowUrl: deliveryUrl,
            chunkTimeoutMs: 0,
            fetchResponse: async ({ timeoutMs: resolveDownloadTimeout }) => {
              const handle = await fetchOpenRouterVideoGet({
                url: videoUrl,
                baseUrl: http.baseUrl,
                headers: http.headers,
                timeoutMs: resolveDownloadTimeout(),
                allowPrivateNetwork: http.allowPrivateNetwork,
                dispatcherPolicy: http.dispatcherPolicy,
                auditContext: "openrouter-video-download",
              });
              try {
                await assertOkOrThrowHttpError(
                  handle.response,
                  "OpenRouter generated video download failed",
                );
                return handle;
              } catch (error) {
                await handle.release();
                throw error;
              }
            },
          });
          return [video];
        },
      });

      return {
        videos,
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

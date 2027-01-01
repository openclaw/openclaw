import { toImageDataUrl } from "openclaw/plugin-sdk/image-generation";
import {
  readGeneratedVideoAsset,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { resolvePositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  assertOkOrThrowHttpError,
  createProviderOperationDeadline,
  readProviderJsonResponse,
  resolveProviderOperationTimeoutMs,
  type ProviderOperationDeadline,
} from "openclaw/plugin-sdk/provider-http";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  formatUnsupportedVideoReferenceInputError,
  normalizeVideoGenerationDuration,
  type GeneratedVideoAsset,
  type VideoGenerationProvider,
  type VideoGenerationModeCapabilities,
  type VideoGenerationProviderCapabilities,
  type VideoGenerationRequest,
} from "openclaw/plugin-sdk/video-generation";
import { resolveFalHttpRequestConfig } from "./http-config.js";

const DEFAULT_FAL_QUEUE_BASE_URL = "https://queue.fal.run";
const DEFAULT_FAL_VIDEO_MODEL = "fal-ai/minimax/video-01-live";
const HEYGEN_VIDEO_AGENT_MODEL = "fal-ai/heygen/v2/video-agent";
const HEYGEN_VIDEO_AGENT_LABEL = "HeyGen Video Agent";
const PROMPT_ONLY_VIDEO_MODELS = [DEFAULT_FAL_VIDEO_MODEL, HEYGEN_VIDEO_AGENT_MODEL];
type FalVideoControls = Pick<
  VideoGenerationModeCapabilities,
  "aspectRatios" | "resolutions" | "supportedDurationSeconds" | "supportsAudio"
> & { framesPerSecond?: number };

const SEEDANCE_RESOLUTIONS_BY_VERSION = {
  "2.0": ["480p", "720p", "1080p", "4k"],
  "2.0/fast": ["480p", "720p"],
  "2.0/mini": ["480p", "720p"],
  "2.0/us": ["480p", "720p", "1080p", "4k"],
  "2.5": ["480p", "720p", "1080p", "4k"],
  "2.5/flash": ["480p", "720p"],
  "2.5/us": ["480p", "720p", "1080p", "4k"],
  "2.6": ["720p", "1080p", "4k"],
  "2.6/flash": ["720p", "1080p"],
} as const;
const SEEDANCE_VIDEO_CONTROLS: Readonly<Record<string, FalVideoControls>> = Object.fromEntries(
  Object.entries(SEEDANCE_RESOLUTIONS_BY_VERSION).flatMap(([version, resolutions]) => {
    const isVersion20 = version.startsWith("2.0");
    return ["text-to-video", "image-to-video", "reference-to-video"].map((mode) => [
      `bytedance/seedance-${version}/${mode}`,
      {
        ...(isVersion20 || mode !== "image-to-video"
          ? { aspectRatios: ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] }
          : {}),
        resolutions,
        supportedDurationSeconds: Array.from(
          { length: isVersion20 ? 12 : 27 },
          (_, index) => index + 4,
        ),
        supportsAudio: true,
      } satisfies FalVideoControls,
    ]);
  }),
);
const SEEDANCE_REFERENCE_VIDEO_MODELS = Object.keys(SEEDANCE_VIDEO_CONTROLS).filter((model) =>
  model.endsWith("/reference-to-video"),
);
const WAN_VIDEO_CONTROLS = {
  aspectRatios: ["16:9", "9:16", "1:1"],
  resolutions: ["480p", "580p", "720p"],
  supportedDurationSeconds: [2, 3, 4, 5, 6, 7, 8, 9, 10],
  framesPerSecond: 16,
} satisfies FalVideoControls;
const FAL_VIDEO_CONTROLS: Readonly<Record<string, FalVideoControls>> = {
  ...Object.fromEntries(PROMPT_ONLY_VIDEO_MODELS.map((model) => [model, {}])),
  ...SEEDANCE_VIDEO_CONTROLS,
  "fal-ai/kling-video/v2.1/master/text-to-video": {
    aspectRatios: ["16:9", "9:16", "1:1"],
    supportedDurationSeconds: [5, 10],
  },
  "fal-ai/wan/v2.2-a14b/text-to-video": WAN_VIDEO_CONTROLS,
  "fal-ai/wan/v2.2-a14b/image-to-video": {
    ...WAN_VIDEO_CONTROLS,
    aspectRatios: [...WAN_VIDEO_CONTROLS.aspectRatios, "auto"],
  },
};
const FAL_VIDEO_MODELS = Object.keys(FAL_VIDEO_CONTROLS);
// Only the listed endpoints have a known input contract. Custom paths may use
// the same suffix and accept different reference types.
const textToVideoModels = new Set(
  FAL_VIDEO_MODELS.filter((model) => model.endsWith("/text-to-video")),
);
const imageToVideoModels = new Set(
  FAL_VIDEO_MODELS.filter((model) => model.endsWith("/image-to-video")),
);
const SEEDANCE_REFERENCE_MAX_IMAGES = 9;
const SEEDANCE_REFERENCE_MAX_VIDEOS = 3;
const SEEDANCE_REFERENCE_MAX_AUDIOS = 3;
const SEEDANCE_REFERENCE_MAX_FILES = 12;
const SEEDANCE_REFERENCE_MAX_IMAGES_BY_MODEL = Object.fromEntries(
  SEEDANCE_REFERENCE_VIDEO_MODELS.map((model) => [model, SEEDANCE_REFERENCE_MAX_IMAGES]),
);
const SEEDANCE_REFERENCE_MAX_VIDEOS_BY_MODEL = Object.fromEntries(
  SEEDANCE_REFERENCE_VIDEO_MODELS.map((model) => [model, SEEDANCE_REFERENCE_MAX_VIDEOS]),
);
const SEEDANCE_REFERENCE_MAX_AUDIOS_BY_MODEL = Object.fromEntries(
  SEEDANCE_REFERENCE_VIDEO_MODELS.map((model) => [model, SEEDANCE_REFERENCE_MAX_AUDIOS]),
);
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 1_200_000;
const POLL_INTERVAL_MS = 5_000;
const FAL_VIDEO_MALFORMED_RESPONSE = "fal video generation response malformed";
const FAL_VIDEO_PENDING_STATUSES = new Set([
  "IN_QUEUE",
  "IN_PROGRESS",
  "PROCESSING",
  "QUEUED",
  "STARTED",
]);

function normalizeFalVideoUrl(value: unknown): string | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized && value !== undefined && value !== null) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  return normalized;
}

function readFalVideoPayload(payload: unknown) {
  if (!isRecord(payload)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  const video = payload.video;
  const videos = payload.videos;
  if (video !== undefined && video !== null && !isRecord(video)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  if (videos !== undefined && videos !== null && !Array.isArray(videos)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  return {
    video: video
      ? {
          url: normalizeFalVideoUrl(video.url),
        }
      : undefined,
    videos: videos?.map((entry) => {
      if (!isRecord(entry)) {
        throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
      }
      return {
        url: normalizeFalVideoUrl(entry.url),
      };
    }),
    prompt: normalizeOptionalString(payload.prompt),
    seed: typeof payload.seed === "number" ? payload.seed : undefined,
  };
}

function readFalQueueResponse(payload: unknown) {
  if (!isRecord(payload)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  const status = normalizeOptionalString(payload.status)?.toUpperCase();
  const error = payload.error;
  if (status === "COMPLETED" && typeof error === "string") {
    throw new Error(error.trim() || FAL_VIDEO_MALFORMED_RESPONSE);
  }
  if (error !== undefined && error !== null && !isRecord(error)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  return {
    status,
    request_id: normalizeOptionalString(payload.request_id),
    response_url: normalizeOptionalString(payload.response_url),
    status_url: normalizeOptionalString(payload.status_url),
    detail: normalizeOptionalString(payload.detail),
    response: payload.response === undefined ? undefined : readFalVideoPayload(payload.response),
    error: error ? { message: normalizeOptionalString(error.message) } : undefined,
  };
}

function readFalCompletedQueueResult(payload: unknown) {
  if (!isRecord(payload)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  const output =
    payload.response !== undefined || (payload.video === undefined && payload.videos === undefined)
      ? readFalQueueResponse(payload).response
      : readFalVideoPayload(payload);
  const url = output?.video?.url || output?.videos?.find((video) => video.url)?.url;
  if (!output || !url) {
    throw new Error("fal video generation response missing output URL");
  }
  return { url, prompt: output.prompt, seed: output.seed };
}

function isFalPromptOnlyVideoModel(model: string): boolean {
  return PROMPT_ONLY_VIDEO_MODELS.includes(normalizeLowercaseStringOrEmpty(model));
}

function resolveFalVideoControls(model: string): FalVideoControls | undefined {
  const id = normalizeLowercaseStringOrEmpty(model);
  return Object.hasOwn(FAL_VIDEO_CONTROLS, id) ? FAL_VIDEO_CONTROLS[id] : undefined;
}

function resolveFalVideoModelCapabilities(
  model: string,
  base: VideoGenerationProviderCapabilities,
): VideoGenerationProviderCapabilities {
  const controls = buildFalVideoModeCapabilities(model);
  const reference = isFalSeedanceReferenceModel(model);
  const referenceLimits = reference
    ? {
        maxInputImages: SEEDANCE_REFERENCE_MAX_IMAGES,
        maxInputAudios: SEEDANCE_REFERENCE_MAX_AUDIOS,
      }
    : {};
  const textOnly = textToVideoModels.has(normalizeLowercaseStringOrEmpty(model));
  const supportedImageRoles = reference
    ? ["reference_image"]
    : textOnly || isFalPromptOnlyVideoModel(model)
      ? []
      : undefined;
  return {
    ...base,
    generate: { ...base.generate, ...controls },
    imageToVideo: {
      ...base.imageToVideo,
      ...controls,
      ...referenceLimits,
      enabled: !textOnly && normalizeLowercaseStringOrEmpty(model) !== HEYGEN_VIDEO_AGENT_MODEL,
      ...(supportedImageRoles ? { supportedImageRoles } : {}),
    },
    videoToVideo: {
      ...base.videoToVideo,
      ...controls,
      ...referenceLimits,
      ...(reference ? { maxInputVideos: SEEDANCE_REFERENCE_MAX_VIDEOS } : {}),
      enabled: reference,
      ...(reference ? { supportedImageRoles } : {}),
    },
  };
}

function isFalSeedanceReferenceModel(model: string): boolean {
  return SEEDANCE_REFERENCE_VIDEO_MODELS.includes(model);
}

function resolveFalReferenceUrl(
  asset: NonNullable<VideoGenerationRequest["inputImages"]>[number] | undefined,
  defaultMimeType: string,
  label: string,
): string {
  const assetUrl = normalizeOptionalString(asset?.url);
  if (assetUrl) {
    return assetUrl;
  }
  if (!asset?.buffer) {
    throw new Error(`fal ${label} is missing media data.`);
  }
  return toImageDataUrl({ buffer: asset.buffer, mimeType: asset.mimeType, defaultMimeType });
}

function applyFalVideoControls(
  req: VideoGenerationRequest,
  model: string,
  body: Record<string, unknown>,
): void {
  const controls = resolveFalVideoControls(model);
  const aspectRatio = normalizeOptionalString(req.aspectRatio);
  if (aspectRatio && (!controls || controls.aspectRatios?.includes(aspectRatio))) {
    body.aspect_ratio = aspectRatio;
  }
  const size = normalizeOptionalString(req.size);
  if (!controls && size) {
    body.size = size;
  }
  const resolution = normalizeOptionalString(req.resolution)?.toLowerCase();
  if (resolution && (!controls || controls.resolutions?.includes(resolution))) {
    body.resolution = controls ? resolution : req.resolution;
  }
  const duration =
    !controls || controls.supportedDurationSeconds
      ? normalizeVideoGenerationDuration({ durationSeconds: req.durationSeconds })
      : undefined;
  if (
    duration !== undefined &&
    (!controls || controls.supportedDurationSeconds?.includes(duration))
  ) {
    if (controls?.framesPerSecond) {
      body.num_frames = duration * controls.framesPerSecond;
      body.frames_per_second = controls.framesPerSecond;
    } else {
      body.duration = controls ? String(duration) : duration;
    }
  }
  if (controls?.supportsAudio && req.audio !== undefined) {
    body.generate_audio = req.audio;
  }
}

function buildFalVideoRequestBody(
  req: VideoGenerationRequest,
  model: string,
): Record<string, unknown> {
  const requestBody: Record<string, unknown> = {
    prompt: req.prompt,
  };

  if (isFalSeedanceReferenceModel(model)) {
    for (const [field, assets, mimeType, label] of [
      ["image_urls", req.inputImages, "image/png", "reference image"],
      ["video_urls", req.inputVideos, "video/mp4", "reference video"],
      ["audio_urls", req.inputAudios, "audio/mpeg", "reference audio"],
    ] as const) {
      const urls = (assets ?? []).map((asset) => resolveFalReferenceUrl(asset, mimeType, label));
      if (urls.length > 0) {
        requestBody[field] = urls;
      }
    }
    applyFalVideoControls(req, model, requestBody);
    return requestBody;
  }

  const input = req.inputImages?.[0];
  if (input) {
    requestBody.image_url = resolveFalReferenceUrl(input, "image/png", "reference image");
  }
  applyFalVideoControls(req, model, requestBody);
  return requestBody;
}

function validateFalVideoReferenceInputs(req: VideoGenerationRequest, model: string): void {
  const imageCount = req.inputImages?.length ?? 0;
  const videoCount = req.inputVideos?.length ?? 0;
  const audioCount = req.inputAudios?.length ?? 0;
  const id = normalizeLowercaseStringOrEmpty(model);
  if (id === HEYGEN_VIDEO_AGENT_MODEL || textToVideoModels.has(id)) {
    const error = formatUnsupportedVideoReferenceInputError({
      label: id === HEYGEN_VIDEO_AGENT_MODEL ? HEYGEN_VIDEO_AGENT_LABEL : `fal/${model}`,
      inputImageCount: imageCount,
      inputVideoCount: videoCount,
    });
    if (error) {
      throw new Error(error);
    }
  }
  if (isFalSeedanceReferenceModel(model)) {
    for (const [count, max, label] of [
      [imageCount, SEEDANCE_REFERENCE_MAX_IMAGES, "reference images"],
      [videoCount, SEEDANCE_REFERENCE_MAX_VIDEOS, "reference videos"],
      [audioCount, SEEDANCE_REFERENCE_MAX_AUDIOS, "reference audios"],
      [imageCount + videoCount + audioCount, SEEDANCE_REFERENCE_MAX_FILES, "total reference files"],
    ] as const) {
      if (count > max) {
        throw new Error(`fal Seedance reference-to-video supports at most ${max} ${label}.`);
      }
    }
    if (audioCount > 0 && imageCount === 0 && videoCount === 0) {
      throw new Error(
        "fal Seedance reference-to-video requires at least one image or video reference when audio references are provided.",
      );
    }
    return;
  }

  if (videoCount > 0) {
    throw new Error("fal video generation does not support video reference inputs.");
  }
  if (audioCount > 0) {
    throw new Error("fal video generation does not support audio reference inputs.");
  }
  if (imageCount === 0 && imageToVideoModels.has(id)) {
    throw new Error(
      `fal/${model} requires a starting image. Add an image or choose a text-to-video model.`,
    );
  }
  if (imageCount > 1) {
    throw new Error("fal video generation supports at most one image reference.");
  }
}

function resolveFalQueueRemainingMs(
  deadline: ProviderOperationDeadline,
  lastStatus: string,
  defaultTimeoutMs: number,
): number {
  try {
    return resolveProviderOperationTimeoutMs({
      deadline,
      defaultTimeoutMs: resolvePositiveTimerTimeoutMs(defaultTimeoutMs, 1),
    });
  } catch {
    throw new Error(`${deadline.label} did not finish in time (last status: ${lastStatus})`);
  }
}

function buildFalVideoModeCapabilities(model?: string): VideoGenerationModeCapabilities {
  const controls = model === undefined ? undefined : resolveFalVideoControls(model);
  return {
    maxVideos: 1,
    aspectRatios: controls?.aspectRatios,
    resolutions: controls?.resolutions,
    supportedDurationSeconds: controls?.supportedDurationSeconds,
    supportsAspectRatio: !controls || Boolean(controls.aspectRatios?.length),
    supportsResolution: !controls || Boolean(controls.resolutions?.length),
    supportsDuration: !controls || Boolean(controls.supportedDurationSeconds?.length),
    supportsSize: !controls,
    supportsAudio: controls?.supportsAudio === true,
  };
}

export function buildFalVideoGenerationProvider(): VideoGenerationProvider {
  const capabilities: VideoGenerationProviderCapabilities = {
    generate: buildFalVideoModeCapabilities(),
    imageToVideo: {
      enabled: true,
      ...buildFalVideoModeCapabilities(),
      maxInputImages: 1,
      supportedImageRoles: ["first_frame"],
      maxInputImagesByModel: SEEDANCE_REFERENCE_MAX_IMAGES_BY_MODEL,
      maxInputAudiosByModel: SEEDANCE_REFERENCE_MAX_AUDIOS_BY_MODEL,
    },
    videoToVideo: {
      enabled: true,
      ...buildFalVideoModeCapabilities(),
      maxInputImages: 0,
      maxInputImagesByModel: SEEDANCE_REFERENCE_MAX_IMAGES_BY_MODEL,
      maxInputVideos: 0,
      maxInputVideosByModel: SEEDANCE_REFERENCE_MAX_VIDEOS_BY_MODEL,
      maxInputAudiosByModel: SEEDANCE_REFERENCE_MAX_AUDIOS_BY_MODEL,
    },
  };
  return {
    id: "fal",
    label: "fal",
    defaultModel: DEFAULT_FAL_VIDEO_MODEL,
    models: [...FAL_VIDEO_MODELS],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "fal", ...ctx }),
    resolveModelCapabilities: ({ model }) => resolveFalVideoModelCapabilities(model, capabilities),
    catalogByModel: Object.fromEntries(
      FAL_VIDEO_MODELS.map((model) => {
        const modelCapabilities = resolveFalVideoModelCapabilities(model, capabilities);
        return [
          model,
          {
            capabilities: isFalPromptOnlyVideoModel(model)
              ? { generate: modelCapabilities.generate }
              : modelCapabilities,
            ...(textToVideoModels.has(model)
              ? { modes: ["generate"] as const }
              : imageToVideoModels.has(model)
                ? { modes: ["imageToVideo"] as const }
                : {}),
            ...(model === HEYGEN_VIDEO_AGENT_MODEL ? { label: HEYGEN_VIDEO_AGENT_LABEL } : {}),
          },
        ];
      }),
    ),
    capabilities,
    async generateVideo(req) {
      const model = normalizeOptionalString(req.model) || DEFAULT_FAL_VIDEO_MODEL;
      validateFalVideoReferenceInputs(req, model);
      const { baseUrl, headers, dispatcherPolicy } = await resolveFalHttpRequestConfig({
        req,
        capability: "video",
      });
      const fetchFalJson = async (params: {
        url: string;
        init?: RequestInit;
        timeoutMs: number;
        auditContext: string;
        errorContext: string;
      }): Promise<unknown> => {
        const { errorContext, ...request } = params;
        const { response, release } = await fetchWithSsrFGuard({ ...request, dispatcherPolicy });
        try {
          await assertOkOrThrowHttpError(response, errorContext);
          return await readProviderJsonResponse<unknown>(response, errorContext, {
            malformedResponseError: FAL_VIDEO_MALFORMED_RESPONSE,
          });
        } finally {
          await release();
        }
      };
      const requestBody = buildFalVideoRequestBody(req, model);
      const endpoint =
        model === DEFAULT_FAL_VIDEO_MODEL && requestBody.image_url
          ? `${model}/image-to-video`
          : model;
      const queueUrl = URL.parse(baseUrl);
      let queueBaseUrl = baseUrl.replace(/\/$/, "");
      if (!queueUrl) {
        queueBaseUrl = DEFAULT_FAL_QUEUE_BASE_URL;
      } else if (queueUrl.hostname === "fal.run") {
        queueUrl.hostname = "queue.fal.run";
        queueBaseUrl = queueUrl.toString().replace(/\/$/, "");
      }
      const httpTimeoutMs = resolveTimeoutMs(
        "plugin.fal.video-http",
        DEFAULT_HTTP_TIMEOUT_MS,
        req.cfg,
      );
      const submitted = readFalQueueResponse(
        await fetchFalJson({
          url: `${queueBaseUrl}/${endpoint}`,
          init: {
            method: "POST",
            headers,
            body: JSON.stringify(requestBody),
          },
          timeoutMs: httpTimeoutMs,
          auditContext: "fal-video-submit",
          errorContext: "fal video generation failed",
        }),
      );
      const statusUrl = submitted.status_url;
      const responseUrl = submitted.response_url;
      if (!statusUrl || !responseUrl) {
        throw new Error("fal video generation response missing queue URLs");
      }
      const operationTimeoutMs = resolvePositiveTimerTimeoutMs(
        req.timeoutMs,
        resolveTimeoutMs("plugin.fal.video-queue", DEFAULT_OPERATION_TIMEOUT_MS, req.cfg),
      );
      const operationDeadline = createProviderOperationDeadline({
        timeoutMs: operationTimeoutMs,
        label: submitted.request_id
          ? `fal video generation request ${submitted.request_id}`
          : "fal video generation",
      });
      let completedResult: ReturnType<typeof readFalCompletedQueueResult>;
      let lastStatus = "unknown";
      const pollFalJson = (params: Parameters<typeof fetchFalJson>[0]) =>
        fetchFalJson(params).catch((error: unknown) => {
          if (error instanceof Error && error.name === "TimeoutError") {
            throw new Error(
              `${operationDeadline.label}: ${error.message} (last status: ${lastStatus})`,
              { cause: error },
            );
          }
          throw error;
        });
      for (;;) {
        const requestTimeoutMs = resolveFalQueueRemainingMs(
          operationDeadline,
          lastStatus,
          httpTimeoutMs,
        );
        const statusPayload = readFalQueueResponse(
          await pollFalJson({
            url: statusUrl,
            init: { method: "GET", headers },
            timeoutMs: requestTimeoutMs,
            auditContext: "fal-video-status",
            errorContext: "fal video status request failed",
          }),
        );
        const status = statusPayload.status;
        if (!status) {
          throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
        }
        lastStatus = status;
        if (status === "COMPLETED") {
          completedResult = readFalCompletedQueueResult(
            await pollFalJson({
              url: responseUrl,
              init: { method: "GET", headers },
              timeoutMs: resolveFalQueueRemainingMs(operationDeadline, lastStatus, httpTimeoutMs),
              auditContext: "fal-video-result",
              errorContext: "fal video result request failed",
            }),
          );
          break;
        }
        if (status === "FAILED" || status === "CANCELLED") {
          throw new Error(
            statusPayload.detail ||
              statusPayload.error?.message ||
              `fal video generation ${normalizeLowercaseStringOrEmpty(status)}`,
          );
        }
        if (!FAL_VIDEO_PENDING_STATUSES.has(status)) {
          throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
        }
        const pollDelayMs = resolveFalQueueRemainingMs(
          operationDeadline,
          lastStatus,
          POLL_INTERVAL_MS,
        );
        await sleep(pollDelayMs);
      }
      const { url } = completedResult;
      const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
      const { response, release } = await fetchWithSsrFGuard({
        url,
        timeoutMs: httpTimeoutMs,
        auditContext: "fal-video-download",
      });
      let video: GeneratedVideoAsset;
      try {
        await assertOkOrThrowHttpError(response, "fal generated video download failed");
        video = {
          url,
          ...(await readGeneratedVideoAsset(response, {
            label: "fal generated video download",
            maxBytes,
            validateBinaryResponse: true,
            overflowUrl: url,
            readOptions: { chunkTimeoutMs: 0 },
          })),
        };
      } finally {
        await release();
      }
      return {
        videos: [video],
        model,
        metadata: {
          ...(submitted.request_id ? { requestId: submitted.request_id } : {}),
          ...(completedResult.prompt ? { prompt: completedResult.prompt } : {}),
          ...(completedResult.seed !== undefined ? { seed: completedResult.seed } : {}),
        },
      };
    },
  };
}

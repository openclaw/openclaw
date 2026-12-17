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
import {
  formatUnsupportedVideoReferenceInputError,
  normalizeVideoGenerationDuration,
  type GeneratedVideoAsset,
  type VideoGenerationProvider,
  type VideoGenerationProviderCapabilities,
  type VideoGenerationRequest,
} from "openclaw/plugin-sdk/video-generation";
import { resolveFalHttpRequestConfig } from "./http-config.js";

const DEFAULT_FAL_QUEUE_BASE_URL = "https://queue.fal.run";
const DEFAULT_FAL_VIDEO_MODEL = "fal-ai/minimax/video-01-live";
const HEYGEN_VIDEO_AGENT_MODEL = "fal-ai/heygen/v2/video-agent";
const HEYGEN_VIDEO_AGENT_LABEL = "HeyGen Video Agent";
const PROMPT_ONLY_VIDEO_MODELS = [DEFAULT_FAL_VIDEO_MODEL, HEYGEN_VIDEO_AGENT_MODEL];
const PROMPT_ONLY_CONTROLS = {
  supportsAspectRatio: false,
  supportsResolution: false,
  supportsSize: false,
  supportsAudio: false,
};
const SEEDANCE_2_TEXT_IMAGE_VIDEO_MODELS = [
  "bytedance/seedance-2.0/fast/text-to-video",
  "bytedance/seedance-2.0/fast/image-to-video",
  "bytedance/seedance-2.0/text-to-video",
  "bytedance/seedance-2.0/image-to-video",
] as const;
const SEEDANCE_2_REFERENCE_VIDEO_MODELS = [
  "bytedance/seedance-2.0/fast/reference-to-video",
  "bytedance/seedance-2.0/reference-to-video",
] as const;
const SEEDANCE_2_VIDEO_MODELS = [
  ...SEEDANCE_2_TEXT_IMAGE_VIDEO_MODELS,
  ...SEEDANCE_2_REFERENCE_VIDEO_MODELS,
] as const;
const FAL_VIDEO_MODELS = [
  ...PROMPT_ONLY_VIDEO_MODELS,
  ...SEEDANCE_2_VIDEO_MODELS,
  "fal-ai/kling-video/v2.1/master/text-to-video",
  "fal-ai/wan/v2.2-a14b/text-to-video",
  "fal-ai/wan/v2.2-a14b/image-to-video",
];
// Only the listed endpoints have a known input contract. Custom paths may use
// the same suffix and accept different reference types.
const textToVideoModels = FAL_VIDEO_MODELS.filter((model) => model.endsWith("/text-to-video"));
const imageToVideoModels = FAL_VIDEO_MODELS.filter((model) => model.endsWith("/image-to-video"));
const SEEDANCE_2_DURATION_SECONDS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
const SEEDANCE_REFERENCE_MAX_IMAGES = 9;
const SEEDANCE_REFERENCE_MAX_VIDEOS = 3;
const SEEDANCE_REFERENCE_MAX_AUDIOS = 3;
const SEEDANCE_REFERENCE_MAX_FILES = 12;
const SEEDANCE_REFERENCE_MAX_IMAGES_BY_MODEL = Object.fromEntries(
  SEEDANCE_2_REFERENCE_VIDEO_MODELS.map((model) => [model, SEEDANCE_REFERENCE_MAX_IMAGES]),
);
const SEEDANCE_REFERENCE_MAX_VIDEOS_BY_MODEL = Object.fromEntries(
  SEEDANCE_2_REFERENCE_VIDEO_MODELS.map((model) => [model, SEEDANCE_REFERENCE_MAX_VIDEOS]),
);
const SEEDANCE_REFERENCE_MAX_AUDIOS_BY_MODEL = Object.fromEntries(
  SEEDANCE_2_REFERENCE_VIDEO_MODELS.map((model) => [model, SEEDANCE_REFERENCE_MAX_AUDIOS]),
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
  const error = payload.error;
  if (error !== undefined && error !== null && !isRecord(error)) {
    throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
  }
  return {
    status: normalizeOptionalString(payload.status),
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

function isFalSeedance2Model(model: string): boolean {
  return SEEDANCE_2_VIDEO_MODELS.includes(model as (typeof SEEDANCE_2_VIDEO_MODELS)[number]);
}

function isFalPromptOnlyVideoModel(model: string): boolean {
  return PROMPT_ONLY_VIDEO_MODELS.includes(normalizeLowercaseStringOrEmpty(model));
}

function resolveFalVideoModelCapabilities(
  model: string,
): VideoGenerationProviderCapabilities | undefined {
  if (isFalSeedance2ReferenceModel(model)) {
    return {
      imageToVideo: { enabled: true, supportedImageRoles: ["reference_image"] },
      videoToVideo: { enabled: true, supportedImageRoles: ["reference_image"] },
    };
  }
  if (normalizeLowercaseStringOrEmpty(model) === HEYGEN_VIDEO_AGENT_MODEL) {
    return {
      generate: PROMPT_ONLY_CONTROLS,
      imageToVideo: { enabled: false },
      videoToVideo: { enabled: false },
    };
  }
  const unsupported = isFalPromptOnlyVideoModel(model)
    ? PROMPT_ONLY_CONTROLS
    : isFalSeedance2Model(model)
      ? undefined
      : { supportsAudio: false };
  const textOnly = textToVideoModels.includes(normalizeLowercaseStringOrEmpty(model));
  const supportedImageRoles = textOnly || isFalPromptOnlyVideoModel(model) ? [] : undefined;
  return unsupported || supportedImageRoles
    ? {
        generate: unsupported,
        imageToVideo: {
          enabled: !textOnly,
          ...unsupported,
          ...(supportedImageRoles ? { supportedImageRoles } : {}),
        },
      }
    : undefined;
}

function isFalSeedance2ReferenceModel(model: string): boolean {
  return SEEDANCE_2_REFERENCE_VIDEO_MODELS.includes(
    model as (typeof SEEDANCE_2_REFERENCE_VIDEO_MODELS)[number],
  );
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

function applyFalSeedanceControls(
  req: VideoGenerationRequest,
  model: string,
  body: Record<string, unknown>,
): void {
  const aspectRatio = normalizeOptionalString(req.aspectRatio);
  if (aspectRatio) {
    body.aspect_ratio = aspectRatio;
  }
  const size = normalizeOptionalString(req.size);
  if (size) {
    body.size = size;
  }
  if (req.resolution) {
    body.resolution = isFalSeedance2Model(model) ? req.resolution.toLowerCase() : req.resolution;
  }
  const duration = normalizeVideoGenerationDuration({ durationSeconds: req.durationSeconds });
  const seedance = isFalSeedance2Model(model);
  if (
    duration &&
    (!seedance ||
      SEEDANCE_2_DURATION_SECONDS.includes(
        duration as (typeof SEEDANCE_2_DURATION_SECONDS)[number],
      ))
  ) {
    body.duration = seedance ? String(duration) : duration;
  }
  if (isFalSeedance2Model(model) && req.audio !== undefined) {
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

  if (isFalSeedance2ReferenceModel(model)) {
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
    applyFalSeedanceControls(req, model, requestBody);
    return requestBody;
  }

  const input = req.inputImages?.[0];
  if (input) {
    requestBody.image_url = resolveFalReferenceUrl(input, "image/png", "reference image");
  }
  if (isFalPromptOnlyVideoModel(model)) {
    return requestBody;
  }
  applyFalSeedanceControls(req, model, requestBody);
  return requestBody;
}

function validateFalVideoReferenceInputs(req: VideoGenerationRequest, model: string): void {
  const imageCount = req.inputImages?.length ?? 0;
  const videoCount = req.inputVideos?.length ?? 0;
  const audioCount = req.inputAudios?.length ?? 0;
  const id = normalizeLowercaseStringOrEmpty(model);
  if (id === HEYGEN_VIDEO_AGENT_MODEL || textToVideoModels.includes(id)) {
    const error = formatUnsupportedVideoReferenceInputError({
      label: id === HEYGEN_VIDEO_AGENT_MODEL ? HEYGEN_VIDEO_AGENT_LABEL : `fal/${model}`,
      inputImageCount: imageCount,
      inputVideoCount: videoCount,
    });
    if (error) {
      throw new Error(error);
    }
  }
  if (isFalSeedance2ReferenceModel(model)) {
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
  if (imageCount === 0 && imageToVideoModels.includes(id)) {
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
    throw new Error(`fal video generation did not finish in time (last status: ${lastStatus})`);
  }
}

function buildFalVideoModeCapabilities(models: readonly string[]) {
  return {
    maxVideos: 1,
    supportedDurationSecondsByModel: Object.fromEntries(
      models.map((model) => [model, SEEDANCE_2_DURATION_SECONDS]),
    ),
    supportsAspectRatio: true,
    supportsResolution: true,
    supportsSize: true,
    supportsAudio: true,
  };
}

export function buildFalVideoGenerationProvider(): VideoGenerationProvider {
  const promptOnlyCatalogEntry = {
    capabilities: { generate: { maxVideos: 1, ...PROMPT_ONLY_CONTROLS } },
  };
  return {
    id: "fal",
    label: "fal",
    defaultModel: DEFAULT_FAL_VIDEO_MODEL,
    models: [...FAL_VIDEO_MODELS],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "fal", ...ctx }),
    resolveModelCapabilities: ({ model }) => resolveFalVideoModelCapabilities(model),
    catalogByModel: {
      ...Object.fromEntries(textToVideoModels.map((id) => [id, { modes: ["generate"] as const }])),
      ...Object.fromEntries(
        imageToVideoModels.map((id) => [id, { modes: ["imageToVideo"] as const }]),
      ),
      [DEFAULT_FAL_VIDEO_MODEL]: promptOnlyCatalogEntry,
      [HEYGEN_VIDEO_AGENT_MODEL]: { ...promptOnlyCatalogEntry, label: HEYGEN_VIDEO_AGENT_LABEL },
    },
    capabilities: {
      generate: buildFalVideoModeCapabilities(SEEDANCE_2_VIDEO_MODELS),
      imageToVideo: {
        enabled: true,
        ...buildFalVideoModeCapabilities(SEEDANCE_2_VIDEO_MODELS),
        maxInputImages: 1,
        supportedImageRoles: ["first_frame"],
        maxInputImagesByModel: SEEDANCE_REFERENCE_MAX_IMAGES_BY_MODEL,
        maxInputAudiosByModel: SEEDANCE_REFERENCE_MAX_AUDIOS_BY_MODEL,
      },
      videoToVideo: {
        enabled: true,
        ...buildFalVideoModeCapabilities(SEEDANCE_2_REFERENCE_VIDEO_MODELS),
        maxInputImages: 0,
        maxInputImagesByModel: SEEDANCE_REFERENCE_MAX_IMAGES_BY_MODEL,
        maxInputVideos: 0,
        maxInputVideosByModel: SEEDANCE_REFERENCE_MAX_VIDEOS_BY_MODEL,
        maxInputAudiosByModel: SEEDANCE_REFERENCE_MAX_AUDIOS_BY_MODEL,
      },
    },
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
      const queueUrl = URL.parse(baseUrl);
      let queueBaseUrl = baseUrl.replace(/\/$/, "");
      if (!queueUrl) {
        queueBaseUrl = DEFAULT_FAL_QUEUE_BASE_URL;
      } else if (queueUrl.hostname === "fal.run") {
        queueUrl.hostname = "queue.fal.run";
        queueBaseUrl = queueUrl.toString().replace(/\/$/, "");
      }
      const submitted = readFalQueueResponse(
        await fetchFalJson({
          url: `${queueBaseUrl}/${model}`,
          init: {
            method: "POST",
            headers,
            body: JSON.stringify(requestBody),
          },
          timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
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
        DEFAULT_OPERATION_TIMEOUT_MS,
      );
      const operationDeadline = createProviderOperationDeadline({
        timeoutMs: operationTimeoutMs,
        label: "fal video generation",
      });
      let completedResult: ReturnType<typeof readFalCompletedQueueResult>;
      let lastStatus = "unknown";
      for (;;) {
        const requestTimeoutMs = resolveFalQueueRemainingMs(
          operationDeadline,
          lastStatus,
          DEFAULT_HTTP_TIMEOUT_MS,
        );
        const statusPayload = readFalQueueResponse(
          await fetchFalJson({
            url: statusUrl,
            init: { method: "GET", headers },
            timeoutMs: requestTimeoutMs,
            auditContext: "fal-video-status",
            errorContext: "fal video status request failed",
          }),
        );
        const status = statusPayload.status?.toUpperCase();
        if (!status) {
          throw new Error(FAL_VIDEO_MALFORMED_RESPONSE);
        }
        lastStatus = status;
        if (status === "COMPLETED") {
          completedResult = readFalCompletedQueueResult(
            await fetchFalJson({
              url: responseUrl,
              init: { method: "GET", headers },
              timeoutMs: resolveFalQueueRemainingMs(
                operationDeadline,
                lastStatus,
                DEFAULT_HTTP_TIMEOUT_MS,
              ),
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
        timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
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

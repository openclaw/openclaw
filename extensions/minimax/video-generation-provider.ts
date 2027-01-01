import { resolveImageSourceUrl, toImageDataUrl } from "openclaw/plugin-sdk/image-generation";
import {
  downloadGeneratedVideoAsset,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  pollProviderOperation,
  postJsonResponse,
  readProviderJsonResponse,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
  type ProviderOperationDeadline,
} from "openclaw/plugin-sdk/provider-http";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  normalizeVideoGenerationDuration,
  selectSupportedVideoDuration,
  type GeneratedVideoAsset,
  type VideoGenerationModeCapabilities,
  type VideoGenerationProvider,
  type VideoGenerationProviderCapabilities,
  type VideoGenerationRequest,
  type VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";
import {
  assertMinimaxBaseResp,
  fetchMinimaxResponse,
  resolveMinimaxMediaRequestConfig,
  type MinimaxBaseResp,
  type MinimaxRequestPolicy,
} from "./media-provider-runtime.js";

const DEFAULT_MINIMAX_VIDEO_MODEL = "MiniMax-Hailuo-2.3";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 1_200_000;
const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_ATTEMPTS = 120;

const MINIMAX_V1_VIDEO_MODELS = [
  DEFAULT_MINIMAX_VIDEO_MODEL,
  "MiniMax-Hailuo-2.3-Fast",
  "MiniMax-Hailuo-02",
  "I2V-01-Director",
  "I2V-01-live",
  "I2V-01",
] as const;
const MINIMAX_V1_VIDEO_MODEL_SET = new Set<string>(MINIMAX_V1_VIDEO_MODELS);

const MINIMAX_H3_DURATIONS_4_TO_15 = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
const MINIMAX_H3_DURATIONS_5_TO_15 = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
const MINIMAX_H3_ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
const MINIMAX_H3_DEFAULT_ASPECT_RATIO = "16:9";
const MINIMAX_H3_DEFAULT_RESOLUTION = "768P";
const MINIMAX_H3_DEFAULT_DURATION_SECONDS = 6;
const MINIMAX_H3_MAX_REFERENCE_IMAGES = 9;
const MINIMAX_H3_MAX_REFERENCE_VIDEOS = 3;
const MINIMAX_H3_MAX_REFERENCE_AUDIOS = 3;
const MINIMAX_H3_MAX_REFERENCE_TOTAL = 12;
const MINIMAX_H3_REFERENCE_ROLES = new Set([
  "reference_image",
  "reference_video",
  "reference_audio",
]);
const MINIMAX_H3_FRAME_ROLES = new Set(["first_frame", "last_frame"]);

type MinimaxH3ModelSpec = {
  resolutions: readonly string[];
  durations: readonly number[];
  supportsAdaptiveReferenceRatio: boolean;
};

const MINIMAX_H3_MODEL_SPECS: Readonly<Record<string, MinimaxH3ModelSpec>> = {
  "MiniMax-H3": {
    resolutions: ["768P", "2K"],
    durations: MINIMAX_H3_DURATIONS_4_TO_15,
    supportsAdaptiveReferenceRatio: true,
  },
  "MiniMax-H3-Highspeed": {
    resolutions: ["480P", "768P"],
    durations: MINIMAX_H3_DURATIONS_4_TO_15,
    supportsAdaptiveReferenceRatio: true,
  },
  "MiniMax-H3-Lite": {
    resolutions: ["480P", "768P"],
    durations: MINIMAX_H3_DURATIONS_4_TO_15,
    supportsAdaptiveReferenceRatio: false,
  },
  "MiniMax-H3-Max": {
    resolutions: ["480P", "768P"],
    durations: MINIMAX_H3_DURATIONS_5_TO_15,
    supportsAdaptiveReferenceRatio: true,
  },
};
const MINIMAX_H3_VIDEO_MODELS = Object.keys(MINIMAX_H3_MODEL_SPECS);

const MINIMAX_MODEL_ALLOWED_DURATIONS: Readonly<Record<string, readonly number[]>> = {
  "MiniMax-Hailuo-2.3": [6, 10],
  "MiniMax-Hailuo-02": [6, 10],
  ...Object.fromEntries(
    Object.entries(MINIMAX_H3_MODEL_SPECS).map(([model, spec]) => [model, spec.durations]),
  ),
};
const MINIMAX_V1_MODEL_ALLOWED_RESOLUTIONS: Readonly<Record<string, readonly string[]>> = {
  "MiniMax-Hailuo-2.3": ["768P", "1080P"],
  "MiniMax-Hailuo-2.3-Fast": ["768P", "1080P"],
  "MiniMax-Hailuo-02": ["768P", "1080P"],
};
const MINIMAX_RESOLUTION_RANK: Readonly<Record<string, number>> = {
  "480P": 480,
  "720P": 720,
  "768P": 768,
  "1080P": 1080,
  "2K": 2000,
};

const h3LimitMap = (limit: number) =>
  Object.fromEntries(MINIMAX_H3_VIDEO_MODELS.map((model) => [model, limit]));
const MINIMAX_H3_MAX_INPUT_IMAGES_BY_MODEL = h3LimitMap(MINIMAX_H3_MAX_REFERENCE_IMAGES);
const MINIMAX_H3_MAX_INPUT_VIDEOS_BY_MODEL = h3LimitMap(MINIMAX_H3_MAX_REFERENCE_VIDEOS);
const MINIMAX_H3_MAX_INPUT_AUDIOS_BY_MODEL = h3LimitMap(MINIMAX_H3_MAX_REFERENCE_AUDIOS);

type MinimaxQueryResponse = {
  task_id?: string;
  status?: string;
  file_id?: string;
  video_url?: string;
  base_resp?: MinimaxBaseResp;
};

type MinimaxV2QueryResponse = {
  task?: {
    id?: string;
    model?: string;
    status?: string;
    content?: { url?: string };
    resolution?: string;
    duration?: number;
    ratio?: string;
    error?: { message?: string };
  };
  base_resp?: MinimaxBaseResp;
};

type MinimaxFileRetrieveResponse = {
  file?: { download_url?: string; filename?: string };
  base_resp?: MinimaxBaseResp;
};

function getMinimaxH3ModelSpec(model: string): MinimaxH3ModelSpec | undefined {
  return Object.hasOwn(MINIMAX_H3_MODEL_SPECS, model) ? MINIMAX_H3_MODEL_SPECS[model] : undefined;
}

function resolveMinimaxModelCapabilities(
  model: string,
): VideoGenerationProviderCapabilities | undefined {
  const h3Spec = getMinimaxH3ModelSpec(model);
  if (h3Spec) {
    const modeCapabilities: VideoGenerationModeCapabilities = {
      maxVideos: 1,
      maxDurationSeconds: 15,
      supportedDurationSeconds: h3Spec.durations,
      resolutions: h3Spec.resolutions,
      aspectRatios: MINIMAX_H3_ASPECT_RATIOS,
      supportsResolution: true,
      supportsAspectRatio: true,
      supportsWatermark: false,
      maxInputAudios: MINIMAX_H3_MAX_REFERENCE_AUDIOS,
    };
    return {
      generate: modeCapabilities,
      imageToVideo: {
        ...modeCapabilities,
        enabled: true,
        maxInputImages: MINIMAX_H3_MAX_REFERENCE_IMAGES,
        supportedImageRoles: ["first_frame", "last_frame", "reference_image"],
      },
      videoToVideo: {
        ...modeCapabilities,
        enabled: true,
        maxInputImages: MINIMAX_H3_MAX_REFERENCE_IMAGES,
        maxInputVideos: MINIMAX_H3_MAX_REFERENCE_VIDEOS,
        supportedImageRoles: ["reference_image"],
      },
    };
  }
  if (!MINIMAX_V1_VIDEO_MODEL_SET.has(model)) {
    return undefined;
  }
  const supportedDurationSeconds = Object.hasOwn(MINIMAX_MODEL_ALLOWED_DURATIONS, model)
    ? MINIMAX_MODEL_ALLOWED_DURATIONS[model]
    : undefined;
  const modeCapabilities: VideoGenerationModeCapabilities = {
    maxVideos: 1,
    maxDurationSeconds: 10,
    ...(supportedDurationSeconds ? { supportedDurationSeconds } : {}),
    resolutions: ["768P", "1080P"],
    aspectRatios: undefined,
    supportsResolution: true,
    supportsAspectRatio: false,
    supportsWatermark: false,
    maxInputAudios: 0,
  };
  return {
    generate: modeCapabilities,
    imageToVideo: {
      ...modeCapabilities,
      enabled: true,
      maxInputImages: 1,
      supportedImageRoles: ["first_frame"],
    },
    videoToVideo: { enabled: false },
  };
}

function getResolutionRank(resolution: string): number | undefined {
  return Object.hasOwn(MINIMAX_RESOLUTION_RANK, resolution)
    ? MINIMAX_RESOLUTION_RANK[resolution]
    : undefined;
}

function resolveMinimaxResolution(
  requestedRaw: string | undefined,
  allowed: readonly string[] | undefined,
): string | undefined {
  const requested = normalizeOptionalString(requestedRaw)?.toUpperCase();
  if (!requested || !allowed || allowed.length === 0 || allowed.includes(requested)) {
    return requested;
  }
  const requestedRank = getResolutionRank(requested);
  if (requestedRank === undefined) {
    return undefined;
  }
  return allowed.reduce((best, current) => {
    const currentRank = getResolutionRank(current);
    const bestRank = getResolutionRank(best);
    if (currentRank === undefined) {
      return best;
    }
    if (bestRank === undefined) {
      return current;
    }
    return Math.abs(currentRank - requestedRank) < Math.abs(bestRank - requestedRank)
      ? current
      : best;
  });
}

function resolveMinimaxDuration(
  durationSeconds: number | undefined,
  allowed: readonly number[] | undefined,
): number | undefined {
  const rounded = normalizeVideoGenerationDuration({ durationSeconds });
  if (rounded === undefined || !allowed || allowed.length === 0) {
    return rounded;
  }
  return selectSupportedVideoDuration(rounded, allowed);
}

function resolveH3AssetUrl(
  asset: VideoGenerationSourceAsset,
  kind: "image" | "video" | "audio",
  missingDataMessage: string,
): string {
  if (kind === "image") {
    const url = resolveImageSourceUrl(asset, missingDataMessage);
    if (!url) {
      throw new Error(missingDataMessage);
    }
    return url;
  }
  const url = normalizeOptionalString(asset.url);
  if (url) {
    return url;
  }
  if (!asset.buffer) {
    throw new Error(missingDataMessage);
  }
  return toImageDataUrl({
    buffer: asset.buffer,
    mimeType: asset.mimeType,
    defaultMimeType: kind === "video" ? "video/mp4" : "audio/mpeg",
  });
}

function buildMinimaxH3RequestBody(
  req: VideoGenerationRequest,
  model: string,
  spec: MinimaxH3ModelSpec,
): Record<string, unknown> {
  const inputImages = req.inputImages ?? [];
  const inputVideos = req.inputVideos ?? [];
  const inputAudios = req.inputAudios ?? [];
  const content: Array<Record<string, unknown>> = [];
  if (req.prompt?.trim()) {
    content.push({ type: "text", text: req.prompt });
  }

  const hasReferenceRole = [...inputImages, ...inputVideos, ...inputAudios].some((asset) => {
    const role = normalizeOptionalLowercaseString(asset.role);
    return role !== undefined && MINIMAX_H3_REFERENCE_ROLES.has(role);
  });
  const isReferenceMode =
    hasReferenceRole || inputVideos.length > 0 || inputAudios.length > 0 || inputImages.length > 2;

  const body: Record<string, unknown> = {
    model,
    content,
    resolution:
      resolveMinimaxResolution(req.resolution, spec.resolutions) ?? MINIMAX_H3_DEFAULT_RESOLUTION,
    duration:
      resolveMinimaxDuration(req.durationSeconds, spec.durations) ??
      MINIMAX_H3_DEFAULT_DURATION_SECONDS,
  };

  if (isReferenceMode) {
    const groups = [
      [inputImages, MINIMAX_H3_MAX_REFERENCE_IMAGES, "image", "reference_image", "image_url"],
      [inputVideos, MINIMAX_H3_MAX_REFERENCE_VIDEOS, "video", "reference_video", "video_url"],
      [inputAudios, MINIMAX_H3_MAX_REFERENCE_AUDIOS, "audio", "reference_audio", "audio_url"],
    ] as const;

    for (const [assets, max, kind, expectedRole] of groups) {
      for (const asset of assets) {
        const role = normalizeOptionalLowercaseString(asset.role);
        if (role && MINIMAX_H3_FRAME_ROLES.has(role)) {
          throw new Error(
            "MiniMax H3 cannot mix first_frame/last_frame roles with reference-to-video inputs.",
          );
        }
        if (role && role !== expectedRole) {
          throw new Error(
            `MiniMax H3 reference ${kind} has unsupported role "${asset.role ?? role}".`,
          );
        }
      }
      if (assets.length > max) {
        throw new Error(
          `MiniMax H3 reference-to-video supports at most ${max} reference ${kind}s.`,
        );
      }
    }
    if (
      inputImages.length + inputVideos.length + inputAudios.length >
      MINIMAX_H3_MAX_REFERENCE_TOTAL
    ) {
      throw new Error(
        `MiniMax H3 reference-to-video supports at most ${MINIMAX_H3_MAX_REFERENCE_TOTAL} total reference inputs.`,
      );
    }
    for (const [assets, , kind, role, type] of groups) {
      for (const asset of assets) {
        const url = resolveH3AssetUrl(
          asset,
          kind,
          `MiniMax H3 reference ${kind} is missing ${kind} data.`,
        );
        content.push({ type, [type]: { url }, role });
      }
    }
    const requestedRatio = normalizeOptionalString(req.aspectRatio);
    body.ratio =
      requestedRatio &&
      (spec.supportsAdaptiveReferenceRatio || requestedRatio.toLowerCase() !== "adaptive")
        ? requestedRatio
        : spec.supportsAdaptiveReferenceRatio
          ? "adaptive"
          : MINIMAX_H3_DEFAULT_ASPECT_RATIO;
    return body;
  }

  if (inputImages.length > 0) {
    const seenRoles = new Set<string>();
    const entries: Array<{ image: VideoGenerationSourceAsset; role: string }> = [];
    for (const [index, image] of inputImages.entries()) {
      const explicitRole = normalizeOptionalLowercaseString(image.role);
      if (explicitRole && !MINIMAX_H3_FRAME_ROLES.has(explicitRole)) {
        throw new Error(
          `MiniMax H3 image-to-video has unsupported image role "${image.role ?? explicitRole}".`,
        );
      }
      const role = explicitRole ?? (index === 0 ? "first_frame" : "last_frame");
      if (seenRoles.has(role)) {
        throw new Error(`MiniMax H3 image-to-video cannot include duplicate ${role} images.`);
      }
      seenRoles.add(role);
      entries.push({ image, role });
    }
    for (const { image, role } of entries) {
      const url = resolveH3AssetUrl(
        image,
        "image",
        "MiniMax H3 image-to-video input is missing image data.",
      );
      content.push({ type: "image_url", image_url: { url }, role });
    }
    return body;
  }

  const requestedRatio = normalizeOptionalString(req.aspectRatio);
  body.ratio =
    requestedRatio && requestedRatio.toLowerCase() !== "adaptive"
      ? requestedRatio
      : MINIMAX_H3_DEFAULT_ASPECT_RATIO;
  return body;
}

async function submitAndPollMinimaxVideoTask<TPayload>(params: {
  submitUrl: string;
  body: Record<string, unknown>;
  headers: Headers;
  deadline: ProviderOperationDeadline;
  requestTimeoutMs: number;
  pollTimeoutMs: number;
  requestPolicy: MinimaxRequestPolicy;
  buildPollUrl: (taskId: string) => string;
  isComplete: (payload: TPayload) => boolean;
  getFailureMessage: (payload: TPayload) => string | undefined;
}): Promise<{ taskId: string; completed: TPayload }> {
  const submitted = await postJsonResponse<{ task_id?: string; base_resp?: MinimaxBaseResp }>({
    url: params.submitUrl,
    headers: params.headers,
    body: params.body,
    timeoutMs: resolveProviderOperationTimeoutMs({
      deadline: params.deadline,
      defaultTimeoutMs: params.requestTimeoutMs,
    }),
    fetchFn: fetch,
    allowPrivateNetwork: params.requestPolicy.allowPrivateNetwork,
    dispatcherPolicy: params.requestPolicy.dispatcherPolicy,
    errorLabel: "MiniMax video generation failed",
  });
  assertMinimaxBaseResp(submitted.base_resp, "MiniMax video generation failed");
  const taskId = normalizeOptionalString(submitted.task_id);
  if (!taskId) {
    throw new Error("MiniMax video generation response missing task_id");
  }
  const pollDeadline = createProviderOperationDeadline({
    timeoutMs: resolveProviderOperationTimeoutMs({
      deadline: params.deadline,
      defaultTimeoutMs: params.pollTimeoutMs,
    }),
    label: `MiniMax video generation task ${taskId}`,
  });
  const resolveRequestMs = createProviderOperationTimeoutResolver({
    deadline: pollDeadline,
    defaultTimeoutMs: params.requestTimeoutMs,
  });
  const completed = await pollProviderOperation<TPayload>({
    deadline: pollDeadline,
    maxAttempts: MAX_POLL_ATTEMPTS,
    timeoutMessage: `MiniMax video generation task ${taskId} did not finish in time`,
    wait: () =>
      waitProviderOperationPollInterval({
        deadline: pollDeadline,
        pollIntervalMs: POLL_INTERVAL_MS,
      }),
    read: async () => {
      const { response: pollResponse, release: releasePoll } = await fetchMinimaxResponse({
        stage: "poll",
        url: params.buildPollUrl(taskId),
        init: { method: "GET", headers: params.headers },
        timeoutMs: resolveRequestMs,
        requestFailedMessage: "MiniMax video status request failed",
        policy: params.requestPolicy,
      });
      try {
        return await readProviderJsonResponse<TPayload>(
          pollResponse,
          "MiniMax video generation failed",
          {
            timeoutMs: resolveRequestMs,
            onTimeout: ({ timeoutMs }) =>
              new Error(`MiniMax video generation timed out after ${timeoutMs}ms`),
          },
        );
      } finally {
        await releasePoll();
      }
    },
    isComplete: params.isComplete,
    getFailureMessage: params.getFailureMessage,
  });
  return { taskId, completed };
}

export function buildMinimaxVideoGenerationProvider(
  providerId = "minimax",
): VideoGenerationProvider {
  const sharedModeCapabilities: VideoGenerationModeCapabilities = {
    maxVideos: 1,
    maxDurationSeconds: 15,
    supportedDurationSecondsByModel: MINIMAX_MODEL_ALLOWED_DURATIONS,
    resolutions: ["480P", "768P", "1080P", "2K"],
    aspectRatios: MINIMAX_H3_ASPECT_RATIOS,
    supportsResolution: true,
    supportsAspectRatio: true,
    supportsWatermark: false,
  };

  const models = [...MINIMAX_V1_VIDEO_MODELS, ...MINIMAX_H3_VIDEO_MODELS];
  const catalogByModel = Object.fromEntries(
    models.flatMap((model) => {
      const capabilities = resolveMinimaxModelCapabilities(model);
      return capabilities ? [[model, { capabilities }]] : [];
    }),
  );

  return {
    id: providerId,
    label: "MiniMax",
    defaultModel: DEFAULT_MINIMAX_VIDEO_MODEL,
    models,
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: providerId, ...ctx }),
    resolveModelCapabilities: ({ model }) => resolveMinimaxModelCapabilities(model),
    catalogByModel,
    capabilities: {
      generate: {
        ...sharedModeCapabilities,
        maxInputAudios: 0,
        maxInputAudiosByModel: MINIMAX_H3_MAX_INPUT_AUDIOS_BY_MODEL,
      },
      imageToVideo: {
        ...sharedModeCapabilities,
        enabled: true,
        maxInputImages: 1,
        supportedImageRoles: ["first_frame"],
        maxInputImagesByModel: MINIMAX_H3_MAX_INPUT_IMAGES_BY_MODEL,
        maxInputAudios: 0,
        maxInputAudiosByModel: MINIMAX_H3_MAX_INPUT_AUDIOS_BY_MODEL,
      },
      videoToVideo: {
        ...sharedModeCapabilities,
        enabled: true,
        maxInputImages: 0,
        maxInputImagesByModel: MINIMAX_H3_MAX_INPUT_IMAGES_BY_MODEL,
        maxInputVideos: 0,
        maxInputVideosByModel: MINIMAX_H3_MAX_INPUT_VIDEOS_BY_MODEL,
        maxInputAudios: 0,
        maxInputAudiosByModel: MINIMAX_H3_MAX_INPUT_AUDIOS_BY_MODEL,
      },
    },
    async generateVideo(req) {
      const model = normalizeOptionalString(req.model) ?? DEFAULT_MINIMAX_VIDEO_MODEL;
      const h3Spec = getMinimaxH3ModelSpec(model);

      if (!h3Spec) {
        if ((req.inputVideos?.length ?? 0) > 0) {
          throw new Error("MiniMax video generation does not support video reference inputs.");
        }
        if ((req.inputAudios?.length ?? 0) > 0) {
          throw new Error("MiniMax video generation does not support audio reference inputs.");
        }
        if ((req.inputImages?.length ?? 0) > 1) {
          throw new Error("MiniMax video generation supports at most 1 input image.");
        }
      }

      const h3Body = h3Spec ? buildMinimaxH3RequestBody(req, model, h3Spec) : undefined;
      const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
        await resolveMinimaxMediaRequestConfig({
          cfg: req.cfg,
          providerId,
          agentDir: req.agentDir,
          authStore: req.authStore,
          capability: "video",
        });
      const configuredBudgetMs = resolveTimeoutMs("plugin.minimax.video-generation", 0, req.cfg);
      const defaultOperationTimeoutMs = configuredBudgetMs || DEFAULT_OPERATION_TIMEOUT_MS;
      const operationTimeoutMs = req.timeoutMs ?? defaultOperationTimeoutMs;
      const deadline = createProviderOperationDeadline({
        timeoutMs: operationTimeoutMs,
        label: "MiniMax video generation",
      });
      const requestTimeoutMs =
        deadline.timeoutMs !== undefined && req.timeoutMs !== undefined
          ? deadline.timeoutMs
          : resolveTimeoutMs(
              "plugin.minimax.video-request",
              configuredBudgetMs || DEFAULT_TIMEOUT_MS,
              req.cfg,
            );
      const pollTimeoutMs = deadline.timeoutMs ?? defaultOperationTimeoutMs;
      const requestPolicy: MinimaxRequestPolicy = { allowPrivateNetwork, dispatcherPolicy };
      const downloadTimeoutMs = createProviderOperationTimeoutResolver({
        deadline,
        defaultTimeoutMs: requestTimeoutMs,
      });
      const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
      const downloadVideoFromUrl = (url: string, taskId: string) =>
        downloadGeneratedVideoAsset({
          url,
          overflowUrl: url,
          timeoutMs: downloadTimeoutMs,
          defaultTimeoutMs: requestTimeoutMs,
          fetchFn: fetch,
          provider: "minimax",
          taskId,
          label: "MiniMax generated video download",
          requestFailedMessage: "MiniMax generated video download failed",
          maxBytes,
          validateBinaryResponse: true,
          chunkTimeoutMs: 0,
          fetchResponse: async ({ timeoutMs }) =>
            await fetchMinimaxResponse({
              stage: "download",
              url,
              init: { method: "GET" },
              timeoutMs,
              requestFailedMessage: "MiniMax generated video download failed",
              policy: requestPolicy,
            }),
        });

      if (h3Body) {
        const { taskId, completed } = await submitAndPollMinimaxVideoTask<MinimaxV2QueryResponse>({
          submitUrl: `${baseUrl}/v2/video_generation`,
          body: h3Body,
          headers,
          deadline,
          requestTimeoutMs,
          pollTimeoutMs,
          requestPolicy,
          buildPollUrl: (id) => `${baseUrl}/v2/query/video_generation/${encodeURIComponent(id)}`,
          isComplete: (payload) => {
            assertMinimaxBaseResp(payload.base_resp, "MiniMax video generation failed");
            return normalizeOptionalLowercaseString(payload.task?.status) === "succeeded";
          },
          getFailureMessage: (payload) => {
            const status = normalizeOptionalLowercaseString(payload.task?.status);
            if (status !== "failed" && status !== "canceled" && status !== "cancelled") {
              return undefined;
            }
            const detail =
              normalizeOptionalString(payload.task?.error?.message) ||
              normalizeOptionalString(payload.base_resp?.status_msg);
            return detail
              ? `MiniMax video generation ${status}: ${detail}`
              : `MiniMax video generation ${status}`;
          },
        });
        const videoUrl = normalizeOptionalString(completed.task?.content?.url);
        if (!videoUrl) {
          throw new Error("MiniMax video generation completed without a video URL");
        }
        const video = await downloadVideoFromUrl(videoUrl, taskId);
        const task = completed.task;
        return {
          videos: [video],
          model: normalizeOptionalString(task?.model) ?? model,
          metadata: {
            taskId,
            status: task?.status,
            videoUrl,
            ...(task?.resolution ? { resolution: task.resolution } : {}),
            ...(typeof task?.duration === "number" ? { duration: task.duration } : {}),
            ...(task?.ratio ? { ratio: task.ratio } : {}),
          },
        };
      }

      const body: Record<string, unknown> = { model, prompt: req.prompt };
      const firstFrameImage = resolveImageSourceUrl(
        req.inputImages?.[0],
        "MiniMax image-to-video input is missing image data.",
      );
      if (firstFrameImage) {
        body.first_frame_image = firstFrameImage;
      }
      const resolution = resolveMinimaxResolution(
        req.resolution,
        Object.hasOwn(MINIMAX_V1_MODEL_ALLOWED_RESOLUTIONS, model)
          ? MINIMAX_V1_MODEL_ALLOWED_RESOLUTIONS[model]
          : undefined,
      );
      if (resolution) {
        body.resolution = resolution;
      }
      const duration = resolveMinimaxDuration(
        req.durationSeconds,
        Object.hasOwn(MINIMAX_MODEL_ALLOWED_DURATIONS, model)
          ? MINIMAX_MODEL_ALLOWED_DURATIONS[model]
          : undefined,
      );
      if (duration !== undefined) {
        body.duration = duration;
      }

      const { taskId, completed } = await submitAndPollMinimaxVideoTask<MinimaxQueryResponse>({
        submitUrl: `${baseUrl}/v1/video_generation`,
        body,
        headers,
        deadline,
        requestTimeoutMs,
        pollTimeoutMs,
        requestPolicy,
        buildPollUrl: (id) => {
          const url = new URL(`${baseUrl}/v1/query/video_generation`);
          url.searchParams.set("task_id", id);
          return url.toString();
        },
        isComplete: (payload) => {
          assertMinimaxBaseResp(payload.base_resp, "MiniMax video generation failed");
          return normalizeOptionalString(payload.status) === "Success";
        },
        getFailureMessage: (payload) =>
          normalizeOptionalString(payload.status) === "Fail"
            ? normalizeOptionalString(payload.base_resp?.status_msg) ||
              "MiniMax video generation failed"
            : undefined,
      });
      const videoUrl = normalizeOptionalString(completed.video_url);
      const fileId = normalizeOptionalString(completed.file_id);
      let video: GeneratedVideoAsset;
      if (videoUrl) {
        video = await downloadVideoFromUrl(videoUrl, taskId);
      } else if (fileId) {
        const url = new URL(`${baseUrl}/v1/files/retrieve`);
        url.searchParams.set("file_id", fileId);
        const metadataDeadline = createProviderOperationDeadline({
          timeoutMs: downloadTimeoutMs,
          label: "MiniMax generated video metadata",
        });
        const metadataTimeoutMs = createProviderOperationTimeoutResolver({
          deadline: metadataDeadline,
          defaultTimeoutMs: metadataDeadline.timeoutMs ?? requestTimeoutMs,
        });
        const { response: metadataResponse, release: releaseMetadata } = await fetchMinimaxResponse(
          {
            stage: "download",
            url: url.toString(),
            init: { method: "GET", headers },
            timeoutMs: metadataTimeoutMs,
            requestFailedMessage: "MiniMax generated video metadata request failed",
            policy: requestPolicy,
          },
        );
        let metadata: MinimaxFileRetrieveResponse;
        try {
          metadata = await readProviderJsonResponse<MinimaxFileRetrieveResponse>(
            metadataResponse,
            "MiniMax generated video metadata",
            {
              timeoutMs: metadataTimeoutMs,
              onTimeout: ({ timeoutMs: bodyTimeoutMs }) =>
                new Error(
                  `MiniMax generated video metadata timed out after ${metadataDeadline.timeoutMs ?? bodyTimeoutMs}ms`,
                ),
            },
          );
        } finally {
          await releaseMetadata();
        }
        assertMinimaxBaseResp(
          metadata.base_resp,
          "MiniMax generated video metadata request failed",
        );
        const downloadUrl = normalizeOptionalString(metadata.file?.download_url);
        if (!downloadUrl) {
          throw new Error("MiniMax generated video metadata missing download_url");
        }
        const downloaded = await downloadVideoFromUrl(downloadUrl, taskId);
        video = {
          ...downloaded,
          fileName: normalizeOptionalString(metadata.file?.filename) || downloaded.fileName,
        };
      } else {
        throw new Error("MiniMax video generation completed without a video URL or file_id");
      }
      return {
        videos: [video],
        model,
        metadata: { taskId, status: completed.status, fileId, videoUrl },
      };
    },
  };
}

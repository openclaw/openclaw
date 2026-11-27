import {
  downloadGeneratedVideoAsset,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  assertOkOrThrowHttpError,
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  pollProviderOperationJson,
  postJsonRequest,
  readProviderJsonObjectResponse,
  resolveProviderOperationTimeoutMs,
  resolveProviderHttpRequestConfig,
} from "openclaw/plugin-sdk/provider-http";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  GeneratedVideoAsset,
  VideoGenerationProvider,
  VideoGenerationRequest,
  VideoGenerationResult,
  VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";

const DEFAULT_RUNWAY_BASE_URL = "https://api.dev.runwayml.com";
const DEFAULT_RUNWAY_MODEL = "gen4.5";
const RUNWAY_API_VERSION = "2024-11-06";
const DEFAULT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_POLL_ATTEMPTS = 120;
const MAX_DURATION_SECONDS = 10;

type RunwayTaskStatus = "PENDING" | "RUNNING" | "THROTTLED" | "SUCCEEDED" | "FAILED" | "CANCELLED";

type RunwayTaskDetailResponse = {
  id?: unknown;
  status?: unknown;
  output?: unknown;
  failure?: unknown;
};

type RunwaySourceAsset = Pick<VideoGenerationSourceAsset, "buffer" | "mimeType" | "url">;

const VEO_MODELS = new Set(["veo3.1", "veo3.1_fast", "veo3"]);
const VEO_IMAGE_SIZES = new Set(["1280:720", "720:1280", "1080:1920", "1920:1080"]);
const TEXT_ONLY_MODELS = new Set(["gen4.5", ...VEO_MODELS]);
const IMAGE_MODELS = new Set(["gen4.5", "gen4_turbo", "gen3a_turbo", ...VEO_MODELS]);
const VIDEO_MODELS = new Set(["gen4_aleph"]);
const RUNWAY_TEXT_ASPECT_RATIOS = ["16:9", "9:16"] as const;
const RUNWAY_EDIT_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "3:4", "4:3", "21:9"] as const;

function readRunwayTaskStatus(payload: RunwayTaskDetailResponse): RunwayTaskStatus {
  const status = normalizeOptionalString(payload.status);
  switch (status) {
    case "PENDING":
    case "RUNNING":
    case "THROTTLED":
    case "SUCCEEDED":
    case "FAILED":
    case "CANCELLED":
      return status;
    case undefined:
      throw new Error("Runway video status response missing task status");
    default:
      throw new Error(`Runway video status response returned unknown task status: ${status}`);
  }
}

function readRunwayFailureMessage(failure: unknown): string | undefined {
  if (typeof failure === "string") {
    return normalizeOptionalString(failure);
  }
  if (isRecord(failure)) {
    return normalizeOptionalString(failure.message);
  }
  return undefined;
}

function readRunwayOutputUrls(payload: RunwayTaskDetailResponse): string[] {
  if (!Array.isArray(payload.output)) {
    throw new Error("Runway video generation completed with malformed output URLs");
  }
  const outputUrls = normalizeTrimmedStringList(payload.output);
  if (!outputUrls.length) {
    throw new Error("Runway video generation completed without output URLs");
  }
  return outputUrls;
}

function resolveSourceUri(
  asset: RunwaySourceAsset | undefined,
  fallbackMimeType: string,
): string | undefined {
  if (!asset) {
    return undefined;
  }
  const url = normalizeOptionalString(asset.url);
  if (url) {
    return url;
  }
  if (!asset.buffer) {
    return undefined;
  }
  const mimeType = normalizeOptionalString(asset.mimeType) ?? fallbackMimeType;
  return `data:${mimeType};base64,${asset.buffer.toString("base64")}`;
}

function resolveDurationSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value)) {
    return 5;
  }
  return Math.max(2, Math.min(MAX_DURATION_SECONDS, value));
}

const RUNWAY_RATIO_SIZES = new Map([
  ["9:16", "720:1280"],
  ["16:9", "1280:720"],
  ["1:1", "960:960"],
  ["3:4", "832:1104"],
  ["4:3", "1104:832"],
  ["21:9", "1584:672"],
]);

function resolveRunwayRatio(req: VideoGenerationRequest): string {
  const hasImageInput = (req.inputImages?.length ?? 0) > 0;
  const requested =
    normalizeOptionalString(req.size) ||
    RUNWAY_RATIO_SIZES.get(normalizeOptionalString(req.aspectRatio) ?? "");
  if (requested) {
    if (!hasImageInput && requested !== "1280:720" && requested !== "720:1280") {
      throw new Error("Runway text-to-video currently supports only 16:9 or 9:16 output ratios.");
    }
    return requested;
  }
  return "1280:720";
}

function resolveEndpoint(
  req: VideoGenerationRequest,
): "/v1/text_to_video" | "/v1/image_to_video" | "/v1/video_to_video" {
  const imageCount = req.inputImages?.length ?? 0;
  const videoCount = req.inputVideos?.length ?? 0;
  if (imageCount > 0 && videoCount > 0) {
    throw new Error("Runway video generation does not support image and video inputs together.");
  }
  if (imageCount > 1 || videoCount > 1) {
    throw new Error("Runway video generation supports at most one input image or one input video.");
  }
  if (videoCount > 0) {
    return "/v1/video_to_video";
  }
  if (imageCount > 0) {
    return "/v1/image_to_video";
  }
  return "/v1/text_to_video";
}

function buildCreateBody(
  req: VideoGenerationRequest,
  endpoint: ReturnType<typeof resolveEndpoint>,
): Record<string, unknown> {
  const ratio = resolveRunwayRatio(req);
  const model = normalizeOptionalString(req.model) ?? DEFAULT_RUNWAY_MODEL;
  if (endpoint !== "/v1/video_to_video") {
    const imageToVideo = endpoint === "/v1/image_to_video";
    const models = imageToVideo ? IMAGE_MODELS : TEXT_ONLY_MODELS;
    const mode = imageToVideo ? "image-to-video" : "text-to-video";
    if (!models.has(model)) {
      throw new Error(
        `Runway ${mode} does not support model ${model}. Use one of: ${[...models].join(", ")}.`,
      );
    }
    if (imageToVideo && VEO_MODELS.has(model) && !VEO_IMAGE_SIZES.has(ratio)) {
      throw new Error(`Runway ${model} image-to-video supports only 16:9 or 9:16 output ratios.`);
    }
    let duration = resolveDurationSeconds(req.durationSeconds);
    if (VEO_MODELS.has(model)) {
      const requested = req.durationSeconds;
      const rounded =
        requested !== undefined && Number.isFinite(requested)
          ? Math.max(1, Math.round(requested))
          : undefined;
      if (model === "veo3") {
        if (rounded !== undefined && rounded !== 8) {
          throw new Error("Runway veo3 requires durationSeconds to be 8.");
        }
        duration = 8;
      } else {
        if (rounded !== undefined && rounded !== 4 && rounded !== 6 && rounded !== 8) {
          throw new Error(`Runway ${model} requires durationSeconds to be 4, 6, or 8.`);
        }
        duration = rounded ?? 4;
      }
    }
    const promptImage = imageToVideo
      ? resolveSourceUri(req.inputImages?.[0], "image/png")
      : undefined;
    if (imageToVideo && !promptImage) {
      throw new Error("Runway image-to-video input is missing image data.");
    }
    return {
      model,
      promptText: req.prompt,
      ...(imageToVideo ? { promptImage } : {}),
      ratio,
      duration,
    };
  }

  if (!VIDEO_MODELS.has(model)) {
    throw new Error("Runway video-to-video currently requires model gen4_aleph.");
  }
  const videoUri = resolveSourceUri(req.inputVideos?.[0], "video/mp4");
  if (!videoUri) {
    throw new Error("Runway video-to-video input is missing video data.");
  }
  return {
    model,
    promptText: req.prompt,
    videoUri,
    ratio,
  };
}

export function buildRunwayVideoGenerationProvider(): VideoGenerationProvider {
  return {
    id: "runway",
    label: "Runway",
    defaultModel: DEFAULT_RUNWAY_MODEL,
    models: ["gen4.5", "gen4_turbo", "gen4_aleph", "gen3a_turbo", "veo3.1", "veo3.1_fast", "veo3"],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "runway", ...ctx }),
    capabilities: {
      generate: {
        maxVideos: 1,
        maxDurationSeconds: MAX_DURATION_SECONDS,
        aspectRatios: RUNWAY_TEXT_ASPECT_RATIOS,
        supportsAspectRatio: true,
      },
      imageToVideo: {
        enabled: true,
        maxVideos: 1,
        maxInputImages: 1,
        maxDurationSeconds: MAX_DURATION_SECONDS,
        aspectRatios: RUNWAY_EDIT_ASPECT_RATIOS,
        supportsAspectRatio: true,
      },
      videoToVideo: {
        enabled: true,
        maxVideos: 1,
        maxInputVideos: 1,
        aspectRatios: RUNWAY_EDIT_ASPECT_RATIOS,
        supportsAspectRatio: true,
      },
    },
    async generateVideo(req): Promise<VideoGenerationResult> {
      const endpoint = resolveEndpoint(req);
      const requestBody = buildCreateBody(req, endpoint);
      const auth = await resolveApiKeyForProvider({
        provider: "runway",
        cfg: req.cfg,
        agentDir: req.agentDir,
        store: req.authStore,
      });
      if (!auth.apiKey) {
        throw new Error("Runway API key missing");
      }

      const fetchFn = fetch;
      const deadline = createProviderOperationDeadline({
        timeoutMs: req.timeoutMs,
        label: "Runway video generation",
      });
      const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
        resolveProviderHttpRequestConfig({
          baseUrl:
            normalizeOptionalString(req.cfg?.models?.providers?.runway?.baseUrl) ??
            DEFAULT_RUNWAY_BASE_URL,
          defaultBaseUrl: DEFAULT_RUNWAY_BASE_URL,
          defaultHeaders: {
            Authorization: `Bearer ${auth.apiKey}`,
            "Content-Type": "application/json",
            "X-Runway-Version": RUNWAY_API_VERSION,
          },
          provider: "runway",
          capability: "video",
          transport: "http",
        });
      const { response, release } = await postJsonRequest({
        url: `${baseUrl}${endpoint}`,
        headers,
        body: requestBody,
        timeoutMs: resolveProviderOperationTimeoutMs({
          deadline,
          defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        }),
        fetchFn,
        allowPrivateNetwork,
        dispatcherPolicy,
      });
      try {
        await assertOkOrThrowHttpError(response, "Runway video generation failed");
        const submitted = await readProviderJsonObjectResponse(
          response,
          "Runway video generation failed",
        );
        const taskId = normalizeOptionalString(submitted.id);
        if (!taskId) {
          throw new Error("Runway video generation response missing task id");
        }
        const completed = await pollProviderOperationJson<RunwayTaskDetailResponse>({
          url: `${baseUrl}/v1/tasks/${taskId}`,
          headers,
          deadline:
            deadline.deadlineAtMs === undefined
              ? createProviderOperationDeadline({
                  timeoutMs: DEFAULT_TIMEOUT_MS,
                  label: `Runway video generation task ${taskId}`,
                })
              : { ...deadline, label: `Runway video generation task ${taskId}` },
          defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
          fetchFn,
          allowPrivateNetwork,
          dispatcherPolicy,
          maxAttempts: MAX_POLL_ATTEMPTS,
          pollIntervalMs: POLL_INTERVAL_MS,
          requestFailedMessage: "Runway video status request failed",
          timeoutMessage: `Runway video generation task ${taskId} did not finish in time`,
          isComplete: (payload) => readRunwayTaskStatus(payload) === "SUCCEEDED",
          getFailureMessage: (payload) => {
            const status = readRunwayTaskStatus(payload);
            return status === "FAILED" || status === "CANCELLED"
              ? readRunwayFailureMessage(payload.failure) ||
                  `Runway video generation ${normalizeLowercaseStringOrEmpty(status)}`
              : undefined;
          },
        });
        const outputUrls = readRunwayOutputUrls(completed);
        const timeoutMs = createProviderOperationTimeoutResolver({
          deadline,
          defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        });
        const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
        const videos: GeneratedVideoAsset[] = [];
        for (const [index, url] of outputUrls.entries()) {
          videos.push(
            await downloadGeneratedVideoAsset({
              url,
              timeoutMs,
              defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
              fetchFn,
              provider: "runway",
              label: "Runway generated video download",
              requestFailedMessage: "Runway generated video download failed",
              index,
              maxBytes,
              validateBinaryResponse: true,
              metadata: { sourceUrl: url },
            }),
          );
        }
        return {
          videos,
          model: normalizeOptionalString(req.model) ?? DEFAULT_RUNWAY_MODEL,
          metadata: {
            taskId,
            status: normalizeOptionalString(completed.status),
            endpoint,
            outputUrls,
          },
        };
      } finally {
        await release();
      }
    },
  };
}

import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import {
  downloadGeneratedVideoAsset,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { extensionForMime, getFileExtension } from "openclaw/plugin-sdk/media-mime";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import { createProviderApiKeyAuthMethod } from "openclaw/plugin-sdk/provider-entry";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  pollProviderOperationJson,
  postJsonResponse,
  resolveProviderApiKeyHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeVideoGenerationDuration,
  type GeneratedVideoAsset,
  type VideoGenerationRequest,
  type VideoGenerationResult,
  type VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";

const DEFAULT_RUNWAY_BASE_URL = "https://api.dev.runwayml.com";
const DEFAULT_RUNWAY_MODEL = "gen4.5";
const RUNWAY_API_VERSION = "2024-11-06";
const DEFAULT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_POLL_ATTEMPTS = 120;
const MAX_DURATION_SECONDS = 10;
const MAX_DATA_URI_CHARS = 5 * 1024 * 1024;

type RunwayTaskDetailResponse = {
  status?: unknown;
  output?: unknown;
  failure?: unknown;
};

type RunwayUploadContext = {
  http: Awaited<ReturnType<typeof resolveProviderApiKeyHttpRequestConfig>>;
  timeoutMs: () => number;
  fetchFn: typeof fetch;
};

const VEO_31_MODELS = new Set(["veo3.1", "veo3.1_fast"]);
const VEO_MODELS = new Set([...VEO_31_MODELS, "veo3"]);
const VEO_31_DURATION_SECONDS = new Set([4, 6, 8]);
const TURBO_MODEL = "gen4_turbo";
const VIDEO_EDIT_MODEL = "aleph2";
const VEO_SIZES = new Set(["1280:720", "720:1280", "1080:1920", "1920:1080"]);
const RUNWAY_EDIT_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "3:4", "4:3", "21:9"] as const;

const GENERATE_CAPABILITIES = {
  maxVideos: 1,
  maxDurationSeconds: MAX_DURATION_SECONDS,
  aspectRatios: ["16:9", "9:16"],
  supportsAspectRatio: true,
} as const;
const ALEPH_CAPABILITIES = {
  videoToVideo: {
    enabled: true,
    supportsDuration: false,
    maxVideos: 1,
    maxInputVideos: 1,
    aspectRatios: [...RUNWAY_EDIT_ASPECT_RATIOS, "3:2", "2:3"],
    supportsAspectRatio: true,
  },
} as const;
function resolveVeoCapabilities(model: string) {
  const generate = {
    ...GENERATE_CAPABILITIES,
    maxDurationSeconds: Math.max(...VEO_31_DURATION_SECONDS),
    supportsAudio: VEO_31_MODELS.has(model),
    sizes: Array.from(VEO_SIZES, (size) => size.replace(":", "x")),
    supportsSize: true,
  };
  return {
    generate,
    imageToVideo: {
      ...generate,
      enabled: true,
      maxInputImages: 1,
      supportedImageRoles: ["first_frame"],
    },
  };
}
const GEN4_CAPABILITIES = {
  generate: GENERATE_CAPABILITIES,
  imageToVideo: {
    ...GENERATE_CAPABILITIES,
    enabled: true,
    maxInputImages: 1,
    supportedImageRoles: ["first_frame"],
    aspectRatios: RUNWAY_EDIT_ASPECT_RATIOS,
  },
};

function isRunwayTaskComplete(payload: RunwayTaskDetailResponse): boolean {
  const status = normalizeOptionalString(payload.status);
  switch (status) {
    case "PENDING":
    case "RUNNING":
    case "THROTTLED":
      return false;
    case "SUCCEEDED":
      return true;
    case "FAILED":
    case "CANCELLED":
      throw new Error(
        readRunwayFailureMessage(payload.failure) ||
          `Runway video generation ${normalizeLowercaseStringOrEmpty(status)}`,
      );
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

async function resolveSourceUri(
  asset: VideoGenerationSourceAsset | undefined,
  fallbackMimeType: string,
  upload: RunwayUploadContext,
): Promise<string | undefined> {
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
  const prefix = `data:${mimeType};base64,`;
  if (prefix.length + 4 * Math.ceil(asset.buffer.length / 3) <= MAX_DATA_URI_CHARS) {
    return prefix + asset.buffer.toString("base64");
  }
  const extension =
    extensionForMime(mimeType) ??
    getFileExtension(asset.fileName) ??
    extensionForMime(fallbackMimeType);
  const filename = `input${extension}`;
  const { baseUrl, headers, allowPrivateNetwork, dispatcherPolicy } = upload.http;
  const { uploadUrl, fields, runwayUri } = await postJsonResponse({
    url: `${baseUrl}/v1/uploads`,
    headers,
    allowPrivateNetwork,
    dispatcherPolicy,
    body: { filename, type: "ephemeral" },
    timeoutMs: upload.timeoutMs(),
    fetchFn: upload.fetchFn,
    objectResponse: true,
    errorLabel: "Runway upload creation failed",
  });
  if (
    typeof uploadUrl !== "string" ||
    typeof runwayUri !== "string" ||
    !runwayUri.startsWith("runway://") ||
    !isRecord(fields)
  ) {
    throw new Error("Runway returned an invalid upload response");
  }
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== "string") {
      throw new Error("Runway returned an invalid upload field");
    }
    form.append(name, value);
  }
  form.append("file", new Blob([bufferToBlobPart(asset.buffer)], { type: mimeType }), filename);
  const { response, release } = await fetchWithSsrFGuard({
    url: uploadUrl,
    init: { method: "POST", body: form },
    fetchImpl: upload.fetchFn,
    requireHttps: true,
    maxRedirects: 0,
    dispatcherPolicy:
      dispatcherPolicy?.mode === "explicit-proxy"
        ? { mode: "explicit-proxy", proxyUrl: dispatcherPolicy.proxyUrl }
        : {
            ...dispatcherPolicy,
            mode: dispatcherPolicy?.mode ?? "env-proxy",
            connect: undefined,
            pinnedHostname: undefined,
          },
    timeoutMs: upload.timeoutMs(),
  });
  try {
    if (!response.ok) {
      throw new Error(`Runway file upload failed (HTTP ${response.status})`);
    }
    return runwayUri;
  } finally {
    await release();
  }
}

const RUNWAY_RATIO_SIZES = new Map([
  ["9:16", "720:1280"],
  ["16:9", "1280:720"],
  ["1:1", "960:960"],
  ["3:4", "832:1104"],
  ["4:3", "1104:832"],
  ["21:9", "1584:672"],
]);

async function buildCreateBody(
  req: VideoGenerationRequest,
  endpoint: "/v1/text_to_video" | "/v1/image_to_video" | "/v1/video_to_video",
  upload: RunwayUploadContext,
): Promise<Record<string, unknown>> {
  const model = normalizeOptionalString(req.model) ?? DEFAULT_RUNWAY_MODEL;
  if (endpoint === "/v1/video_to_video") {
    if (model !== VIDEO_EDIT_MODEL) {
      throw new Error(`Runway video-to-video currently requires model ${VIDEO_EDIT_MODEL}.`);
    }
    const videoUri = await resolveSourceUri(req.inputVideos?.[0], "video/mp4", upload);
    if (!videoUri) {
      throw new Error("Runway video-to-video input is missing video data.");
    }
    return { model, promptText: req.prompt, videoUri, targetAspectRatio: req.aspectRatio };
  }
  const normalizedDuration = normalizeVideoGenerationDuration({
    durationSeconds: req.durationSeconds,
  });
  let duration =
    normalizedDuration === undefined || !Number.isSafeInteger(req.durationSeconds)
      ? 5
      : Math.max(2, Math.min(MAX_DURATION_SECONDS, normalizedDuration));
  if (model === "veo3") {
    if (normalizedDuration !== undefined && normalizedDuration !== 8) {
      throw new Error("Runway veo3 requires durationSeconds to be 8.");
    }
    duration = 8;
  } else if (VEO_MODELS.has(model)) {
    if (normalizedDuration !== undefined && !VEO_31_DURATION_SECONDS.has(normalizedDuration)) {
      throw new Error(`Runway ${model} requires durationSeconds to be 4, 6, or 8.`);
    }
    duration = normalizedDuration ?? 4;
  }
  const aspectRatio = normalizeOptionalString(req.aspectRatio) ?? "";
  let size = normalizeOptionalString(req.size)?.replace("x", ":");
  if (size && VEO_MODELS.has(model) && (aspectRatio === "16:9" || aspectRatio === "9:16")) {
    const [short, long] = size.split(":").toSorted((a, b) => Number(a) - Number(b));
    size = aspectRatio === "9:16" ? `${short}:${long}` : `${long}:${short}`;
  }
  const ratio = size || RUNWAY_RATIO_SIZES.get(aspectRatio) || "1280:720";
  const imageToVideo = endpoint === "/v1/image_to_video";
  if (VEO_MODELS.has(model)) {
    if (!VEO_SIZES.has(ratio)) {
      throw new Error(`Runway ${model} supports only 16:9 or 9:16 output ratios.`);
    }
  } else if (!imageToVideo && ratio !== "1280:720" && ratio !== "720:1280") {
    throw new Error("Runway text-to-video currently supports only 16:9 or 9:16 output ratios.");
  }
  const promptImage = imageToVideo
    ? await resolveSourceUri(req.inputImages?.[0], "image/png", upload)
    : undefined;
  if (imageToVideo && !promptImage) {
    throw new Error("Runway image-to-video input is missing image data.");
  }
  return {
    model,
    promptText: req.prompt,
    ...(imageToVideo ? { promptImage } : {}),
    ...(VEO_31_MODELS.has(model) && typeof req.audio === "boolean" ? { audio: req.audio } : {}),
    ratio,
    duration,
  };
}

export default definePluginEntry({
  id: "runway",
  name: "Runway Provider",
  description: "Bundled Runway video provider plugin",
  register(api) {
    api.registerProvider({
      id: "runway",
      label: "Runway",
      docsPath: "/providers/runway",
      envVars: ["RUNWAYML_API_SECRET", "RUNWAY_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: "runway",
          methodId: "api-key",
          label: "Runway API key",
          optionKey: "runwayApiKey",
          flagName: "--runway-api-key",
          envVar: "RUNWAYML_API_SECRET",
          promptMessage: "Enter Runway API key",
          wizard: {
            choiceId: "runway-api-key",
            choiceLabel: "Runway API key",
            groupId: "runway",
            groupLabel: "Runway",
            groupHint: "API key",
            onboardingScopes: ["image-generation"],
          },
        }),
      ],
    });
    api.registerVideoGenerationProvider({
      id: "runway",
      label: "Runway",
      defaultModel: DEFAULT_RUNWAY_MODEL,
      models: [DEFAULT_RUNWAY_MODEL, TURBO_MODEL, ...VEO_MODELS, VIDEO_EDIT_MODEL],
      isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "runway", ...ctx }),
      catalogByModel: {
        [DEFAULT_RUNWAY_MODEL]: {
          modes: ["generate", "imageToVideo"],
          capabilities: GEN4_CAPABILITIES,
        },
        [TURBO_MODEL]: {
          modes: ["imageToVideo"],
          capabilities: { imageToVideo: GEN4_CAPABILITIES.imageToVideo },
        },
        [VIDEO_EDIT_MODEL]: { modes: ["videoToVideo"], capabilities: ALEPH_CAPABILITIES },
        ...Object.fromEntries(
          Array.from(VEO_MODELS, (model) => [
            model,
            {
              modes: ["generate", "imageToVideo"] as const,
              capabilities: resolveVeoCapabilities(model),
            },
          ]),
        ),
      },
      resolveModelCapabilities: ({ model }) =>
        VEO_MODELS.has(model) ? resolveVeoCapabilities(model) : undefined,
      capabilities: { ...GEN4_CAPABILITIES, ...ALEPH_CAPABILITIES },
      async generateVideo(req): Promise<VideoGenerationResult> {
        const fetchFn = fetch;
        const imageCount = req.inputImages?.length ?? 0;
        const videoCount = req.inputVideos?.length ?? 0;
        if (imageCount > 0 && videoCount > 0) {
          throw new Error(
            "Runway video generation does not support image and video inputs together.",
          );
        }
        if (imageCount > 1 || videoCount > 1) {
          throw new Error(
            "Runway video generation supports at most one input image or one input video.",
          );
        }
        const endpoint =
          videoCount > 0
            ? "/v1/video_to_video"
            : imageCount > 0
              ? "/v1/image_to_video"
              : "/v1/text_to_video";
        const http = await resolveProviderApiKeyHttpRequestConfig({
          req,
          missingApiKeyMessage: "Runway API key missing",
          baseUrl: req.cfg?.models?.providers?.runway?.baseUrl,
          defaultBaseUrl: DEFAULT_RUNWAY_BASE_URL,
          request: sanitizeConfiguredModelProviderRequest(
            req.cfg?.models?.providers?.runway?.request,
          ),
          defaultHeaders: {
            "X-Runway-Version": RUNWAY_API_VERSION,
          },
          provider: "runway",
          capability: "video",
        });
        const deadline = createProviderOperationDeadline({
          timeoutMs: req.timeoutMs,
          label: "Runway video generation",
        });
        const timeoutMs = createProviderOperationTimeoutResolver({
          deadline,
          defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        });
        const requestBody = await buildCreateBody(req, endpoint, { http, timeoutMs, fetchFn });
        const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } = http;
        const submitted = await postJsonResponse({
          url: `${baseUrl}${endpoint}`,
          headers,
          body: requestBody,
          timeoutMs: timeoutMs(),
          fetchFn,
          allowPrivateNetwork,
          dispatcherPolicy,
          errorLabel: "Runway video generation failed",
          objectResponse: true,
        });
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
          ssrfPolicy: { allowPrivateNetwork },
          dispatcherPolicy,
          maxAttempts: MAX_POLL_ATTEMPTS,
          pollIntervalMs: POLL_INTERVAL_MS,
          requestFailedMessage: "Runway video status request failed",
          timeoutMessage: `Runway video generation task ${taskId} did not finish in time`,
          isComplete: isRunwayTaskComplete,
        });
        if (!Array.isArray(completed.output)) {
          throw new Error("Runway video generation completed with malformed output URLs");
        }
        const outputUrls = normalizeTrimmedStringList(completed.output);
        if (!outputUrls.length) {
          throw new Error("Runway video generation completed without output URLs");
        }

        const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
        const videos: GeneratedVideoAsset[] = [];
        const downloadLabel = `Runway generated video download for task ${taskId}`;
        for (const [index, url] of outputUrls.entries()) {
          videos.push(
            await downloadGeneratedVideoAsset({
              url,
              timeoutMs,
              defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
              fetchFn,
              provider: "runway",
              label: downloadLabel,
              requestFailedMessage: `${downloadLabel} failed`,
              index,
              maxBytes,
              validateBinaryResponse: true,
              metadata: { sourceUrl: url },
              dispatcherPolicy,
            }).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              if (
                (error instanceof Error && error.name === "TimeoutError") ||
                message.startsWith(downloadLabel) ||
                message.startsWith(deadline.label)
              ) {
                throw error;
              }
              const failure = error instanceof Error ? error : new Error(message, { cause: error });
              Object.defineProperty(failure, "message", {
                value: `${downloadLabel}: ${message}; retrieve this task through the Runway API, then download its output.`,
              });
              throw failure;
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
            ...(req.size &&
            typeof requestBody.ratio === "string" &&
            requestBody.ratio !== req.size.replace("x", ":")
              ? { normalizedSize: requestBody.ratio.replace(":", "x") }
              : {}),
            ...(req.durationSeconds !== undefined &&
            typeof requestBody.duration === "number" &&
            requestBody.duration !== req.durationSeconds
              ? {
                  requestedDurationSeconds: req.durationSeconds,
                  normalizedDurationSeconds: requestBody.duration,
                }
              : {}),
          },
        };
      },
    });
  },
});

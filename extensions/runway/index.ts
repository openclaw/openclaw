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
const TEXT_ONLY_MODELS = new Set(["gen4.5", ...VEO_MODELS]);
const IMAGE_MODELS = new Set(["gen4.5", "gen4_turbo", "gen3a_turbo", ...VEO_MODELS]);
const VIDEO_MODELS = new Set(["gen4_aleph"]);
const VEO_SIZES = new Set(["1280:720", "720:1280", "1080:1920", "1920:1080"]);
const RUNWAY_EDIT_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "3:4", "4:3", "21:9"] as const;

const GENERATE_CAPABILITIES = {
  maxVideos: 1,
  maxDurationSeconds: MAX_DURATION_SECONDS,
  aspectRatios: ["16:9", "9:16"],
  supportsAspectRatio: true,
} as const;
function resolveVeoCapabilities(model: string) {
  const generate = {
    ...GENERATE_CAPABILITIES,
    maxDurationSeconds: Math.max(...VEO_31_DURATION_SECONDS),
    supportsAudio: VEO_31_MODELS.has(model),
    sizes: Array.from(VEO_SIZES, (size) => size.replace(":", "x")),
    supportsSize: true,
  };
  return { generate, imageToVideo: { ...generate, enabled: true, maxInputImages: 1 } };
}

const IMAGE_CAPABILITIES = {
  ...GENERATE_CAPABILITIES,
  enabled: true,
  maxInputImages: 1,
  aspectRatios: RUNWAY_EDIT_ASPECT_RATIOS,
};
const VIDEO_EDIT_CAPABILITIES = {
  enabled: true,
  maxVideos: 1,
  maxInputVideos: 1,
  aspectRatios: RUNWAY_EDIT_ASPECT_RATIOS,
  supportsAspectRatio: true,
} as const;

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
  if (endpoint !== "/v1/video_to_video") {
    const imageToVideo = endpoint === "/v1/image_to_video";
    const models = imageToVideo ? IMAGE_MODELS : TEXT_ONLY_MODELS;
    const mode = imageToVideo ? "image-to-video" : "text-to-video";
    if (!models.has(model)) {
      throw new Error(
        `Runway ${mode} does not support model ${model}. Use one of: ${[...models].join(", ")}.`,
      );
    }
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
      ratio,
      duration,
      ...(VEO_31_MODELS.has(model) && typeof req.audio === "boolean" ? { audio: req.audio } : {}),
    };
  }

  if (!VIDEO_MODELS.has(model)) {
    throw new Error("Runway video-to-video currently requires model gen4_aleph.");
  }
  const videoUri = await resolveSourceUri(req.inputVideos?.[0], "video/mp4", upload);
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
      models: [
        "gen4.5",
        "gen4_turbo",
        "gen4_aleph",
        "gen3a_turbo",
        "veo3.1",
        "veo3.1_fast",
        "veo3",
      ],
      isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "runway", ...ctx }),
      catalogByModel: {
        [DEFAULT_RUNWAY_MODEL]: {
          modes: ["generate", "imageToVideo"],
          capabilities: { generate: GENERATE_CAPABILITIES, imageToVideo: IMAGE_CAPABILITIES },
        },
        gen4_turbo: { modes: ["imageToVideo"], capabilities: { imageToVideo: IMAGE_CAPABILITIES } },
        gen3a_turbo: {
          modes: ["imageToVideo"],
          capabilities: { imageToVideo: IMAGE_CAPABILITIES },
        },
        gen4_aleph: {
          modes: ["videoToVideo"],
          capabilities: { videoToVideo: VIDEO_EDIT_CAPABILITIES },
        },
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
      resolveModelCapabilities: ({ model, inputImageRoles }) =>
        inputImageRoles?.some((role) => role?.trim() && role.trim().toLowerCase() !== "first_frame")
          ? { imageToVideo: { enabled: false } }
          : VEO_MODELS.has(model)
            ? resolveVeoCapabilities(model)
            : undefined,
      capabilities: {
        generate: GENERATE_CAPABILITIES,
        imageToVideo: IMAGE_CAPABILITIES,
        videoToVideo: VIDEO_EDIT_CAPABILITIES,
      },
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
              dispatcherPolicy,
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

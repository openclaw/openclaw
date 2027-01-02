import crypto from "node:crypto";
import {
  buildGeneratedVideoTaskRecoveryError,
  downloadGeneratedVideoAsset,
  resolveGeneratedMediaMaxBytes,
} from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  pollProviderOperationJson,
  postJsonResponse,
  resolveProviderApiKeyHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  GeneratedVideoAsset,
  VideoGenerationCatalogModelEntry,
  VideoGenerationModeCapabilities,
  VideoGenerationProvider,
  VideoGenerationProviderCapabilities,
  VideoGenerationRequest,
  VideoGenerationSourceAsset,
} from "openclaw/plugin-sdk/video-generation";

export const ORVADO_DEFAULT_BASE_URL = "https://orvado.dev/v1";
export const ORVADO_DEFAULT_VIDEO_MODEL = "kling-4.0";

const DEFAULT_TIMEOUT_MS = 600_000;
const POLL_INTERVAL_MS = 5_000;

const STANDARD_ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
const KLING_ASPECT_RATIOS = ["16:9", "9:16", "1:1", "21:9"] as const;
const RUNWAY_TEXT_ASPECT_RATIOS = ["16:9", "9:16"] as const;

type OrvadoVideoImageRole = "first_frame" | "last_frame" | "reference_image";

type OrvadoVideoModelSpec = {
  durations?: readonly number[];
  resolutions?: readonly ("480P" | "720P" | "1080P" | "4K")[];
  textAspectRatios?: readonly string[];
  imageAspectRatios?: readonly string[];
  supportsAudio: boolean;
  supportsGenerate: boolean;
  imageRoles: readonly OrvadoVideoImageRole[];
  maxInputImages: number;
  supportsVideoRef: boolean;
  supportsAudioRef: boolean;
};

function range(min: number, max: number): readonly number[] {
  return Array.from({ length: max - min + 1 }, (_, index) => min + index);
}

const KLING_40_SPEC: OrvadoVideoModelSpec = {
  durations: range(3, 30),
  resolutions: ["720P", "1080P"],
  textAspectRatios: KLING_ASPECT_RATIOS,
  imageAspectRatios: KLING_ASPECT_RATIOS,
  supportsAudio: false,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame"],
  maxInputImages: 2,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const KLING_40_FLASH_SPEC: OrvadoVideoModelSpec = {
  durations: range(3, 20),
  resolutions: ["720P"],
  textAspectRatios: KLING_ASPECT_RATIOS,
  supportsAudio: false,
  supportsGenerate: true,
  imageRoles: [],
  maxInputImages: 0,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const KLING_45_SPEC: OrvadoVideoModelSpec = {
  durations: range(3, 15),
  resolutions: ["480P"],
  textAspectRatios: KLING_ASPECT_RATIOS,
  imageAspectRatios: KLING_ASPECT_RATIOS,
  supportsAudio: false,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame"],
  maxInputImages: 2,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const SEEDANCE_26_SPEC: OrvadoVideoModelSpec = {
  durations: range(4, 30),
  resolutions: ["720P", "1080P", "4K"],
  textAspectRatios: STANDARD_ASPECT_RATIOS,
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: true,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame", "reference_image"],
  maxInputImages: 4,
  supportsVideoRef: true,
  supportsAudioRef: true,
};

const SEEDANCE_26_FLASH_SPEC: OrvadoVideoModelSpec = {
  ...SEEDANCE_26_SPEC,
  resolutions: ["720P", "1080P"],
};

const SEEDANCE_25_SPEC: OrvadoVideoModelSpec = {
  durations: range(4, 30),
  resolutions: ["480P", "720P", "1080P"],
  textAspectRatios: STANDARD_ASPECT_RATIOS,
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: true,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame"],
  maxInputImages: 2,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const SEEDANCE_20_SPEC: OrvadoVideoModelSpec = {
  durations: range(5, 15),
  resolutions: ["480P", "720P", "1080P", "4K"],
  textAspectRatios: STANDARD_ASPECT_RATIOS,
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: true,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame"],
  maxInputImages: 2,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const SEEDANCE_20_FAST_SPEC: OrvadoVideoModelSpec = {
  durations: range(4, 15),
  resolutions: ["480P", "720P"],
  textAspectRatios: STANDARD_ASPECT_RATIOS,
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: true,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame"],
  maxInputImages: 2,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const MAGI_2_SPEC: OrvadoVideoModelSpec = {
  durations: range(4, 30),
  resolutions: ["1080P"],
  textAspectRatios: STANDARD_ASPECT_RATIOS,
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: true,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame", "reference_image"],
  maxInputImages: 4,
  supportsVideoRef: true,
  supportsAudioRef: false,
};

const RUNWAY_45_SPEC: OrvadoVideoModelSpec = {
  durations: [5, 10],
  resolutions: ["720P"],
  textAspectRatios: RUNWAY_TEXT_ASPECT_RATIOS,
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: false,
  supportsGenerate: true,
  imageRoles: ["first_frame"],
  maxInputImages: 1,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const RUNWAY_4_TURBO_SPEC: OrvadoVideoModelSpec = {
  durations: range(2, 10),
  resolutions: ["720P"],
  imageAspectRatios: STANDARD_ASPECT_RATIOS,
  supportsAudio: false,
  supportsGenerate: false,
  imageRoles: ["first_frame"],
  maxInputImages: 1,
  supportsVideoRef: false,
  supportsAudioRef: false,
};

const GENERIC_VIDEO_SPEC: OrvadoVideoModelSpec = {
  supportsAudio: true,
  supportsGenerate: true,
  imageRoles: ["first_frame", "last_frame", "reference_image"],
  maxInputImages: 4,
  supportsVideoRef: true,
  supportsAudioRef: true,
};

const ORVADO_VIDEO_MODEL_SPECS: Readonly<Record<string, OrvadoVideoModelSpec>> = {
  "kling-4.0": KLING_40_SPEC,
  "kling-4.0-flash": KLING_40_FLASH_SPEC,
  "kling-4.5-preview": KLING_45_SPEC,
  "kling-4.5-multi": KLING_45_SPEC,
  "seedance-2.6": SEEDANCE_26_SPEC,
  "seedance-2.6-flash": SEEDANCE_26_FLASH_SPEC,
  "seedance-2.5": SEEDANCE_25_SPEC,
  "seedance-2.0": SEEDANCE_20_SPEC,
  "seedance-2.0-fast": SEEDANCE_20_FAST_SPEC,
  "seedance-2.0-mini": SEEDANCE_20_FAST_SPEC,
  "dreamina-seedance-2-6-261215": SEEDANCE_26_SPEC,
  "dreamina-seedance-2-5-260628": SEEDANCE_25_SPEC,
  "dreamina-seedance-2-0-260128": SEEDANCE_20_SPEC,
  "dreamina-seedance-2-0-fast-260128": SEEDANCE_20_FAST_SPEC,
  "dreamina-seedance-2-0-mini-260615": SEEDANCE_20_FAST_SPEC,
  "magi-2": MAGI_2_SPEC,
  "runway-gen-4.5": RUNWAY_45_SPEC,
  "runway-gen-4-turbo": RUNWAY_4_TURBO_SPEC,
};

const ORVADO_VIDEO_MODEL_SPEC_MAP = new Map<string, OrvadoVideoModelSpec>(
  Object.entries(ORVADO_VIDEO_MODEL_SPECS),
);

function findOrvadoVideoSpec(model: string): OrvadoVideoModelSpec {
  return ORVADO_VIDEO_MODEL_SPEC_MAP.get(model) ?? GENERIC_VIDEO_SPEC;
}

function buildModeCapabilities(
  spec: OrvadoVideoModelSpec,
  aspectRatios?: readonly string[],
): VideoGenerationModeCapabilities {
  return {
    maxVideos: 1,
    maxDurationSeconds: spec.durations ? Math.max(...spec.durations) : undefined,
    supportedDurationSeconds: spec.durations ?? [],
    aspectRatios: aspectRatios ?? [],
    resolutions: spec.resolutions ?? [],
    supportsDuration: spec.durations === undefined || spec.durations.length > 0,
    supportsAspectRatio: aspectRatios === undefined || aspectRatios.length > 0,
    supportsResolution: spec.resolutions === undefined || spec.resolutions.length > 0,
    supportsAudio: spec.supportsAudio,
    supportsSize: false,
    supportsWatermark: false,
    maxInputAudios: spec.supportsAudioRef ? 1 : 0,
    providerOptions: {},
  };
}

function buildVideoCapabilities(spec: OrvadoVideoModelSpec): VideoGenerationProviderCapabilities {
  const imageEnabled = spec.maxInputImages > 0;
  const videoEnabled = spec.supportsVideoRef;
  return {
    generate: spec.supportsGenerate
      ? buildModeCapabilities(spec, spec.textAspectRatios)
      : { maxVideos: 1, supportsDuration: false, supportsResolution: false },
    imageToVideo: imageEnabled
      ? {
          ...buildModeCapabilities(spec, spec.imageAspectRatios),
          enabled: true,
          maxInputImages: spec.maxInputImages,
          supportedImageRoles: [...spec.imageRoles],
        }
      : { enabled: false },
    videoToVideo: videoEnabled
      ? {
          ...buildModeCapabilities(spec, spec.imageAspectRatios),
          enabled: true,
          maxInputVideos: 1,
        }
      : { enabled: false },
  };
}

function buildModelModes(
  spec: OrvadoVideoModelSpec,
): Array<"generate" | "imageToVideo" | "videoToVideo"> {
  const modes: Array<"generate" | "imageToVideo" | "videoToVideo"> = [];
  if (spec.supportsGenerate) {
    modes.push("generate");
  }
  if (spec.maxInputImages > 0) {
    modes.push("imageToVideo");
  }
  if (spec.supportsVideoRef) {
    modes.push("videoToVideo");
  }
  return modes;
}

function requireHttpsUrl(asset: VideoGenerationSourceAsset, label: string): string {
  const raw = normalizeOptionalString(asset.url);
  if (!raw) {
    throw new Error(
      `Orvado ${label} requires a public https:// URL (local buffers are not supported).`,
    );
  }
  const parsed = URL.parse(raw);
  if (!parsed || parsed.protocol !== "https:") {
    throw new Error(`Orvado ${label} requires a public https:// URL.`);
  }
  return parsed.href;
}

function normalizeImageRole(
  role: string | undefined,
  index: number,
  spec: OrvadoVideoModelSpec,
  model: string,
): OrvadoVideoImageRole {
  const normalized = normalizeOptionalString(role);
  const resolved: string =
    normalized ?? (index === 0 ? "first_frame" : index === 1 ? "last_frame" : "reference_image");
  if (resolved !== "first_frame" && resolved !== "last_frame" && resolved !== "reference_image") {
    throw new Error(
      `Orvado ${model} does not support input image role "${resolved}". Supported roles: ${spec.imageRoles.join(", ")}.`,
    );
  }
  if (!spec.imageRoles.includes(resolved)) {
    throw new Error(
      `Orvado ${model} does not support input image role "${resolved}". Supported roles: ${spec.imageRoles.join(", ")}.`,
    );
  }
  return resolved;
}

function resolveDurationSeconds(
  requested: number | undefined,
  spec: OrvadoVideoModelSpec,
): number | undefined {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return undefined;
  }
  const rounded = Math.round(requested);
  if (!spec.durations?.length) {
    return rounded;
  }
  return spec.durations.reduce((best, candidate) =>
    Math.abs(candidate - rounded) < Math.abs(best - rounded) ? candidate : best,
  );
}

function resolveResolution(
  requested: string | undefined,
  spec: OrvadoVideoModelSpec,
): string | undefined {
  const normalized = normalizeOptionalString(requested)?.toUpperCase();
  if (!normalized) {
    return undefined;
  }
  if (!spec.resolutions?.length) {
    return normalized.toLowerCase();
  }
  const matched = spec.resolutions.find((value) => value === normalized);
  if (!matched) {
    throw new Error(
      `Orvado video resolution "${requested}" is not supported for this model. Supported resolutions: ${spec.resolutions.join(", ")}.`,
    );
  }
  return matched.toLowerCase();
}

function resolveAspectRatio(
  requested: string | undefined,
  allowed?: readonly string[],
): string | undefined {
  const normalized = normalizeOptionalString(requested);
  if (!normalized) {
    return undefined;
  }
  if (!allowed?.length) {
    return normalized;
  }
  if (!allowed.includes(normalized)) {
    throw new Error(
      `Orvado video aspect ratio "${normalized}" is not supported for this model. Supported aspect ratios: ${allowed.join(", ")}.`,
    );
  }
  return normalized;
}

function buildRequestBody(
  req: VideoGenerationRequest,
  model: string,
  spec: OrvadoVideoModelSpec,
): Record<string, unknown> {
  const inputImages = req.inputImages ?? [];
  const inputVideos = req.inputVideos ?? [];
  const inputAudios = req.inputAudios ?? [];

  if (!req.prompt.trim()) {
    throw new Error("Orvado video generation requires a non-empty prompt.");
  }
  if (inputImages.length > 0 && inputVideos.length > 0) {
    throw new Error("Orvado video generation cannot combine input images and input videos.");
  }
  if (inputImages.length > spec.maxInputImages) {
    throw new Error(
      spec.maxInputImages === 0
        ? `Orvado ${model} does not support input images.`
        : `Orvado ${model} supports at most ${spec.maxInputImages} input image${spec.maxInputImages === 1 ? "" : "s"}.`,
    );
  }
  if (!spec.supportsGenerate && inputImages.length === 0) {
    throw new Error(`Orvado ${model} requires a first_frame input image.`);
  }
  if (inputVideos.length > (spec.supportsVideoRef ? 1 : 0)) {
    throw new Error(
      spec.supportsVideoRef
        ? `Orvado ${model} supports at most one input video.`
        : `Orvado ${model} does not support video reference inputs.`,
    );
  }
  if (inputAudios.length > (spec.supportsAudioRef ? 1 : 0)) {
    throw new Error(
      spec.supportsAudioRef
        ? `Orvado ${model} supports at most one input audio reference.`
        : `Orvado ${model} does not support audio reference inputs.`,
    );
  }

  const content: Array<Record<string, unknown>> = [];
  for (const [index, image] of inputImages.entries()) {
    const role = normalizeImageRole(image.role, index, spec, model);
    const url = requireHttpsUrl(image, "image-to-video input");
    content.push({
      type: "image_url",
      image_url: { url },
      role,
    });
  }
  for (const video of inputVideos) {
    const url = requireHttpsUrl(video, "video reference input");
    content.push({
      type: "video_url",
      video_url: { url },
      role: "reference_video",
    });
  }
  for (const audio of inputAudios) {
    const url = requireHttpsUrl(audio, "audio reference input");
    content.push({
      type: "audio_url",
      audio_url: { url },
      role: "reference_audio",
    });
  }

  const duration = resolveDurationSeconds(req.durationSeconds, spec);
  const resolution = resolveResolution(req.resolution, spec);
  const aspectRatios =
    inputImages.length > 0 || inputVideos.length > 0
      ? spec.imageAspectRatios
      : spec.textAspectRatios;
  const aspectRatio = resolveAspectRatio(req.aspectRatio, aspectRatios);

  const body: Record<string, unknown> = {
    model,
    prompt: req.prompt,
  };
  if (duration !== undefined) {
    body.duration = duration;
  }
  if (resolution !== undefined) {
    body.resolution = resolution;
  }
  if (aspectRatio !== undefined) {
    body.aspect_ratio = aspectRatio;
  }
  if (spec.supportsAudio && typeof req.audio === "boolean") {
    body.generate_audio = req.audio;
  }
  if (content.length > 0) {
    body.content = content;
  }
  return body;
}

function readTaskStatus(payload: Record<string, unknown>, taskId: string): string {
  const status = normalizeOptionalString(payload.status);
  if (!status) {
    throw new Error("Orvado video status response missing status.");
  }
  switch (status) {
    case "queued":
    case "running":
    case "completed":
      return status;
    case "failed":
    case "cancelled": {
      const errorRecord = isRecord(payload.error) ? payload.error : undefined;
      const code = normalizeOptionalString(errorRecord?.code);
      const message =
        normalizeOptionalString(errorRecord?.message) ?? `task ended with status "${status}"`;
      throw new Error(`Orvado video generation failed${code ? ` (${code})` : ""}: ${message}`);
    }
    case "submission_unknown":
    case "reconciliation_required": {
      const errorRecord = isRecord(payload.error) ? payload.error : undefined;
      const code = normalizeOptionalString(errorRecord?.code);
      const message =
        normalizeOptionalString(errorRecord?.message) ?? `task ended with status "${status}"`;
      throw buildGeneratedVideoTaskRecoveryError({
        error: new Error(`Orvado video generation failed${code ? ` (${code})` : ""}: ${message}`),
        provider: "orvado",
        taskId,
        guidance: `orvado video task ${taskId} ended with status "${status}". Look up this task ID through the orvado API before generating another video to avoid duplicate work.`,
      });
    }
    default:
      throw new Error(`Orvado video status response has unknown status: ${status}`);
  }
}

function extractVideoUrls(payload: Record<string, unknown>): string[] {
  const result = isRecord(payload.result) ? payload.result : undefined;
  const videos = Array.isArray(result?.videos) ? result.videos : [];
  const urls: string[] = [];
  for (const entry of videos) {
    if (!isRecord(entry)) {
      throw new Error("Orvado video generation returned a malformed video entry.");
    }
    const url = normalizeOptionalString(entry.url);
    if (!url) {
      throw new Error("Orvado video generation returned a video entry without a URL.");
    }
    urls.push(url);
  }
  if (urls.length === 0) {
    throw new Error("Orvado video generation completed without output video URLs.");
  }
  return urls;
}

export function buildOrvadoVideoGenerationProvider(): VideoGenerationProvider {
  const models = Object.keys(ORVADO_VIDEO_MODEL_SPECS);
  const catalogByModel: Record<string, VideoGenerationCatalogModelEntry> = Object.fromEntries(
    models.map((model) => {
      const spec = findOrvadoVideoSpec(model);
      return [
        model,
        {
          modes: buildModelModes(spec),
          capabilities: buildVideoCapabilities(spec),
        },
      ];
    }),
  );

  return {
    id: "orvado",
    label: "Orvado",
    defaultModel: ORVADO_DEFAULT_VIDEO_MODEL,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    models,
    catalogByModel,
    capabilities: buildVideoCapabilities(findOrvadoVideoSpec(ORVADO_DEFAULT_VIDEO_MODEL)),
    resolveModelCapabilities: ({ model }) => buildVideoCapabilities(findOrvadoVideoSpec(model)),
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "orvado", ...ctx }),
    async generateVideo(req) {
      const model = normalizeOptionalString(req.model) ?? ORVADO_DEFAULT_VIDEO_MODEL;
      const spec = findOrvadoVideoSpec(model);
      const body = buildRequestBody(req, model, spec);

      const providerConfig = req.cfg.models?.providers?.orvado;
      const { baseUrl, headers, allowPrivateNetwork, dispatcherPolicy } =
        await resolveProviderApiKeyHttpRequestConfig({
          req,
          missingApiKeyMessage: "Orvado API key missing",
          baseUrl: normalizeOptionalString(providerConfig?.baseUrl) ?? ORVADO_DEFAULT_BASE_URL,
          defaultBaseUrl: ORVADO_DEFAULT_BASE_URL,
          provider: "orvado",
          capability: "video",
          request: sanitizeConfiguredModelProviderRequest(providerConfig?.request),
        });

      const deadline = createProviderOperationDeadline({
        timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        label: "Orvado video generation",
      });
      const timeoutMs = createProviderOperationTimeoutResolver({
        deadline,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      });

      const normalizedBaseUrl = baseUrl.replace(/\/+$/u, "");
      const submitHeaders = new Headers(headers);
      submitHeaders.set("Idempotency-Key", `openclaw-${crypto.randomUUID()}`);

      const submitted = await postJsonResponse({
        url: `${normalizedBaseUrl}/async/videos`,
        headers: submitHeaders,
        body,
        timeoutMs: timeoutMs(),
        fetchFn: fetch,
        allowPrivateNetwork,
        dispatcherPolicy,
        errorLabel: "Orvado video generation failed",
        responseLabel: "Orvado video submit response",
        errorOptions: { bodyTimeoutMs: timeoutMs, requestHeaders: submitHeaders },
        readOptions: { timeoutMs },
        objectResponse: true,
      });

      const taskId = normalizeOptionalString(submitted.id);
      if (!taskId) {
        throw new Error("Orvado video generation response missing task id.");
      }

      deadline.label = `Orvado video generation task ${taskId}`;
      const completed =
        readTaskStatus(submitted, taskId) === "completed"
          ? submitted
          : await pollProviderOperationJson<Record<string, unknown>>({
              url: `${normalizedBaseUrl}/async/videos/${encodeURIComponent(taskId)}`,
              headers,
              deadline,
              defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
              fetchFn: fetch,
              allowPrivateNetwork,
              dispatcherPolicy,
              maxAttempts: Math.max(
                1,
                Math.ceil((req.timeoutMs ?? DEFAULT_TIMEOUT_MS) / POLL_INTERVAL_MS),
              ),
              pollIntervalMs: POLL_INTERVAL_MS,
              requestFailedMessage: "Orvado video status request failed",
              timeoutMessage: `Orvado video generation task ${taskId} did not finish in time`,
              isComplete: (payload) => readTaskStatus(payload, taskId) === "completed",
            });

      let outputUrls: string[];
      try {
        outputUrls = extractVideoUrls(completed);
      } catch (error) {
        throw buildGeneratedVideoTaskRecoveryError({
          error,
          provider: "orvado",
          taskId,
        });
      }
      const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
      const videos: GeneratedVideoAsset[] = [];
      for (const [index, url] of outputUrls.entries()) {
        videos.push(
          await downloadGeneratedVideoAsset({
            url,
            timeoutMs,
            defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
            fetchFn: fetch,
            provider: "orvado",
            taskId,
            label: "Orvado generated video download",
            requestFailedMessage: "Orvado generated video download failed",
            index,
            maxBytes,
            validateBinaryResponse: true,
            metadata: { sourceUrl: url },
          }),
        );
      }

      return {
        videos,
        model: normalizeOptionalString(completed.model) ?? model,
        metadata: {
          taskId,
          outputUrls,
          ...(normalizeOptionalString(completed.billing_status)
            ? { billingStatus: normalizeOptionalString(completed.billing_status) }
            : {}),
        },
      };
    },
  };
}

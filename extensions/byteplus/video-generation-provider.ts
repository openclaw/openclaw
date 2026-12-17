import { resolveImageSourceUrl } from "openclaw/plugin-sdk/image-generation";
import { runAsyncJsonVideoGeneration } from "openclaw/plugin-sdk/media-generation-runtime";
import { isProviderApiKeyConfiguredAsync } from "openclaw/plugin-sdk/provider-auth";
import {
  asSafeIntegerInRange,
  isRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { VideoGenerationProvider } from "openclaw/plugin-sdk/video-generation";
import { BYTEPLUS_BASE_URL } from "./models.js";

const DEFAULT_BYTEPLUS_VIDEO_MODEL = "seedance-1-0-pro-250528";
const DEFAULT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_POLL_ATTEMPTS = 120;
const BYTEPLUS_SEED_MAX = 2_147_483_647;
const BYTEPLUS_MIN_DURATION_SECONDS = 2;
const BYTEPLUS_MAX_DURATION_SECONDS = 12;

type BytePlusTaskResponse = {
  id?: unknown;
  model?: unknown;
  status?: unknown;
  error?: unknown;
  content?: unknown;
  duration?: unknown;
  ratio?: unknown;
  resolution?: unknown;
};

function isBytePlusTaskComplete(payload: BytePlusTaskResponse): boolean {
  const status = normalizeOptionalString(payload.status);
  switch (status) {
    case "running":
    case "queued":
      return false;
    case "succeeded":
      return true;
    case "failed":
    case "cancelled":
      throw new Error(
        readBytePlusErrorMessage(payload.error) || "BytePlus video generation failed",
      );
    case undefined:
      throw new Error("BytePlus video status response missing task status");
    default:
      throw new Error(`BytePlus video status response returned unknown task status: ${status}`);
  }
}

function readBytePlusErrorMessage(error: unknown): string | undefined {
  return isRecord(error) ? normalizeOptionalString(error.message) : undefined;
}

export function buildBytePlusVideoGenerationProvider(): VideoGenerationProvider {
  const generateCapabilities = {
    maxVideos: 1,
    maxDurationSeconds: 12,
    supportsAspectRatio: true,
    supportsResolution: true,
    supportsAudio: true,
    supportsWatermark: true,
  };
  const { maxVideos, ...imageToVideoCapabilities } = generateCapabilities;
  return {
    id: "byteplus",
    label: "BytePlus",
    defaultModel: DEFAULT_BYTEPLUS_VIDEO_MODEL,
    models: [DEFAULT_BYTEPLUS_VIDEO_MODEL, "seedance-1-5-pro-251215"],
    isConfiguredAsync: (ctx) => isProviderApiKeyConfiguredAsync({ provider: "byteplus", ...ctx }),
    capabilities: {
      providerOptions: {
        seed: "number",
        draft: "boolean",
        camera_fixed: "boolean",
      },
      generate: generateCapabilities,
      imageToVideo: {
        enabled: true,
        maxVideos,
        maxInputImages: 1,
        supportedImageRoles: ["first_frame"],
        ...imageToVideoCapabilities,
      },
      videoToVideo: {
        enabled: false,
      },
    },
    async generateVideo(req) {
      if ((req.inputVideos?.length ?? 0) > 0) {
        throw new Error("BytePlus video generation does not support video reference inputs.");
      }
      const resolvedModel = normalizeOptionalString(req.model) || DEFAULT_BYTEPLUS_VIDEO_MODEL;

      const content: Array<Record<string, unknown>> = [{ type: "text", text: req.prompt }];
      const imageUrl = resolveImageSourceUrl(
        req.inputImages?.[0],
        "BytePlus reference image is missing image data.",
      );
      if (imageUrl) {
        content.push({
          type: "image_url",
          image_url: { url: imageUrl },
          role: "first_frame",
        });
      }
      const body: Record<string, unknown> = {
        model: resolvedModel,
        content,
      };
      const aspectRatio = normalizeOptionalString(req.aspectRatio);
      if (aspectRatio) {
        body.ratio = aspectRatio;
      }
      const resolution = normalizeOptionalString(req.resolution)?.toLowerCase();
      if (resolution) {
        body.resolution = resolution;
      }
      const requestedDuration = req.durationSeconds;
      if (typeof requestedDuration === "number" && Number.isFinite(requestedDuration)) {
        const duration = asSafeIntegerInRange(Math.round(requestedDuration), {
          min: BYTEPLUS_MIN_DURATION_SECONDS,
          max: BYTEPLUS_MAX_DURATION_SECONDS,
        });
        if (duration !== undefined) {
          body.duration = duration;
        }
      }
      if (req.audio !== undefined) {
        body.generate_audio = req.audio;
      }
      if (req.watermark !== undefined) {
        body.watermark = req.watermark;
      }

      const opts = req.providerOptions ?? {};
      const seed = asSafeIntegerInRange(opts.seed, { min: -1, max: BYTEPLUS_SEED_MAX });
      const draft = opts.draft === true;
      const cameraFixed = typeof opts.camera_fixed === "boolean" ? opts.camera_fixed : undefined;
      if (seed != null) {
        body.seed = seed;
      }
      if (draft && !body.resolution) {
        body.resolution = "480p";
      }
      if (cameraFixed != null) {
        body.camera_fixed = cameraFixed;
      }

      const { videos, taskId, completed, videoUrls } = await runAsyncJsonVideoGeneration<
        Record<string, unknown>,
        BytePlusTaskResponse
      >({
        provider: "byteplus",
        displayName: "BytePlus",
        req,
        baseUrl: req.cfg?.models?.providers?.byteplus?.baseUrl,
        defaultBaseUrl: BYTEPLUS_BASE_URL,
        request: req.cfg?.models?.providers?.byteplus?.request,
        allowPrivateNetwork: false,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        maxPollAttempts: MAX_POLL_ATTEMPTS,
        submitPath: "/contents/generations/tasks",
        body,
        submitObjectResponse: true,
        extractTaskId: (submitted) => normalizeOptionalString(submitted.id),
        missingTaskIdMessage: "BytePlus video generation response missing task id",
        buildPollUrl: (baseUrl, id) => `${baseUrl}/contents/generations/tasks/${id}`,
        pollDeadlineLabel: (id) => `BytePlus video generation task ${id}`,
        isComplete: isBytePlusTaskComplete,
        extractVideoUrls: (result) => {
          const completedContent = result.content;
          if (completedContent !== undefined && !isRecord(completedContent)) {
            throw new Error("BytePlus video generation completed with malformed content");
          }
          const videoUrl = normalizeOptionalString(completedContent?.video_url);
          if (!videoUrl) {
            throw new Error("BytePlus video generation completed without a video URL");
          }
          return [videoUrl];
        },
        downloadWithDispatcherPolicy: true,
      });
      return {
        videos,
        model: normalizeOptionalString(completed.model) ?? resolvedModel,
        metadata: {
          taskId,
          status: normalizeOptionalString(completed.status),
          videoUrl: videoUrls[0],
          ratio: normalizeOptionalString(completed.ratio),
          resolution: normalizeOptionalString(completed.resolution),
          duration: asSafeIntegerInRange(completed.duration, {
            min: BYTEPLUS_MIN_DURATION_SECONDS,
            max: BYTEPLUS_MAX_DURATION_SECONDS,
          }),
        },
      };
    },
  };
}

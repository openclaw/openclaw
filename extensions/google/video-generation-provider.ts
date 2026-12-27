import type { Interactions } from "@google/genai";
import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { resolveGeneratedMediaMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { estimateBase64DecodedBytes } from "openclaw/plugin-sdk/media-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createProviderOperationDeadline,
  executeProviderOperationWithRetry,
  readProviderBinaryResponse,
  readProviderJsonResponse,
  redactProviderResponseErrorText,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
} from "openclaw/plugin-sdk/provider-http";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeVideoGenerationDuration,
  type GeneratedVideoAsset,
  type VideoGenerationProvider,
} from "openclaw/plugin-sdk/video-generation";
import { canonicalizeGoogleProviderBase64 } from "./base64.js";
import { parseGeminiAuth } from "./gemini-auth.js";
import { resolveGoogleGenerationApiKey } from "./generation-auth.js";
import {
  createGoogleVideoGenerationProviderMetadata,
  DEFAULT_GOOGLE_VIDEO_MODEL,
  GOOGLE_VIDEO_ALLOWED_DURATION_SECONDS,
  GOOGLE_VIDEO_IMAGE_ROLES,
} from "./generation-provider-metadata.js";
import { resolveGoogleApiClientHeaders } from "./google-api-client-header.js";
import { createGoogleGenAI } from "./google-genai-runtime.js";
import { stripGoogleProviderPrefix } from "./model-id.js";
import { resolveGoogleGenerativeAiSdkHttpOptions } from "./src/google-api-base-url.js";

const DEFAULT_TIMEOUT_MS = 180_000;
const CREATE_TIMEOUT_MS = 600_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_FILE_STATE_REQUESTS = 120;
const GOOGLE_VIDEO_OPERATION_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

function exceedsGoogleVideoByteLimit(base64: string, maxBytes: number): boolean {
  if (estimateBase64DecodedBytes(base64) <= maxBytes) {
    return false;
  }
  let dataLength = 0;
  for (let index = 0; index < base64.length; index += 1) {
    const code = base64.charCodeAt(index);
    if (code <= 0x20 || code === 0x3d) {
      continue;
    }
    dataLength += 1;
    if (Math.floor((dataLength * 3) / 4) > maxBytes) {
      return true;
    }
  }
  return false;
}

function resolveGoogleVideoRestBaseUrl(configuredBaseUrl?: string): string {
  const { baseUrl, apiVersion } = resolveGoogleGenerativeAiSdkHttpOptions(configuredBaseUrl);
  return `${baseUrl ?? "https://generativelanguage.googleapis.com"}${apiVersion ? `/${apiVersion}` : ""}`;
}

function parseVideoSize(size: string | undefined): { width: number; height: number } | undefined {
  const trimmed = normalizeOptionalString(size);
  if (!trimmed) {
    return undefined;
  }
  const match = /^(\d+)x(\d+)$/u.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const width = Number.parseInt(match[1] ?? "", 10);
  const height = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return undefined;
  }
  return { width, height };
}

function extractGoogleApiErrorCode(error: unknown): number | undefined {
  for (const candidate of [error, error instanceof Error ? error.cause : undefined]) {
    if (candidate && typeof candidate === "object" && "status" in candidate) {
      if (typeof candidate.status === "number") {
        return candidate.status;
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(message) as { code?: unknown; error?: { code?: unknown } };
    const code = typeof parsed.code === "number" ? parsed.code : parsed.error?.code;
    return typeof code === "number" ? code : undefined;
  } catch {
    return undefined;
  }
}

function redactGoogleVideoSdkError(error: unknown, headers: Record<string, string>): Error {
  const safeError = new Error(redactProviderResponseErrorText(formatErrorMessage(error), headers));
  safeError.name = redactProviderResponseErrorText(readErrorName(error) || "Error", headers);
  const code = extractErrorCode(error);
  Object.assign(safeError, {
    status: extractGoogleApiErrorCode(error),
    ...(code ? { code: redactProviderResponseErrorText(code, headers) } : {}),
  });
  return safeError;
}

async function requestGoogleVideoJson(params: {
  url: string;
  headers: Record<string, string>;
  deadline: ReturnType<typeof createProviderOperationDeadline>;
  requestTimeoutMs: number;
  beforeRequest: () => void;
}): Promise<unknown> {
  function createHttpError(response: Response, detail: unknown): Error {
    const parts = [`HTTP ${response.status}`];
    const statusText = response.statusText.trim();
    if (statusText) {
      parts.push(statusText);
    }
    if (typeof detail === "string") {
      const trimmed = detail.trim();
      if (trimmed) {
        parts.push(trimmed);
      }
    } else if (detail && typeof detail === "object") {
      parts.push(JSON.stringify(detail));
    }
    const error = new Error(redactProviderResponseErrorText(parts.join(": "), params.headers));
    Object.assign(error, { status: response.status, statusCode: response.status });
    return error;
  }

  return await executeProviderOperationWithRetry({
    provider: "google",
    stage: "poll",
    operation: async () => {
      params.beforeRequest();
      const { response, release } = await fetchWithSsrFGuard({
        url: params.url,
        init: { method: "GET", headers: params.headers },
        timeoutMs: resolveProviderOperationTimeoutMs({
          deadline: params.deadline,
          defaultTimeoutMs: params.requestTimeoutMs,
        }),
      });
      try {
        if (!response.ok) {
          const text = new TextDecoder().decode(
            await readResponseWithLimit(response, GOOGLE_VIDEO_OPERATION_RESPONSE_MAX_BYTES, {
              onOverflow: ({ maxBytes }) =>
                new Error(`Google video operation response exceeds ${maxBytes} bytes`),
            }),
          );
          let detail: unknown = text;
          if (text) {
            try {
              detail = JSON.parse(text) as unknown;
            } catch {
              detail = text;
            }
          }
          throw createHttpError(response, detail);
        }
        return await readProviderJsonResponse(response, "Google video operation response", {
          maxBytes: GOOGLE_VIDEO_OPERATION_RESPONSE_MAX_BYTES,
          requestHeaders: params.headers,
        });
      } finally {
        await release();
      }
    },
  });
}

export const googleVideoGenerationProvider: VideoGenerationProvider = {
  ...createGoogleVideoGenerationProviderMetadata(),
  async generateVideo(req) {
    const model = normalizeOptionalString(req.model);
    if (!model) {
      throw new Error(
        "Select Google video explicitly. Google stores the prompt and any reference image.",
      );
    }
    const modelId = stripGoogleProviderPrefix(model).replace(/^models\//u, "");
    if (modelId.startsWith("veo-")) {
      throw new Error(
        `Google shut down the Veo preview video models; ${model} is no longer available. ` +
          `Use google/${DEFAULT_GOOGLE_VIDEO_MODEL} instead.`,
      );
    }
    if ((req.inputVideos?.length ?? 0) > 0) {
      throw new Error("Google video generation does not support input videos.");
    }
    if ((req.inputImages?.length ?? 0) > 1) {
      throw new Error("Google video generation supports at most one input image.");
    }
    const inputImage = req.inputImages?.[0];
    if (inputImage && !inputImage.buffer) {
      throw new Error(
        "Google video generation can't use an image URL. Attach the image or pass a local image file instead.",
      );
    }
    if (inputImage?.role && !GOOGLE_VIDEO_IMAGE_ROLES.includes(inputImage.role)) {
      throw new Error(
        `Google video generation does not support the ${inputImage.role} image role; use first_frame or reference_image.`,
      );
    }
    const apiKey = await resolveGoogleGenerationApiKey(req, "video-generation");

    const configuredUrl = normalizeOptionalString(req.cfg?.models?.providers?.google?.baseUrl);
    const httpOptions = resolveGoogleGenerativeAiSdkHttpOptions(configuredUrl);
    const configuredBaseUrl = httpOptions.baseUrl;
    const restBaseUrl = resolveGoogleVideoRestBaseUrl(configuredBaseUrl);
    const authHeaders = {
      ...parseGeminiAuth(apiKey).headers,
      ...resolveGoogleApiClientHeaders({
        baseUrl: restBaseUrl,
        api: "google-generative-ai",
        capability: "video",
        transport: "http",
      }),
    };
    const durationSeconds = normalizeVideoGenerationDuration({
      durationSeconds: req.durationSeconds,
      supportedDurationSeconds: GOOGLE_VIDEO_ALLOWED_DURATION_SECONDS,
    });
    const requestedAspectRatio = normalizeOptionalString(req.aspectRatio);
    const directAspectRatio =
      requestedAspectRatio === "16:9" || requestedAspectRatio === "9:16"
        ? requestedAspectRatio
        : undefined;
    const requestedResolution = normalizeOptionalString(req.resolution)?.toLowerCase();
    const directResolution =
      requestedResolution === "360p" ||
      requestedResolution === "720p" ||
      requestedResolution === "1080p" ||
      requestedResolution === "4k"
        ? requestedResolution
        : undefined;
    const parsedSize = directAspectRatio && directResolution ? undefined : parseVideoSize(req.size);
    const aspectRatio =
      directAspectRatio ??
      (parsedSize ? (parsedSize.width >= parsedSize.height ? "16:9" : "9:16") : undefined);
    const maxEdge =
      parsedSize && !directResolution ? Math.max(parsedSize.width, parsedSize.height) : 0;
    const resolution =
      directResolution ??
      (maxEdge >= 3840
        ? "4k"
        : maxEdge >= 1920
          ? "1080p"
          : maxEdge >= 1280
            ? "720p"
            : maxEdge >= 640
              ? "360p"
              : undefined);
    const input: Interactions.Content[] = [];
    if (inputImage?.buffer) {
      input.push({
        type: "image",
        data: inputImage.buffer.toString("base64"),
        mime_type: normalizeOptionalString(inputImage.mimeType) || "image/png",
      });
      if (inputImage.role !== "reference_image") {
        input.push({ type: "text", text: "Use this image as the starting frame." });
      }
    }
    input.push({ type: "text", text: req.prompt });
    const requestTimeoutMs = resolveTimeoutMs(
      "plugin.google.video-request",
      DEFAULT_TIMEOUT_MS,
      req.cfg,
    );
    const deadline = createProviderOperationDeadline({
      timeoutMs: req.timeoutMs,
      label: "Google video generation",
    });
    const client = createGoogleGenAI({
      apiKey,
      httpOptions: {
        ...httpOptions,
        fetch: async (resource, init) => {
          const request = new Request(resource, init ?? undefined);
          const { response, release } = await fetchWithSsrFGuard({
            url: request.url,
            init: {
              method: request.method,
              headers: request.headers,
              body: await request.arrayBuffer(),
            },
            signal: request.signal,
          });
          try {
            const headers = { "content-type": "application/json" };
            if (!response.ok) {
              const body = await readResponseWithLimit(
                response,
                GOOGLE_VIDEO_OPERATION_RESPONSE_MAX_BYTES,
                {
                  onOverflow: ({ maxBytes }) =>
                    new Error(`Google video interaction response exceeds ${maxBytes} bytes`),
                },
              );
              return new Response(new Uint8Array(body), {
                status: response.status,
                statusText: response.statusText,
                headers,
              });
            }
            const payload = await readProviderJsonResponse(
              response,
              "Google video interaction response",
              { maxBytes: GOOGLE_VIDEO_OPERATION_RESPONSE_MAX_BYTES, requestHeaders: authHeaders },
            );
            return Response.json(payload, { status: response.status, headers });
          } finally {
            await release();
          }
        },
      },
    });
    const interaction = await client.interactions
      .create(
        {
          model: modelId,
          input,
          automatic_continuation: false,
          response_format: {
            type: "video",
            delivery: "uri",
            ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
            ...(resolution ? { resolution } : {}),
            ...(durationSeconds !== undefined ? { duration: `${durationSeconds}s` } : {}),
          },
        },
        {
          retries: { strategy: "none" },
          timeout_ms: resolveProviderOperationTimeoutMs({
            deadline,
            defaultTimeoutMs: resolveTimeoutMs(
              "plugin.google.video-submit",
              CREATE_TIMEOUT_MS,
              req.cfg,
            ),
          }),
        },
      )
      .catch((error: unknown) => {
        throw redactGoogleVideoSdkError(error, authHeaders);
      });

    const outputVideo = interaction.output_video;
    if (!outputVideo?.data && !outputVideo?.uri) {
      const details = [
        `status ${interaction.status}`,
        ...(interaction.errors ?? []).map((error) => error.message ?? error.code ?? ""),
      ].filter(Boolean);
      throw new Error(
        redactProviderResponseErrorText(
          `Google video generation returned no video (${details.join("; ")})`,
          authHeaders,
        ),
      );
    }
    const maxVideoBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
    const mimeType = normalizeOptionalString(outputVideo.mime_type) || "video/mp4";
    const metadata = { interactionId: interaction.id };
    if (outputVideo.data) {
      if (exceedsGoogleVideoByteLimit(outputVideo.data, maxVideoBytes)) {
        throw new Error(`Google generated video download exceeds ${maxVideoBytes} bytes`);
      }
      const canonicalVideo = canonicalizeGoogleProviderBase64(outputVideo.data);
      if (!canonicalVideo) {
        throw new Error("Google video generation returned malformed base64 video data");
      }
      return {
        videos: [
          { buffer: Buffer.from(canonicalVideo, "base64"), mimeType, fileName: "video-1.mp4" },
        ],
        model,
        metadata,
      };
    }

    const allowedOrigins = new Set(["https://generativelanguage.googleapis.com"]);
    const configuredOrigin = URL.parse(configuredBaseUrl ?? "")?.origin;
    if (configuredOrigin?.startsWith("https://")) {
      allowedOrigins.add(configuredOrigin);
    }
    const outputUrl = URL.parse(outputVideo.uri ?? "");
    const fileName =
      outputUrl?.protocol === "https:" && allowedOrigins.has(outputUrl.origin)
        ? /\/(files\/[^/:?#]+)(?::download)?$/u.exec(outputUrl.pathname)?.[1]
        : /^files\/[^/:?#]+$/u.exec(outputVideo.uri ?? "")?.[0];
    if (!fileName) {
      throw new Error("Google generated video missing bounded download URL");
    }

    let fileStateRequests = 0;
    const pollTimeoutMessage = "Google video generation did not finish in time";
    for (;;) {
      const file = await requestGoogleVideoJson({
        url: `${restBaseUrl}/${fileName}`,
        headers: authHeaders,
        deadline,
        requestTimeoutMs,
        beforeRequest: () => {
          if (fileStateRequests >= MAX_FILE_STATE_REQUESTS) {
            throw new Error(pollTimeoutMessage);
          }
          fileStateRequests += 1;
        },
      });
      const state = file && typeof file === "object" && "state" in file ? file.state : undefined;
      if (state === "ACTIVE") {
        break;
      }
      if (state !== "PROCESSING") {
        const fileError = file && typeof file === "object" && "error" in file ? file.error : {};
        const detail =
          fileError && typeof fileError === "object"
            ? [
                "code" in fileError ? fileError.code : undefined,
                "message" in fileError ? fileError.message : undefined,
              ].filter((value) => typeof value === "string" || typeof value === "number")
            : [];
        throw new Error(
          redactProviderResponseErrorText(
            `Google generated video file ${state === "FAILED" ? "failed processing" : `has state ${String(state)}`}${detail.length ? `: ${detail.join(" ")}` : ""}`,
            authHeaders,
          ),
        );
      }
      if (fileStateRequests >= MAX_FILE_STATE_REQUESTS) {
        throw new Error(pollTimeoutMessage);
      }
      await waitProviderOperationPollInterval({ deadline, pollIntervalMs: POLL_INTERVAL_MS });
    }

    const downloadLabel = "Google generated video download";
    const video = await executeProviderOperationWithRetry({
      provider: "google",
      stage: "download",
      operation: async (): Promise<GeneratedVideoAsset> => {
        const timeoutMs = resolveProviderOperationTimeoutMs({
          deadline,
          defaultTimeoutMs: requestTimeoutMs,
        });
        const { response, release } = await fetchWithSsrFGuard({
          url: `${restBaseUrl}/${fileName}:download?alt=media`,
          init: { headers: authHeaders },
          timeoutMs,
        });
        try {
          if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            throw new Error(
              redactProviderResponseErrorText(
                `Failed to download Google generated video: ${response.status} ${response.statusText}`,
                authHeaders,
              ),
            );
          }
          const buffer = await readProviderBinaryResponse(response, downloadLabel, "video", {
            maxBytes: maxVideoBytes,
            chunkTimeoutMs: timeoutMs,
            onOverflow: ({ maxBytes }) => new Error(`${downloadLabel} exceeds ${maxBytes} bytes`),
            onIdleTimeout: ({ chunkTimeoutMs }) =>
              new Error(`${downloadLabel} stalled after ${chunkTimeoutMs}ms`),
          });
          return {
            buffer,
            mimeType: normalizeOptionalString(response.headers.get("content-type")) || mimeType,
            fileName: "video-1.mp4",
          };
        } finally {
          await release();
        }
      },
    });
    return { videos: [video], model, metadata };
  },
};

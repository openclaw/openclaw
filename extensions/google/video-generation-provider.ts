import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { resolveGeneratedMediaMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { estimateBase64DecodedBytes } from "openclaw/plugin-sdk/media-runtime";
import {
  createProviderOperationDeadline,
  executeProviderOperationWithRetry,
  pollProviderOperation,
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
} from "./generation-provider-metadata.js";
import { resolveGoogleApiClientHeaders } from "./google-api-client-header.js";
import { createGoogleGenAI, type GoogleGenAIClient } from "./google-genai-runtime.js";
import { stripGoogleProviderPrefix } from "./model-id.js";
import { resolveGoogleGenerativeAiSdkHttpOptions } from "./src/google-api-base-url.js";

const DEFAULT_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_ATTEMPTS = 120;
const GOOGLE_VIDEO_OPERATION_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const GOOGLE_VIDEO_EMPTY_RESULT_MESSAGE =
  "Google video generation response missing generated videos";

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

function resolveGoogleGeneratedVideoFileDownloadUrl(params: {
  file: unknown;
  apiKey: string;
  configuredBaseUrl?: string;
}): string | undefined {
  const resource = params.file as { name?: unknown; uri?: unknown } | undefined;
  const name = normalizeOptionalString(resource?.name) ?? normalizeOptionalString(resource?.uri);
  if (!name || !/^files\/[^/?#]+$/u.test(name)) {
    return undefined;
  }
  const baseUrl = resolveGoogleVideoRestBaseUrl(params.configuredBaseUrl);
  const url = new URL(`${baseUrl}/${name}:download`);
  url.searchParams.set("alt", "media");
  url.searchParams.set("key", params.apiKey);
  return url.toString();
}

function extractGoogleApiErrorCode(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | undefined)?.status;
  if (typeof status === "number") {
    return status;
  }
  const message = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(message) as { code?: unknown; error?: { code?: unknown } };
    const code = typeof parsed.code === "number" ? parsed.code : parsed.error?.code;
    return typeof code === "number" ? code : undefined;
  } catch {
    return /\b404\b/u.test(message) ? 404 : undefined;
  }
}

function extractGeneratedVideos(operation: unknown): Array<{ video?: unknown }> {
  const response = (operation as { response?: Record<string, unknown> }).response;
  const generatedVideos = response?.generatedVideos;
  if (Array.isArray(generatedVideos) && generatedVideos.length > 0) {
    return generatedVideos as Array<{ video?: unknown }>;
  }
  const generatedSamples = (response?.generateVideoResponse as { generatedSamples?: unknown })
    ?.generatedSamples;
  return Array.isArray(generatedSamples) ? (generatedSamples as Array<{ video?: unknown }>) : [];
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

async function pollGoogleVideoOperation<TOperation extends { done?: boolean; error?: unknown }>(
  initial: TOperation,
  params: {
    deadline: ReturnType<typeof createProviderOperationDeadline>;
    authHeaders: Record<string, string>;
    readNext: (current: TOperation) => Promise<TOperation>;
  },
): Promise<TOperation> {
  let current = initial;
  if (!(current.done ?? false)) {
    current = await pollProviderOperation({
      maxAttempts: MAX_POLL_ATTEMPTS,
      timeoutMessage: "Google video generation did not finish in time",
      wait: async () => {},
      read: async () => {
        await waitProviderOperationPollInterval({
          deadline: params.deadline,
          pollIntervalMs: POLL_INTERVAL_MS,
        });
        current = await params.readNext(current);
        return current;
      },
      isComplete: (op) => op.done ?? false,
    });
  }
  if (current.error) {
    throw new Error(
      redactProviderResponseErrorText(JSON.stringify(current.error), params.authHeaders),
    );
  }
  return current;
}

async function requestGoogleVideoJson(params: {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  deadline: ReturnType<typeof createProviderOperationDeadline>;
  stage: "create" | "poll";
  body?: unknown;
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
    stage: params.stage,
    operation: async () => {
      const { response, release } = await fetchWithSsrFGuard({
        url: params.url,
        init: {
          method: params.method,
          headers: params.headers,
          ...(params.body === undefined ? {} : { body: JSON.stringify(params.body) }),
        },
        timeoutMs: resolveProviderOperationTimeoutMs({
          deadline: params.deadline,
          defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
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
    if ((req.inputImages?.length ?? 0) > 1) {
      throw new Error("Google video generation supports at most one input image.");
    }
    if ((req.inputVideos?.length ?? 0) > 1) {
      throw new Error("Google video generation supports at most one input video.");
    }
    if ((req.inputImages?.length ?? 0) > 0 && (req.inputVideos?.length ?? 0) > 0) {
      throw new Error("Google video generation does not support image and video inputs together.");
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
    const model = normalizeOptionalString(req.model) || DEFAULT_GOOGLE_VIDEO_MODEL;
    const requestedAspectRatio = normalizeOptionalString(req.aspectRatio);
    const directAspectRatio =
      requestedAspectRatio === "16:9" || requestedAspectRatio === "9:16"
        ? requestedAspectRatio
        : undefined;
    const directResolution =
      req.resolution === "720P" ? "720p" : req.resolution === "1080P" ? "1080p" : undefined;
    const parsedSize = directAspectRatio && directResolution ? undefined : parseVideoSize(req.size);
    const aspectRatio =
      directAspectRatio ??
      (parsedSize ? (parsedSize.width >= parsedSize.height ? "16:9" : "9:16") : undefined);
    const maxEdge =
      parsedSize && !directResolution ? Math.max(parsedSize.width, parsedSize.height) : 0;
    const resolution =
      directResolution ?? (maxEdge >= 1920 ? "1080p" : maxEdge >= 1280 ? "720p" : undefined);
    const hasReferenceInputs =
      (req.inputImages?.length ?? 0) > 0 || (req.inputVideos?.length ?? 0) > 0;
    const deadline = createProviderOperationDeadline({
      timeoutMs: req.timeoutMs,
      label: "Google video generation",
    });
    const client = createGoogleGenAI({
      apiKey,
      httpOptions: {
        ...httpOptions,
        timeout: resolveProviderOperationTimeoutMs({
          deadline,
          defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        }),
      },
    });
    const generateViaRest = async (): Promise<unknown> => {
      const prompt = req.prompt;
      const id = stripGoogleProviderPrefix(
        normalizeOptionalString(model) || DEFAULT_GOOGLE_VIDEO_MODEL,
      );
      const modelPath = id.startsWith("models/") ? id : `models/${id}`;
      const restOperation = (await requestGoogleVideoJson({
        url: `${restBaseUrl}/${modelPath}:predictLongRunning`,
        method: "POST",
        headers: authHeaders,
        deadline,
        stage: "create",
        body: {
          instances: [{ prompt }],
          parameters: {
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
            ...(aspectRatio ? { aspectRatio } : {}),
            ...(resolution ? { resolution } : {}),
          },
        },
      })) as { done?: boolean; name?: unknown; error?: unknown };

      return await pollGoogleVideoOperation(restOperation, {
        deadline,
        authHeaders,
        readNext: async (current) => {
          const operationName = current.name;
          if (typeof operationName !== "string" || !operationName) {
            throw new Error("Google video operation response missing name for polling");
          }
          return (await requestGoogleVideoJson({
            url: `${restBaseUrl}/${operationName}`,
            method: "GET",
            headers: authHeaders,
            deadline,
            stage: "poll",
          })) as { done?: boolean; name?: unknown; error?: unknown };
        },
      });
    };
    let usedRestFallback = false;
    let operation;
    try {
      const inputImage = req.inputImages?.[0];
      const inputVideo = req.inputVideos?.[0];
      operation = await client.models.generateVideos({
        model: stripGoogleProviderPrefix(model),
        prompt: req.prompt,
        image: inputImage?.buffer
          ? {
              imageBytes: inputImage.buffer.toString("base64"),
              mimeType: normalizeOptionalString(inputImage.mimeType) || "image/png",
            }
          : undefined,
        video: inputVideo?.buffer
          ? {
              videoBytes: inputVideo.buffer.toString("base64"),
              mimeType: normalizeOptionalString(inputVideo.mimeType) || "video/mp4",
            }
          : undefined,
        config: {
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(resolution ? { resolution } : {}),
        },
      });
    } catch (error) {
      if (hasReferenceInputs || extractGoogleApiErrorCode(error) !== 404) {
        throw redactGoogleVideoSdkError(error, authHeaders);
      }
      usedRestFallback = true;
      operation = await generateViaRest();
    }

    if (!usedRestFallback) {
      const sdkOperation = operation as Awaited<
        ReturnType<GoogleGenAIClient["models"]["generateVideos"]>
      >;
      operation = await pollGoogleVideoOperation(sdkOperation, {
        deadline,
        authHeaders,
        readNext: async (current) => {
          resolveProviderOperationTimeoutMs({ deadline, defaultTimeoutMs: DEFAULT_TIMEOUT_MS });
          return await executeProviderOperationWithRetry({
            provider: "google",
            stage: "poll",
            operation: () => client.operations.getVideosOperation({ operation: current }),
          }).catch((error: unknown) => {
            throw redactGoogleVideoSdkError(error, authHeaders);
          });
        },
      });
    }
    const generatedVideos = extractGeneratedVideos(operation);
    if (generatedVideos.length === 0) {
      throw new Error(GOOGLE_VIDEO_EMPTY_RESULT_MESSAGE);
    }
    const finalOperation = operation as { name?: string };
    const maxVideoBytes = resolveGeneratedMediaMaxBytes(req.cfg, "video");
    const videos = await Promise.all(
      generatedVideos.map(async (entry, index) => {
        const inline = entry.video as
          | { videoBytes?: string; uri?: string; mimeType?: string }
          | undefined;
        if (inline?.videoBytes) {
          if (exceedsGoogleVideoByteLimit(inline.videoBytes, maxVideoBytes)) {
            throw new Error(`Google generated video download exceeds ${maxVideoBytes} bytes`);
          }
          const canonicalVideo = canonicalizeGoogleProviderBase64(inline.videoBytes);
          if (!canonicalVideo) {
            throw new Error("Google video generation returned malformed base64 video data");
          }
          const buffer = Buffer.from(canonicalVideo, "base64");
          return {
            buffer,
            mimeType: normalizeOptionalString(inline.mimeType) || "video/mp4",
            fileName: `video-${index + 1}.mp4`,
          };
        }
        const download = async (
          uri: string | undefined,
        ): Promise<GeneratedVideoAsset | undefined> => {
          const mimeType = inline?.mimeType;
          const timeoutMs = resolveProviderOperationTimeoutMs({
            deadline,
            defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
          });
          const trimmed = normalizeOptionalString(uri);
          if (!trimmed) {
            return undefined;
          }
          const url = URL.parse(trimmed);
          if (url?.protocol !== "https:") {
            return undefined;
          }
          const allowedOrigins = new Set(["https://generativelanguage.googleapis.com"]);
          const configuredOrigin = URL.parse(configuredBaseUrl ?? "")?.origin;
          if (configuredOrigin?.startsWith("https://")) {
            allowedOrigins.add(configuredOrigin);
          }
          if (!allowedOrigins.has(url.origin)) {
            return undefined;
          }
          if (!url.searchParams.has("key")) {
            url.searchParams.set("key", apiKey);
          }
          const downloadUrl = url.toString();
          return await executeProviderOperationWithRetry({
            provider: "google",
            stage: "download",
            operation: async () => {
              const { response, release } = await fetchWithSsrFGuard({
                url: downloadUrl,
                timeoutMs,
              });
              try {
                if (!response.ok) {
                  void response.body?.cancel().catch(() => undefined);
                  throw new Error(
                    redactProviderResponseErrorText(
                      `Failed to download Google generated video: ${response.status} ${response.statusText}`,
                      { "x-goog-api-key": url.searchParams.get("key") ?? apiKey },
                    ),
                  );
                }
                const downloadLabel = "Google generated video download";
                const buffer = await readProviderBinaryResponse(response, downloadLabel, "video", {
                  maxBytes: maxVideoBytes,
                  chunkTimeoutMs: timeoutMs,
                  onOverflow: ({ maxBytes }) =>
                    new Error(`${downloadLabel} exceeds ${maxBytes} bytes`),
                  onIdleTimeout: ({ chunkTimeoutMs }) =>
                    new Error(`${downloadLabel} stalled after ${chunkTimeoutMs}ms`),
                });
                return {
                  buffer,
                  mimeType:
                    normalizeOptionalString(response.headers.get("content-type")) ||
                    normalizeOptionalString(mimeType) ||
                    "video/mp4",
                  fileName: `video-${index + 1}.mp4`,
                };
              } finally {
                await release();
              }
            },
          });
        };
        const directDownload = await download(inline?.uri);
        if (directDownload) {
          return directDownload;
        }
        if (!inline) {
          throw new Error("Google generated video missing file handle");
        }
        const fileDownload = await download(
          resolveGoogleGeneratedVideoFileDownloadUrl({
            file: inline,
            apiKey,
            configuredBaseUrl,
          }),
        );
        if (!fileDownload) {
          throw new Error("Google generated video missing bounded download URL");
        }
        return fileDownload;
      }),
    );
    return {
      videos,
      model,
      metadata: finalOperation.name
        ? {
            operationName: finalOperation.name,
          }
        : undefined,
    };
  },
};

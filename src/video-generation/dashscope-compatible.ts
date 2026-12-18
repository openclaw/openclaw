import { normalizeMimeType } from "@openclaw/media-core/mime";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { toImageDataUrl } from "../image-generation/image-assets.js";
import { resolveGeneratedMediaMaxBytes } from "../media/configured-max-bytes.js";
import {
  assertOkOrThrowHttpError,
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  executeProviderOperationWithRetry,
  fetchWithTimeoutGuarded,
  pollProviderOperation,
  postJsonResponse,
  readProviderBinaryResponse,
  readProviderJsonResponse,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
  type postJsonRequest,
  type ProviderOperationDeadline,
  type ProviderOperationTimeoutMs,
} from "../plugin-sdk/provider-http.js";
import { buildTimeoutAbortSignal } from "../utils/fetch-timeout.js";
import {
  DASHSCOPE_WAN_VIDEO_CATALOG_BY_MODEL,
  DASHSCOPE_WAN_VIDEO_SIZE_BY_GEOMETRY,
} from "./dashscope-wan-models.js";
import { normalizeVideoGenerationDuration } from "./duration-support.js";
import type { VideoGenerationRequest } from "./provider-types.js";
import type {
  GeneratedVideoAsset,
  VideoGenerationProviderCapabilities,
  VideoGenerationResult,
  VideoGenerationSourceAsset,
} from "./types.js";

export {
  DASHSCOPE_WAN_VIDEO_CAPABILITIES,
  DASHSCOPE_WAN_VIDEO_CATALOG_BY_MODEL,
  DASHSCOPE_WAN_VIDEO_MODELS,
  DEFAULT_DASHSCOPE_WAN_VIDEO_MODEL,
} from "./dashscope-wan-models.js";

export const DEFAULT_VIDEO_GENERATION_DURATION_SECONDS = 5;
export const DEFAULT_VIDEO_GENERATION_TIMEOUT_MS = 120_000;
export const DEFAULT_VIDEO_RESOLUTION_TO_SIZE: Record<string, string> = {
  "480P": "832*480",
  "720P": "1280*720",
  "1080P": "1920*1080",
};

const DEFAULT_VIDEO_GENERATION_POLL_INTERVAL_MS = 2_500;
const DEFAULT_VIDEO_GENERATION_MAX_POLL_ATTEMPTS = 120;

type DashscopeVideoGenerationResponse = {
  output?: {
    task_id?: string;
    task_status?: string;
    submit_time?: string;
    results?: Array<{
      video_url?: string;
      orig_prompt?: string;
      actual_prompt?: string;
    }>;
    video_url?: string;
    code?: string;
    message?: string;
  };
  request_id?: string;
  code?: string;
  message?: string;
};

type DashscopeWanVideoMode = "t2v" | "i2v" | "r2v";

function resolveDashscopeWanVideoModel(
  requestedModel: string,
  inputImageCount: number,
  inputVideoCount: number,
): string {
  const model = requestedModel.trim();
  if (/^wan[^/]*-t2v(?:-|$)/u.test(model) && inputImageCount === 1 && !inputVideoCount) {
    const sibling = model.replace("-t2v", "-i2v");
    if (DASHSCOPE_WAN_VIDEO_CATALOG_BY_MODEL[sibling]?.modes?.includes("imageToVideo")) {
      return sibling;
    }
  }
  return model;
}

function resolveDashscopeWanVideoMode(
  requestedModel: string,
  inputImageCount: number,
  inputVideoCount: number,
): DashscopeWanVideoMode {
  const model = requestedModel.trim().toLowerCase();
  if (model.includes("-i2v")) {
    return "i2v";
  }
  if (model.includes("-r2v")) {
    return "r2v";
  }
  if (model.includes("-t2v")) {
    return "t2v";
  }
  if (inputVideoCount > 0 || inputImageCount > 1) {
    return "r2v";
  }
  return inputImageCount === 1 ? "i2v" : "t2v";
}

function isDashscopeWan27Model(model: string): boolean {
  return model.trim().toLowerCase().startsWith("wan2.7");
}

export function resolveDashscopeWanVideoModelCapabilities(
  model: string,
  inputImageCount = 1,
): VideoGenerationProviderCapabilities {
  const declared = DASHSCOPE_WAN_VIDEO_CATALOG_BY_MODEL[model.trim()]?.capabilities;
  if (declared) {
    return declared;
  }
  const imageRoles = (inputVideoCount: number): readonly string[] => {
    const resolvedModel = resolveDashscopeWanVideoModel(model, inputImageCount, inputVideoCount);
    const mode = resolveDashscopeWanVideoMode(resolvedModel, inputImageCount, inputVideoCount);
    if (mode === "i2v") {
      return ["first_frame"];
    }
    if (mode === "r2v") {
      return isDashscopeWan27Model(resolvedModel)
        ? ["first_frame", "reference_image"]
        : ["reference_image"];
    }
    return [];
  };
  return {
    imageToVideo: { enabled: true, supportedImageRoles: imageRoles(0) },
    videoToVideo: { enabled: true, supportedImageRoles: imageRoles(1) },
  };
}

function assertDashscopeWanVideoInputs(params: {
  providerLabel: string;
  req: VideoGenerationRequest;
  mode: DashscopeWanVideoMode;
}): void {
  const imageCount = params.req.inputImages?.length ?? 0;
  const videoCount = params.req.inputVideos?.length ?? 0;
  if (params.mode === "t2v" && imageCount + videoCount > 0) {
    throw new Error(
      `${params.providerLabel} model ${params.req.model} is text-to-video and does not accept reference media; use an i2v or r2v Wan model.`,
    );
  }
  if (params.mode === "i2v" && (imageCount !== 1 || videoCount > 0)) {
    throw new Error(
      `${params.providerLabel} model ${params.req.model} requires exactly one reference image and no reference videos.`,
    );
  }
  if (params.mode === "r2v") {
    const total = imageCount + videoCount;
    if (total === 0 || total > 5 || videoCount > 3) {
      throw new Error(
        `${params.providerLabel} model ${params.req.model} requires 1-5 reference images/videos, with at most 3 videos.`,
      );
    }
  }
}

export function buildDashscopeVideoGenerationInput(params: {
  providerLabel: string;
  req: VideoGenerationRequest;
}): Record<string, unknown> {
  if (
    (params.req.inputVideos ?? []).some((asset) => !/^https?:\/\//iu.test(asset.url?.trim() ?? ""))
  ) {
    throw new Error(
      `${params.providerLabel} video generation requires remote http(s) URLs for reference videos.`,
    );
  }
  const input: Record<string, unknown> = {
    prompt: params.req.prompt,
  };
  const mode = resolveDashscopeWanVideoMode(
    params.req.model,
    params.req.inputImages?.length ?? 0,
    params.req.inputVideos?.length ?? 0,
  );
  assertDashscopeWanVideoInputs({ ...params, mode });
  const wan27 = isDashscopeWan27Model(params.req.model);
  const maxImageMb = /^wan2\.[567](?:-|$)/iu.test(params.req.model) ? 20 : 10;
  const assertImageWithinLimit = (bytes: number) => {
    if (bytes > maxImageMb * 1024 * 1024) {
      throw new Error(
        `${params.providerLabel} reference image exceeds the ${maxImageMb} MB limit.`,
      );
    }
  };
  const imageUrls = (params.req.inputImages ?? []).map((asset) => {
    const url = asset.url?.trim();
    if (mode === "r2v" && !wan27) {
      if (!url || !/^https?:\/\//iu.test(url)) {
        throw new Error(
          `${params.providerLabel} model ${params.req.model} requires remote http(s) URLs for reference images; use an i2v or Wan 2.7 model for local images.`,
        );
      }
      return url;
    }
    if (url) {
      const inline = /^data:[^,]*;base64,/iu.exec(url);
      if (inline) {
        assertImageWithinLimit(Buffer.byteLength(url.slice(inline[0].length), "base64"));
      }
      return url;
    }
    if (!asset.buffer?.length) {
      throw new Error(`${params.providerLabel} image-to-video input is missing image data.`);
    }
    assertImageWithinLimit(asset.buffer.length);
    return toImageDataUrl({ ...asset, buffer: asset.buffer, defaultMimeType: "image/png" });
  });
  if (mode === "i2v") {
    input.img_url = imageUrls[0];
  } else if (mode === "r2v" && wan27) {
    input.media = [
      ...(params.req.inputImages ?? []).map((asset, index) => ({
        type: asset.role?.trim() || "reference_image",
        url: imageUrls[index],
      })),
      ...(params.req.inputVideos ?? []).map((asset) => ({
        type: asset.role?.trim() || "reference_video",
        url: asset.url?.trim() ?? "",
      })),
    ];
  } else if (mode === "r2v") {
    input.reference_urls = [
      ...imageUrls,
      ...resolveVideoGenerationReferenceUrls(undefined, params.req.inputVideos),
    ];
  }
  return input;
}

export function resolveVideoGenerationReferenceUrls(
  inputImages: VideoGenerationSourceAsset[] | undefined,
  inputVideos: VideoGenerationSourceAsset[] | undefined,
): string[] {
  return [...(inputImages ?? []), ...(inputVideos ?? [])]
    .map((asset) => asset.url?.trim())
    .filter((value): value is string => Boolean(value));
}

export function buildDashscopeVideoGenerationParameters(
  req: VideoGenerationRequest,
  resolutionToSize: Record<string, string> = DEFAULT_VIDEO_RESOLUTION_TO_SIZE,
): Record<string, unknown> | undefined {
  const parameters: Record<string, unknown> = {};
  const mode = resolveDashscopeWanVideoMode(
    req.model,
    req.inputImages?.length ?? 0,
    req.inputVideos?.length ?? 0,
  );
  const wan27 = isDashscopeWan27Model(req.model);
  const requestedSize = req.size?.trim();
  const sizeGeometry = requestedSize
    ? resolveDashscopeWanVideoSizeGeometry(requestedSize)
    : undefined;
  if (wan27 || mode === "i2v") {
    const resolution = req.resolution?.trim() || sizeGeometry?.resolution;
    if (resolution) {
      parameters.resolution = resolution;
    }
    if (wan27 && mode !== "i2v") {
      const ratio = req.aspectRatio?.trim() || sizeGeometry?.aspectRatio;
      if (ratio) {
        parameters.ratio = ratio;
      }
    }
  } else {
    const ratio = req.aspectRatio?.trim() || "16:9";
    const size =
      requestedSize ||
      (req.resolution
        ? (DASHSCOPE_WAN_VIDEO_SIZE_BY_GEOMETRY[req.resolution]?.[ratio] ??
          resolutionToSize[req.resolution])
        : undefined);
    if (size) {
      parameters.size = size;
    }
  }
  const duration = normalizeVideoGenerationDuration({ durationSeconds: req.durationSeconds });
  if (duration !== undefined) {
    parameters.duration = duration;
  }
  if (typeof req.audio === "boolean" && !wan27) {
    parameters.audio = req.audio;
  }
  if (typeof req.watermark === "boolean") {
    parameters.watermark = req.watermark;
  }
  return Object.keys(parameters).length > 0 ? parameters : undefined;
}

function resolveDashscopeWanVideoSizeGeometry(
  size: string,
): { resolution: string; aspectRatio: string } | undefined {
  const normalizedSize = size.trim().toLowerCase().replace("x", "*");
  for (const [resolution, sizes] of Object.entries(DASHSCOPE_WAN_VIDEO_SIZE_BY_GEOMETRY)) {
    for (const [aspectRatio, candidate] of Object.entries(sizes)) {
      if (candidate.toLowerCase() === normalizedSize) {
        return { resolution, aspectRatio };
      }
    }
  }
  return undefined;
}

export function extractDashscopeVideoUrls(payload: DashscopeVideoGenerationResponse): string[] {
  const urls = [
    ...(payload.output?.results?.map((entry) => entry.video_url).filter(Boolean) ?? []),
    payload.output?.video_url,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  return uniqueStrings(urls);
}

function createDashscopeBodyReadOptions(params: {
  label: string;
  timeoutMs: () => number;
  totalTimeoutMs?: number;
}) {
  return {
    timeoutMs: params.timeoutMs,
    onTimeout: ({ timeoutMs }: { timeoutMs: number }) =>
      new Error(`${params.label} timed out after ${params.totalTimeoutMs ?? timeoutMs}ms`),
  };
}

async function fetchDashscopeGuardedResponse(params: {
  providerLabel: string;
  stage: "poll" | "download";
  url: string;
  headers?: Headers;
  bodyReadOptions: ReturnType<typeof createDashscopeBodyReadOptions>;
  failureLabel: string;
  fetchFn: typeof fetch;
  allowPrivateNetwork?: boolean;
  dispatcherPolicy?: Parameters<typeof postJsonRequest>[0]["dispatcherPolicy"];
}) {
  const retryController = new AbortController();
  const initialTimeoutMs = params.bodyReadOptions.timeoutMs();
  const { signal, cleanup } = buildTimeoutAbortSignal({
    timeoutMs: initialTimeoutMs,
    signal: retryController.signal,
    operation: `${params.providerLabel} ${params.stage}`,
    url: params.url,
  });
  let nextTimeoutMs: number | undefined = initialTimeoutMs;

  try {
    return await executeProviderOperationWithRetry({
      provider: params.providerLabel,
      stage: params.stage,
      signal,
      operation: async () => {
        let timeoutMs: number;
        try {
          timeoutMs = nextTimeoutMs ?? params.bodyReadOptions.timeoutMs();
          nextTimeoutMs = undefined;
        } catch (error) {
          retryController.abort(error);
          throw error;
        }
        const guarded = await fetchWithTimeoutGuarded(
          params.url,
          {
            method: "GET",
            ...(params.headers ? { headers: params.headers } : {}),
          },
          timeoutMs,
          params.fetchFn,
          {
            ...(params.allowPrivateNetwork ? { ssrfPolicy: { allowPrivateNetwork: true } } : {}),
            ...(params.dispatcherPolicy ? { dispatcherPolicy: params.dispatcherPolicy } : {}),
          },
        );
        try {
          await assertOkOrThrowHttpError(guarded.response, params.failureLabel, {
            bodyTimeoutMs: params.bodyReadOptions.timeoutMs,
            onBodyTimeout: (timeout) => {
              const error = params.bodyReadOptions.onTimeout(timeout);
              retryController.abort(error);
              return error;
            },
          });
          return guarded;
        } catch (error) {
          await guarded.release();
          throw error;
        }
      },
    });
  } catch (error) {
    if (signal?.aborted && !retryController.signal.aborted) {
      throw params.bodyReadOptions.onTimeout({ timeoutMs: initialTimeoutMs });
    }
    throw error;
  } finally {
    cleanup();
  }
}

export async function pollDashscopeVideoTaskUntilComplete(params: {
  providerLabel: string;
  taskId: string;
  headers: Headers;
  timeoutMs?: number;
  deadline?: ProviderOperationDeadline;
  fetchFn: typeof fetch;
  baseUrl: string;
  allowPrivateNetwork?: boolean;
  dispatcherPolicy?: Parameters<typeof postJsonRequest>[0]["dispatcherPolicy"];
  defaultTimeoutMs?: number;
}): Promise<DashscopeVideoGenerationResponse> {
  const defaultTimeoutMs = params.defaultTimeoutMs ?? DEFAULT_VIDEO_GENERATION_TIMEOUT_MS;
  const deadline =
    params.deadline ??
    createProviderOperationDeadline({
      timeoutMs: params.timeoutMs ?? defaultTimeoutMs,
      label: `${params.providerLabel} video generation task ${params.taskId}`,
    });
  const bodyReadOptions = createDashscopeBodyReadOptions({
    label: deadline.label,
    timeoutMs: createProviderOperationTimeoutResolver({ deadline, defaultTimeoutMs }),
    totalTimeoutMs: deadline.timeoutMs,
  });
  return await pollProviderOperation<DashscopeVideoGenerationResponse>({
    maxAttempts: DEFAULT_VIDEO_GENERATION_MAX_POLL_ATTEMPTS,
    timeoutMessage: `${params.providerLabel} video generation task ${params.taskId} did not finish in time`,
    wait: () =>
      waitProviderOperationPollInterval({
        deadline,
        pollIntervalMs: DEFAULT_VIDEO_GENERATION_POLL_INTERVAL_MS,
      }),
    read: async () => {
      const pollResult = await fetchDashscopeGuardedResponse({
        providerLabel: params.providerLabel,
        stage: "poll",
        url: `${params.baseUrl}/api/v1/tasks/${params.taskId}`,
        headers: params.headers,
        bodyReadOptions,
        failureLabel: `${params.providerLabel} video-generation task poll failed`,
        fetchFn: params.fetchFn,
        allowPrivateNetwork: params.allowPrivateNetwork,
        dispatcherPolicy: params.dispatcherPolicy,
      });
      try {
        return await readProviderJsonResponse<DashscopeVideoGenerationResponse>(
          pollResult.response,
          `${params.providerLabel} video-generation task poll`,
          bodyReadOptions,
        );
      } finally {
        await pollResult.release();
      }
    },
    isComplete: (payload) => {
      const status = payload.output?.task_status?.trim().toUpperCase();
      if (status === "SUCCEEDED") {
        return true;
      }
      // DashScope reports missing or expired task IDs as UNKNOWN, not PENDING;
      // waiting cannot recover them and hides the actionable provider outcome.
      if (status === "UNKNOWN") {
        const reason = payload.output?.message?.trim() || payload.message?.trim();
        throw new Error(
          `${params.providerLabel} video generation task ${params.taskId} is unknown or expired${
            reason ? `: ${reason}` : ""
          }`,
        );
      }
      // Terminal failure statuses carry provider messages; nonterminal statuses
      // continue until the shared operation deadline or max poll attempts wins.
      if (status === "FAILED" || status === "CANCELED") {
        throw new Error(
          payload.output?.message?.trim() ||
            payload.message?.trim() ||
            `${params.providerLabel} video generation task ${params.taskId} ${normalizeLowercaseStringOrEmpty(status)}`,
        );
      }
      return false;
    },
  });
}

export async function runDashscopeVideoGenerationTask(params: {
  providerLabel: string;
  model: string;
  req: VideoGenerationRequest;
  url: string;
  headers: Headers;
  baseUrl: string;
  timeoutMs?: number;
  fetchFn: typeof fetch;
  allowPrivateNetwork?: boolean;
  dispatcherPolicy?: Parameters<typeof postJsonRequest>[0]["dispatcherPolicy"];
  defaultTimeoutMs?: number;
}): Promise<VideoGenerationResult> {
  const model = resolveDashscopeWanVideoModel(
    params.model,
    params.req.inputImages?.length ?? 0,
    params.req.inputVideos?.length ?? 0,
  );
  const req = { ...params.req, model };
  const defaultTimeoutMs = params.defaultTimeoutMs ?? DEFAULT_VIDEO_GENERATION_TIMEOUT_MS;
  const deadline = createProviderOperationDeadline({
    timeoutMs: params.timeoutMs ?? defaultTimeoutMs,
    label: `${params.providerLabel} video generation`,
  });
  const bodyReadOptions = createDashscopeBodyReadOptions({
    label: deadline.label,
    timeoutMs: createProviderOperationTimeoutResolver({ deadline, defaultTimeoutMs }),
    totalTimeoutMs: deadline.timeoutMs,
  });
  const submitted = await postJsonResponse<DashscopeVideoGenerationResponse>({
    url: params.url,
    headers: params.headers,
    body: {
      model,
      input: buildDashscopeVideoGenerationInput({
        providerLabel: params.providerLabel,
        req,
      }),
      parameters: buildDashscopeVideoGenerationParameters(
        {
          ...req,
          durationSeconds: params.req.durationSeconds ?? DEFAULT_VIDEO_GENERATION_DURATION_SECONDS,
        },
        DEFAULT_VIDEO_RESOLUTION_TO_SIZE,
      ),
    },
    timeoutMs: resolveProviderOperationTimeoutMs({ deadline, defaultTimeoutMs }),
    fetchFn: params.fetchFn,
    allowPrivateNetwork: params.allowPrivateNetwork,
    dispatcherPolicy: params.dispatcherPolicy,
    errorLabel: `${params.providerLabel} video generation failed`,
    responseLabel: `${params.providerLabel} video generation`,
    errorOptions: {
      bodyTimeoutMs: bodyReadOptions.timeoutMs,
      onBodyTimeout: bodyReadOptions.onTimeout,
    },
    readOptions: bodyReadOptions,
  });

  const taskId = submitted.output?.task_id?.trim();
  if (!taskId) {
    throw new Error(`${params.providerLabel} video generation response missing task_id`);
  }
  const completed = await pollDashscopeVideoTaskUntilComplete({
    providerLabel: params.providerLabel,
    taskId,
    deadline,
    headers: params.headers,
    fetchFn: params.fetchFn,
    baseUrl: params.baseUrl,
    allowPrivateNetwork: params.allowPrivateNetwork,
    dispatcherPolicy: params.dispatcherPolicy,
    defaultTimeoutMs,
  });
  const urls = extractDashscopeVideoUrls(completed);
  if (urls.length === 0) {
    throw new Error(`${params.providerLabel} video generation completed without output video URLs`);
  }
  const videos = await downloadDashscopeGeneratedVideos({
    providerLabel: params.providerLabel,
    urls,
    deadline,
    fetchFn: params.fetchFn,
    allowPrivateNetwork: params.allowPrivateNetwork,
    dispatcherPolicy: params.dispatcherPolicy,
    defaultTimeoutMs,
    maxBytes: resolveGeneratedMediaMaxBytes(params.req.cfg, "video"),
  });
  return {
    videos,
    model,
    metadata: {
      requestId: submitted.request_id,
      taskId,
      taskStatus: completed.output?.task_status,
    },
  };
}

function resolveDashscopeVideoDownloadTimeoutMs(
  providerLabel: string,
  timeoutMs: ProviderOperationTimeoutMs | undefined,
  defaultTimeoutMs: number | undefined,
): number {
  const resolved = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
  const downloadTimeoutMs =
    typeof resolved === "number" && Number.isFinite(resolved)
      ? Math.max(0, Math.floor(resolved))
      : (defaultTimeoutMs ?? DEFAULT_VIDEO_GENERATION_TIMEOUT_MS);
  if (downloadTimeoutMs <= 0) {
    throw new Error(
      `${providerLabel} generated video download stalled: remaining budget exhausted`,
    );
  }
  return downloadTimeoutMs;
}

export async function downloadDashscopeGeneratedVideos(params: {
  providerLabel: string;
  urls: string[];
  timeoutMs?: ProviderOperationTimeoutMs;
  deadline?: ProviderOperationDeadline;
  fetchFn: typeof fetch;
  allowPrivateNetwork?: boolean;
  dispatcherPolicy?: Parameters<typeof postJsonRequest>[0]["dispatcherPolicy"];
  defaultTimeoutMs?: number;
  maxBytes: number;
}): Promise<GeneratedVideoAsset[]> {
  if (params.urls.length === 0) {
    return [];
  }
  const defaultTimeoutMs = params.defaultTimeoutMs ?? DEFAULT_VIDEO_GENERATION_TIMEOUT_MS;
  const downloadLabel = `${params.providerLabel} generated video download`;
  let deadline = params.deadline;
  const resolveTimeoutMs = () => {
    const timeoutMs = resolveDashscopeVideoDownloadTimeoutMs(
      params.providerLabel,
      params.timeoutMs,
      defaultTimeoutMs,
    );
    deadline ??= createProviderOperationDeadline({ timeoutMs, label: downloadLabel });
    return resolveProviderOperationTimeoutMs({ deadline, defaultTimeoutMs: timeoutMs });
  };
  const bodyReadOptions = createDashscopeBodyReadOptions({
    label: downloadLabel,
    timeoutMs: resolveTimeoutMs,
    totalTimeoutMs: deadline?.timeoutMs,
  });
  const videos: GeneratedVideoAsset[] = [];
  for (const [index, url] of params.urls.entries()) {
    const result = await fetchDashscopeGuardedResponse({
      providerLabel: params.providerLabel,
      stage: "download",
      url,
      bodyReadOptions,
      failureLabel: `${params.providerLabel} generated video download failed`,
      fetchFn: params.fetchFn,
      allowPrivateNetwork: params.allowPrivateNetwork,
      dispatcherPolicy: params.dispatcherPolicy,
    });
    let buffer: Buffer;
    let mimeType: string;
    try {
      const contentType = normalizeMimeType(result.response.headers.get("content-type"));
      if (contentType === "binary/octet-stream") {
        const error = new Error(`${downloadLabel}: malformed video response`);
        void result.response.body?.cancel(error).catch(() => undefined);
        throw error;
      }

      buffer = await readProviderBinaryResponse(result.response, downloadLabel, "video", {
        ...bodyReadOptions,
        maxBytes: params.maxBytes,
        chunkTimeoutMs: defaultTimeoutMs,
        onOverflow: ({ maxBytes }) =>
          new Error(`${params.providerLabel} generated video download exceeds ${maxBytes} bytes`),
      });
      mimeType = result.response.headers.get("content-type")?.trim() || "video/mp4";
    } finally {
      await result.release();
    }
    videos.push({
      buffer,
      mimeType,
      fileName: `video-${index + 1}.mp4`,
      metadata: { sourceUrl: url },
    });
  }
  return videos;
}

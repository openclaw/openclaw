import { maxBytesForKind } from "@openclaw/media-core/constants";
import { extensionForMime } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { recordModelFallbackStop } from "../agents/model-fallback-stop.js";
import { readProviderBinaryResponse } from "../agents/provider-http-errors.js";
import { readResponseWithLimit } from "../infra/http-body.js";
import type { PinnedDispatcherPolicy } from "../infra/net/ssrf.js";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  fetchProviderDownload,
  type ProviderOperationDeadline,
  type ProviderOperationTimeoutMs,
} from "../media-understanding/shared.js";
import type { GeneratedVideoAsset } from "../video-generation/types.js";
import { canShareVideoUrl } from "./video-url.js";

type GeneratedVideoResponseHandle = {
  response: Response;
  release?: () => Promise<void>;
};

type GeneratedVideoResponseFactory = (params: {
  deadline: ProviderOperationDeadline;
  timeoutMs: () => number;
}) => Promise<GeneratedVideoResponseHandle>;

export async function readGeneratedVideoAsset(
  response: Response,
  params: {
    label: string;
    maxBytes?: number;
    index?: number;
    validateBinaryResponse?: boolean;
    overflowUrl?: string;
    readOptions?: Omit<
      NonNullable<Parameters<typeof readProviderBinaryResponse>[3]>,
      "maxBytes" | "onOverflow"
    >;
  },
): Promise<GeneratedVideoAsset> {
  const mimeType = normalizeOptionalString(response.headers.get("content-type")) ?? "video/mp4";
  const ext = extensionForMime(mimeType)?.replace(/^\./u, "") ?? "mp4";
  const asset = { mimeType, fileName: `video-${(params.index ?? 0) + 1}.${ext}` };
  const maxBytes = params.maxBytes ?? maxBytesForKind("video");
  let exceededMaxBytes = false;
  const readOptions = {
    ...params.readOptions,
    maxBytes,
    onOverflow: ({ maxBytes: limit }: { maxBytes: number }) => {
      exceededMaxBytes = true;
      return new Error(`${params.label} exceeds ${limit} bytes`);
    },
  };
  try {
    const buffer = params.validateBinaryResponse
      ? await readProviderBinaryResponse(response, params.label, "video", readOptions)
      : await readResponseWithLimit(response, maxBytes, readOptions);
    return { buffer, ...asset };
  } catch (error) {
    if (exceededMaxBytes && params.overflowUrl && canShareVideoUrl(params.overflowUrl)) {
      return { url: params.overflowUrl, ...asset };
    }
    throw error;
  }
}

export function buildGeneratedVideoTaskRecoveryError(params: {
  error: unknown;
  provider: string;
  taskId: string;
  guidance?: string;
}): Error {
  const failure =
    params.error instanceof Error
      ? params.error
      : new Error(String(params.error), { cause: params.error });
  const guidance =
    params.guidance ??
    `${params.provider} video task ${params.taskId} completed. Look up this task ID through the ${params.provider} API, then download its output instead of generating another video.`;
  Object.defineProperty(failure, "message", {
    value: `${failure.message}; ${guidance}`,
  });
  recordModelFallbackStop(failure);
  return failure;
}

export async function downloadGeneratedVideoAsset(params: {
  url: string;
  timeoutMs: ProviderOperationTimeoutMs;
  defaultTimeoutMs: number;
  fetchFn: typeof fetch;
  provider: string;
  taskId?: string;
  label: string;
  requestFailedMessage: string;
  index?: number;
  maxBytes?: number;
  validateBinaryResponse?: boolean;
  chunkTimeoutMs?: number;
  metadata?: Record<string, unknown>;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  fetchResponse?: GeneratedVideoResponseFactory;
  overflowUrl?: string;
}): Promise<GeneratedVideoAsset> {
  let handle: GeneratedVideoResponseHandle | undefined;
  try {
    const deadline = createProviderOperationDeadline({
      timeoutMs: params.timeoutMs,
      label: params.label,
    });
    const timeoutMs = createProviderOperationTimeoutResolver({
      deadline,
      defaultTimeoutMs: deadline.timeoutMs ?? params.defaultTimeoutMs,
    });
    handle = params.fetchResponse
      ? await params.fetchResponse({ deadline, timeoutMs })
      : await fetchProviderDownload({
          url: params.url,
          timeoutMs,
          fetchFn: params.fetchFn,
          provider: params.provider,
          requestFailedMessage: params.requestFailedMessage,
          dispatcherPolicy: params.dispatcherPolicy,
        });
    const asset = await readGeneratedVideoAsset(handle.response, {
      label: params.label,
      maxBytes: params.maxBytes,
      index: params.index,
      overflowUrl: params.fetchResponse ? params.overflowUrl : params.url,
      validateBinaryResponse: params.validateBinaryResponse,
      readOptions: {
        chunkTimeoutMs: params.chunkTimeoutMs,
        timeoutMs,
        onTimeout: ({ timeoutMs: bodyTimeoutMs }) =>
          new Error(`${params.label} timed out after ${deadline.timeoutMs ?? bodyTimeoutMs}ms`),
      },
    });
    return {
      ...asset,
      ...(params.metadata ? { metadata: params.metadata } : {}),
    };
  } catch (error) {
    if (!params.taskId) {
      throw error;
    }
    throw buildGeneratedVideoTaskRecoveryError({
      error,
      provider: params.provider,
      taskId: params.taskId,
    });
  } finally {
    await handle?.release?.();
  }
}

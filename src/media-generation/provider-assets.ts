// Downloads generated media assets under provider-owned transport policies.
import { maxBytesForKind, type MediaKind } from "@openclaw/media-core/constants";
import { extensionForMime } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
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

export type GeneratedMediaResponseHandle = {
  response: Response;
  release?: () => Promise<void>;
};

type GeneratedMediaResponseFactory<
  THandle extends GeneratedMediaResponseHandle = GeneratedMediaResponseHandle,
> = (params: { deadline: ProviderOperationDeadline; timeoutMs: () => number }) => Promise<THandle>;

type GeneratedMediaBufferReadOptions = Omit<
  NonNullable<Parameters<typeof readProviderBinaryResponse>[3]>,
  "maxBytes" | "onOverflow"
>;

/** Read a bounded generated media response body with optional MIME/binary validation. */
export async function readGeneratedMediaBuffer(
  response: Response,
  params: {
    kind: MediaKind;
    label: string;
    maxBytes?: number;
    validateBinaryResponse?: boolean;
    onOverflow?: (info: { maxBytes: number }) => Error;
    readOptions?: GeneratedMediaBufferReadOptions;
  },
): Promise<Buffer> {
  const maxBytes = params.maxBytes ?? maxBytesForKind(params.kind);
  const readOptions = {
    ...params.readOptions,
    maxBytes,
    onOverflow:
      params.onOverflow ??
      (({ maxBytes: limit }: { maxBytes: number }) =>
        new Error(`${params.label} exceeds ${limit} bytes`)),
  };
  return params.validateBinaryResponse
    ? await readProviderBinaryResponse(response, params.label, params.kind, readOptions)
    : await readResponseWithLimit(response, maxBytes, readOptions);
}

/** Run the shared deadline, guarded download fetch, and handle release lifecycle. */
export async function downloadGeneratedMediaAsset<
  THandle extends GeneratedMediaResponseHandle = GeneratedMediaResponseHandle,
  TResult = unknown,
>(params: {
  url: string;
  timeoutMs: ProviderOperationTimeoutMs;
  defaultTimeoutMs: number;
  fetchFn: typeof fetch;
  provider: string;
  label: string;
  requestFailedMessage: string;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  fetchResponse?: GeneratedMediaResponseFactory<THandle>;
  readAsset: (ctx: {
    handle: THandle | GeneratedMediaResponseHandle;
    deadline: ProviderOperationDeadline;
    timeoutMs: () => number;
  }) => Promise<TResult>;
}): Promise<TResult> {
  const deadline = createProviderOperationDeadline({
    timeoutMs: params.timeoutMs,
    label: params.label,
  });
  const timeoutMs = createProviderOperationTimeoutResolver({
    deadline,
    defaultTimeoutMs: deadline.timeoutMs ?? params.defaultTimeoutMs,
  });
  const handle: THandle | GeneratedMediaResponseHandle = params.fetchResponse
    ? await params.fetchResponse({ deadline, timeoutMs })
    : await fetchProviderDownload({
        url: params.url,
        timeoutMs,
        fetchFn: params.fetchFn,
        provider: params.provider,
        requestFailedMessage: params.requestFailedMessage,
        dispatcherPolicy: params.dispatcherPolicy,
      });
  try {
    return await params.readAsset({ handle, deadline, timeoutMs });
  } finally {
    await handle.release?.();
  }
}

export async function readGeneratedVideoAsset(
  response: Response,
  params: {
    label: string;
    maxBytes?: number;
    index?: number;
    validateBinaryResponse?: boolean;
    overflowUrl?: string;
    readOptions?: GeneratedMediaBufferReadOptions;
  },
): Promise<GeneratedVideoAsset> {
  const mimeType = normalizeOptionalString(response.headers.get("content-type")) ?? "video/mp4";
  const ext = extensionForMime(mimeType)?.replace(/^\./u, "") ?? "mp4";
  const asset = { mimeType, fileName: `video-${(params.index ?? 0) + 1}.${ext}` };
  let exceededMaxBytes = false;
  try {
    const buffer = await readGeneratedMediaBuffer(response, {
      kind: "video",
      label: params.label,
      maxBytes: params.maxBytes,
      validateBinaryResponse: params.validateBinaryResponse,
      readOptions: params.readOptions,
      onOverflow: ({ maxBytes: limit }) => {
        exceededMaxBytes = true;
        return new Error(`${params.label} exceeds ${limit} bytes`);
      },
    });
    return { buffer, ...asset };
  } catch (error) {
    if (exceededMaxBytes && params.overflowUrl) {
      return { url: params.overflowUrl, ...asset };
    }
    throw error;
  }
}

export async function downloadGeneratedVideoAsset(params: {
  url: string;
  timeoutMs: ProviderOperationTimeoutMs;
  defaultTimeoutMs: number;
  fetchFn: typeof fetch;
  provider: string;
  label: string;
  requestFailedMessage: string;
  index?: number;
  maxBytes?: number;
  validateBinaryResponse?: boolean;
  overflowUrl?: string;
  /** Zero preserves deadline-only downloads without adding an idle timeout. */
  chunkTimeoutMs?: number;
  metadata?: Record<string, unknown>;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  fetchResponse?: GeneratedMediaResponseFactory;
}): Promise<GeneratedVideoAsset> {
  return await downloadGeneratedMediaAsset({
    url: params.url,
    timeoutMs: params.timeoutMs,
    defaultTimeoutMs: params.defaultTimeoutMs,
    fetchFn: params.fetchFn,
    provider: params.provider,
    label: params.label,
    requestFailedMessage: params.requestFailedMessage,
    dispatcherPolicy: params.dispatcherPolicy,
    fetchResponse: params.fetchResponse,
    readAsset: async ({ handle, deadline, timeoutMs }) => {
      const asset = await readGeneratedVideoAsset(handle.response, {
        label: params.label,
        maxBytes: params.maxBytes,
        index: params.index,
        validateBinaryResponse: params.validateBinaryResponse,
        overflowUrl: params.overflowUrl,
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
    },
  });
}

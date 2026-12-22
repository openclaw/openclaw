import { maxBytesForKind } from "@openclaw/media-core/constants";
import { extensionForMime } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readProviderBinaryResponse } from "../agents/provider-http-errors.js";
import { readResponseWithLimit } from "../infra/http-body.js";
import type { PinnedDispatcherPolicy } from "../infra/net/ssrf.js";
import {
  collectRequestHeaderSecretValues,
  createNormalizedSecretRedactor,
} from "../infra/request-header-secrets.js";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  fetchProviderDownload,
  type ProviderOperationDeadline,
  type ProviderOperationTimeoutMs,
} from "../media-understanding/shared.js";
import type { GeneratedVideoAsset } from "../video-generation/types.js";

type GeneratedVideoResponseHandle = {
  response: Response;
  release?: () => Promise<void>;
};

type GeneratedVideoResponseFactory = (params: {
  deadline: ProviderOperationDeadline;
  timeoutMs: () => number;
}) => Promise<GeneratedVideoResponseHandle>;

function canShareVideoUrl(value: string, providerHeaders?: HeadersInit): boolean {
  const url = URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    return false;
  }
  for (const name of url.searchParams.keys()) {
    if (/^(?:key|(?:x[-_](?:goog[-_])?)?api[-_]?key)$/iu.test(name)) {
      return false;
    }
  }
  const secrets = collectRequestHeaderSecretValues(providerHeaders ?? {});
  return createNormalizedSecretRedactor(secrets)(value) === value;
}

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
    if (
      exceededMaxBytes &&
      params.overflowUrl &&
      canShareVideoUrl(params.overflowUrl, params.readOptions?.requestHeaders)
    ) {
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
  chunkTimeoutMs?: number;
  metadata?: Record<string, unknown>;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  providerHeaders?: Headers;
  fetchResponse?: GeneratedVideoResponseFactory;
  overflowUrl?: string;
}): Promise<GeneratedVideoAsset> {
  const deadline = createProviderOperationDeadline({
    timeoutMs: params.timeoutMs,
    label: params.label,
  });
  const timeoutMs = createProviderOperationTimeoutResolver({
    deadline,
    defaultTimeoutMs: deadline.timeoutMs ?? params.defaultTimeoutMs,
  });
  const handle = params.fetchResponse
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
    const asset = await readGeneratedVideoAsset(handle.response, {
      label: params.label,
      maxBytes: params.maxBytes,
      index: params.index,
      overflowUrl: params.fetchResponse ? params.overflowUrl : params.url,
      validateBinaryResponse: params.validateBinaryResponse,
      readOptions: {
        requestHeaders: params.providerHeaders,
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
  } finally {
    await handle.release?.();
  }
}

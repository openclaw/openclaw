import { getFileExtension } from "@openclaw/media-core/mime";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  fetchWithRuntimeDispatcherOrMockedGlobal,
  type DispatcherAwareRequestInit,
} from "../infra/net/runtime-fetch.js";
import { MediaFetchError, saveRemoteMedia, type FetchLike } from "./fetch.js";
import type { SavedMedia } from "./store.js";

const getRemoteMediaTimeoutMs = () => resolveTimeoutMs("media.store-remote.remote-media", 30_000);

const fetchWithoutIgnoredBody: FetchLike = async (input, init) => {
  const response = await fetchWithRuntimeDispatcherOrMockedGlobal(
    input,
    init as DispatcherAwareRequestInit,
  );
  if (response.ok) {
    return response;
  }
  void response.body?.cancel().catch(() => undefined);
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

export async function saveRemoteMediaForStore(params: {
  source: string;
  headers?: Record<string, string>;
  subdir: string;
  maxBytes: number;
  abortSignal?: AbortSignal;
  createTooLargeError?: (responseContentType: string | null) => Error;
}): Promise<SavedMedia> {
  let responseContentType: string | null = null;
  const { id, path, size, contentType } = await saveRemoteMedia({
    url: params.source,
    fetchImpl: async (input, init) => {
      const response = await fetchWithoutIgnoredBody(input, init);
      responseContentType = response.headers.get("content-type");
      return response;
    },
    requestInit: { headers: params.headers, signal: params.abortSignal },
    filePathHint: params.source,
    originalFilename: `_${getFileExtension(params.source) ?? ""}`,
    maxBytes: params.maxBytes,
    maxRedirects: 5,
    responseHeaderTimeoutMs: getRemoteMediaTimeoutMs(),
    readIdleTimeoutMs: getRemoteMediaTimeoutMs(),
    subdir: params.subdir,
  }).catch((error: unknown) => {
    throw params.createTooLargeError &&
      error instanceof MediaFetchError &&
      error.code === "max_bytes"
      ? params.createTooLargeError(responseContentType)
      : error;
  });
  return { id, path, size, contentType };
}

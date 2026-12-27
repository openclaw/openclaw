import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { buildTimeoutAbortSignal } from "openclaw/plugin-sdk/extension-shared";
import {
  captureChannelReadAuthority,
  captureEffectAuthority,
} from "openclaw/plugin-sdk/fetch-runtime";
import { parseMediaContentLength } from "openclaw/plugin-sdk/media-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import {
  fetchWithRuntimeDispatcherOrMockedGlobal,
  type DispatcherAwareRequestInit,
} from "openclaw/plugin-sdk/runtime-fetch";
import {
  closeDispatcher,
  createPinnedDispatcher,
  resolvePinnedHostnameWithPolicy,
  type SsrFPolicy,
  type PinnedDispatcherPolicy,
} from "openclaw/plugin-sdk/ssrf-dispatcher";
import { MatrixMediaSizeLimitError } from "../media-errors.js";

class MatrixSdkAuthorityError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Matrix request authority expired", { cause });
    this.name = "AbortError";
  }
}

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

const MATRIX_JSON_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

const MATRIX_SDK_RESPONSE_MAX_BYTES = 64 * 1024 * 1024;

type QueryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Array<string | number | boolean | null | undefined>;

export type QueryParams = Record<string, QueryValue> | null | undefined;

function normalizeEndpoint(endpoint: string): string {
  if (!endpoint) {
    return "/";
  }
  return endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
}

function applyQuery(url: URL, qs: QueryParams): void {
  if (!qs) {
    return;
  }
  for (const [key, rawValue] of Object.entries(qs)) {
    if (rawValue === undefined || rawValue === null) {
      continue;
    }
    if (Array.isArray(rawValue)) {
      for (const item of rawValue) {
        if (item === undefined || item === null) {
          continue;
        }
        url.searchParams.append(key, String(item));
      }
      continue;
    }
    url.searchParams.set(key, String(rawValue));
  }
}

function isRedirectStatus(statusCode: number): boolean {
  return statusCode >= 300 && statusCode < 400;
}

const MATRIX_STATE_AFTER_SYNC_PARAM = "use_state_after";

function resolveMatrixSdkUrl(resource: RequestInfo | URL): URL {
  const url = new URL(resource instanceof Request ? resource.url : resource);
  if (url.pathname.endsWith("/sync") && url.searchParams.has(MATRIX_STATE_AFTER_SYNC_PARAM)) {
    url.searchParams.delete(MATRIX_STATE_AFTER_SYNC_PARAM);
  }
  return url;
}

async function consumeMatrixResponse<T>(
  response: Response,
  release: () => Promise<void>,
  options: {
    maxBytes: number;
    createSizeError: (size: number) => Error;
    assertCurrent?: () => void;
    readOptions?: Parameters<typeof readResponseWithLimit>[2];
  },
  project: (buffer: Buffer) => T,
): Promise<T> {
  try {
    const contentLength = response.headers.get("content-length");
    if (contentLength) {
      try {
        const length = parseMediaContentLength(contentLength);
        if (!(length === null || length <= options.maxBytes)) {
          throw options.createSizeError(length);
        }
      } catch (error) {
        await response.body?.cancel(error).catch(() => undefined);
        throw error;
      }
    }
    const buffer = await readResponseWithLimit(response, options.maxBytes, {
      ...options.readOptions,
      onOverflow: ({ size }) => options.createSizeError(size),
    });
    options.assertCurrent?.();
    return project(buffer);
  } finally {
    try {
      await release();
    } finally {
      options.assertCurrent?.();
    }
  }
}

async function fetchWithMatrixGuardedRedirects(params: {
  url: string;
  init?: RequestInit;
  signal?: AbortSignal;
  timeoutMs?: number;
  ssrfPolicy?: SsrFPolicy;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  assertCurrent?: () => void;
  beforeDispatch?: () => Promise<void> | undefined;
  assertSendCurrent?: () => void;
}): Promise<{ response: Response; release: () => Promise<void> }> {
  const effect = captureEffectAuthority();
  const assertDispatchCurrent = () => {
    params.assertCurrent?.();
    params.assertSendCurrent?.();
  };
  assertDispatchCurrent();
  let currentUrl = new URL(params.url);
  let method = (params.init?.method ?? "GET").toUpperCase();
  let body = params.init?.body;
  let headers = new Headers(params.init?.headers ?? {});
  const maxRedirects = 5;
  const visited = new Set<string>();
  const { signal, cleanup } = buildTimeoutAbortSignal({
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    operation: "matrix.guarded-redirect-fetch",
    url: params.url,
  });

  let dispatched = false;
  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    let dispatcher: ReturnType<typeof createPinnedDispatcher> | undefined;
    try {
      assertDispatchCurrent();
      signal?.throwIfAborted();
      const pinned = await resolvePinnedHostnameWithPolicy(currentUrl.hostname, {
        policy: params.ssrfPolicy,
        signal,
      });
      dispatcher = createPinnedDispatcher(pinned, params.dispatcherPolicy, params.ssrfPolicy);
      assertDispatchCurrent();
      signal?.throwIfAborted();
      await params.beforeDispatch?.();
      const fetchUrl = currentUrl.toString();
      const requestInit: DispatcherAwareRequestInit = {
        ...params.init,
        method,
        body,
        headers,
        redirect: "manual",
        signal,
        dispatcher,
      };
      let entered = false;
      const response = await effect
        .initiate(() => {
          entered = true;
          assertDispatchCurrent();
          signal?.throwIfAborted();
          dispatched = true;
          return fetchWithRuntimeDispatcherOrMockedGlobal(fetchUrl, requestInit);
        })
        .catch((error: unknown) => {
          if (!entered) {
            throw new MatrixSdkAuthorityError(error);
          }
          throw error;
        });

      if (!isRedirectStatus(response.status)) {
        return {
          response,
          release: async () => {
            cleanup();
            await closeDispatcher(dispatcher);
          },
        };
      }

      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Matrix redirect missing location header (${currentUrl.toString()})`);
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== currentUrl.protocol) {
        throw new Error(
          `Blocked cross-protocol redirect (${currentUrl.protocol} -> ${nextUrl.protocol})`,
        );
      }

      const nextUrlString = nextUrl.toString();
      if (visited.has(nextUrlString)) {
        throw new Error("Redirect loop detected");
      }
      visited.add(nextUrlString);

      if (nextUrl.origin !== currentUrl.origin) {
        headers = new Headers(headers);
        headers.delete("authorization");
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          method !== "GET" &&
          method !== "HEAD")
      ) {
        method = "GET";
        body = undefined;
        headers = new Headers(headers);
        headers.delete("content-type");
        headers.delete("content-length");
      }

      void response.body?.cancel().catch(() => undefined);
      await closeDispatcher(dispatcher);
      currentUrl = nextUrl;
    } catch (error) {
      cleanup();
      await closeDispatcher(dispatcher);
      if (!dispatched) {
        if (error instanceof PlatformMessageNotDispatchedError) {
          throw error;
        }
        const rejected = new PlatformMessageNotDispatchedError(
          error instanceof Error ? error.message : "Matrix request rejected before dispatch",
          { cause: error },
        );
        if (error instanceof Error && error.name === "AbortError") {
          rejected.name = "AbortError";
        }
        throw rejected;
      }
      if (error instanceof PlatformMessageNotDispatchedError) {
        throw new AggregateError(
          [error, new Error("An earlier Matrix request crossed the fetch boundary")],
          error.message,
          { cause: error },
        );
      }
      throw error;
    }
  }

  cleanup();
  throw new Error(`Too many redirects while requesting ${params.url}`);
}

export function createMatrixGuardedFetch(params: {
  ssrfPolicy?: SsrFPolicy;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  captureRequestAuthority?: () => (() => void) | undefined;
  captureSendCurrentness?: (
    resource: RequestInfo | URL,
    init?: RequestInit,
  ) => (() => void) | undefined;
  signal?: AbortSignal;
  captureRequestSignal?: () => AbortSignal | undefined;
  captureSendSignal?: () => AbortSignal | undefined;
  beforeRequest?: (resource: RequestInfo | URL, init?: RequestInit) => Promise<void> | undefined;
}): typeof fetch {
  return (async (resource: RequestInfo | URL, init?: RequestInit) => {
    const authority = params.captureRequestAuthority?.() ?? captureChannelReadAuthority();
    const assertCurrent = authority
      ? () => {
          try {
            authority();
          } catch (error) {
            throw new MatrixSdkAuthorityError(error);
          }
        }
      : undefined;
    const assertSendCurrent = params.captureSendCurrentness?.(resource, init);
    assertCurrent?.();
    const url = resolveMatrixSdkUrl(resource);
    const { signal, ...requestInit } = init ?? {};
    // Each key claim belongs to one encryption attempt. Key queries and uploads
    // can serve other rooms, and canceling a dispatched send can lose its receipt.
    const claimSignal =
      requestInit.method === "POST" && url.pathname.endsWith("/_matrix/client/v3/keys/claim")
        ? params.captureSendSignal?.()
        : undefined;
    const signals = [params.signal, signal, params.captureRequestSignal?.(), claimSignal].filter(
      (candidate): candidate is AbortSignal => candidate != null,
    );
    const requestSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    const beforeRequest = params.beforeRequest;
    try {
      const { response, release } = await fetchWithMatrixGuardedRedirects({
        url: url.href,
        init: requestInit,
        signal: requestSignal,
        assertCurrent,
        assertSendCurrent,
        ssrfPolicy: params.ssrfPolicy,
        dispatcherPolicy: params.dispatcherPolicy,
        beforeDispatch: beforeRequest ? () => beforeRequest(resource, init) : undefined,
      });

      return await consumeMatrixResponse(
        response,
        release,
        {
          maxBytes: MATRIX_SDK_RESPONSE_MAX_BYTES,
          createSizeError: (size) =>
            new Error(
              `Matrix SDK response exceeds size limit (${size} bytes > ${MATRIX_SDK_RESPONSE_MAX_BYTES} bytes)`,
            ),
          assertCurrent,
        },
        (body) => {
          const bufferedBody = Uint8Array.from(body);
          const bufferedResponse = new Response(bufferedBody, {
            status: response.status,
            statusText: response.statusText,
            headers: new Headers(response.headers),
          });
          Object.defineProperty(bufferedResponse, "url", {
            value: response.url || url.href,
            configurable: true,
          });
          return bufferedResponse;
        },
      );
    } catch (error) {
      if (claimSignal?.aborted) {
        // The scheduler stops SDK retries with AbortError and preserves the caller's reason.
        assertSendCurrent?.();
      }
      throw error;
    }
  }) as typeof fetch;
}

export async function performMatrixRequest(params: {
  homeserver: string;
  accessToken: string;
  method: HttpMethod;
  endpoint: string;
  qs?: QueryParams;
  body?: unknown;
  timeoutMs: number;
  raw?: boolean;
  maxBytes?: number;
  readIdleTimeoutMs?: number;
  ssrfPolicy?: SsrFPolicy;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  allowAbsoluteEndpoint?: boolean;
  assertCurrent?: () => void;
  assertSendCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<{ response: Response; text: string; buffer: Buffer }> {
  const assertCurrent = params.assertCurrent ?? captureChannelReadAuthority();
  assertCurrent?.();
  const isAbsoluteEndpoint =
    params.endpoint.startsWith("http://") || params.endpoint.startsWith("https://");
  if (isAbsoluteEndpoint && params.allowAbsoluteEndpoint !== true) {
    throw new Error(
      `Absolute Matrix endpoint is blocked by default: ${params.endpoint}. Set allowAbsoluteEndpoint=true to opt in.`,
    );
  }

  const baseUrl = isAbsoluteEndpoint
    ? new URL(params.endpoint)
    : new URL(`${params.homeserver.replace(/\/+$/u, "")}${normalizeEndpoint(params.endpoint)}`);
  applyQuery(baseUrl, params.qs);

  const headers = new Headers();
  headers.set("Accept", params.raw ? "*/*" : "application/json");
  if (params.accessToken) {
    headers.set("Authorization", `Bearer ${params.accessToken}`);
  }

  let body: BodyInit | undefined;
  if (params.body !== undefined) {
    if (
      params.body instanceof Uint8Array ||
      params.body instanceof ArrayBuffer ||
      typeof params.body === "string"
    ) {
      body = params.body as BodyInit;
    } else {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(params.body);
    }
  }

  const { response, release } = await fetchWithMatrixGuardedRedirects({
    url: baseUrl.toString(),
    init: {
      method: params.method,
      headers,
      body,
    },
    timeoutMs: params.timeoutMs,
    ssrfPolicy: params.ssrfPolicy,
    dispatcherPolicy: params.dispatcherPolicy,
    assertCurrent,
    assertSendCurrent: params.assertSendCurrent,
    signal: params.signal,
  });

  const maxBytes =
    params.maxBytes ??
    (params.raw ? MATRIX_SDK_RESPONSE_MAX_BYTES : MATRIX_JSON_RESPONSE_MAX_BYTES);
  return await consumeMatrixResponse(
    response,
    release,
    {
      maxBytes,
      createSizeError: (size) =>
        params.raw
          ? new MatrixMediaSizeLimitError(
              `Matrix media exceeds configured size limit (${size} bytes > ${maxBytes} bytes)`,
            )
          : new Error(
              `Matrix JSON response exceeds configured size limit (${size} bytes > ${maxBytes} bytes)`,
            ),
      assertCurrent,
      readOptions: {
        chunkTimeoutMs: params.readIdleTimeoutMs,
        onIdleTimeout: ({ chunkTimeoutMs }) =>
          new Error(
            `${params.raw ? "Matrix media download" : "Matrix JSON response"} stalled: no data received for ${chunkTimeoutMs}ms`,
          ),
      },
    },
    (buffer) => ({ response, text: buffer.toString("utf8"), buffer }),
  );
}

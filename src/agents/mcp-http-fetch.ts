import fs from "node:fs";
import type { FetchLike } from "@modelcontextprotocol/client";
import {
  collectErrorGraphCandidates,
  extractErrorCodeOrErrno,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { captureMcpTrace } from "../infra/diagnostic-trace-propagation.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { wrapGuardedBodyStream } from "../infra/net/guarded-body-stream.js";
import {
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
  type PinnedDispatcherPolicy,
} from "../infra/net/ssrf.js";
import { globalUndiciStreamTimeoutMs } from "../infra/net/undici-dispatcher-options.js";
import { loadUndiciRuntimeDeps } from "../infra/net/undici-runtime.js";
import { beginMcpHttpRequest } from "./mcp-http-request-progress.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";
import { fetchWithProviderHttpGuard } from "./provider-transport-dispatcher-pool.js";

const MCP_HTTP_MAX_REDIRECTS = 20;

const UNREACHABLE_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export type McpServerAnswers = { unavailable?: boolean; final?: boolean };

function recordAnswer(answers: McpServerAnswers | undefined, unavailable: boolean): void {
  if (answers && !answers.final) {
    answers.unavailable = answers.unavailable !== false && unavailable;
  }
}

function isUnreachableError(error: unknown): boolean {
  return collectErrorGraphCandidates(error, readErrorCauses).some((candidate) =>
    UNREACHABLE_ERROR_CODES.has(extractErrorCodeOrErrno(candidate) ?? ""),
  );
}

type McpHttpFetchParams = {
  preserveHostHeader?: boolean;
  maxRedirects?: number;
  returnRedirectResponse?: boolean;
  sslVerify?: boolean;
  clientCert?: string;
  clientKey?: string;
  resourceUrl?: string;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  beforeRequest?: () => void;
  observeAuthorization?: (value: string) => void;
  answers?: McpServerAnswers;
  dedicatedConnection?: boolean;
  propagateTraceState?: boolean;
};

type McpOAuthHttpFetchParams = McpHttpFetchParams & {
  resourceUrl: string;
  headers?: Record<string, string>;
};

function resolveFetchRequest(input: RequestInfo | URL, init?: RequestInit) {
  if (input instanceof Request) {
    const request = new Request(input, init);
    const body = request.body ?? undefined;
    return {
      url: request.url,
      signal: request.signal,
      init: {
        method: request.method,
        headers: request.headers,
        body,
        redirect: request.redirect,
        ...(body ? ({ duplex: "half" } as const) : {}),
      } satisfies RequestInit & { duplex?: "half" },
    };
  }
  const { signal, ...requestInit } = init ?? {};
  return {
    url: input instanceof URL ? input.toString() : input,
    signal: signal ?? undefined,
    init: init ? requestInit : undefined,
  };
}

function withMcpTrace(
  url: string | URL,
  init: RequestInit | undefined,
  origin: string,
  includeState: boolean,
) {
  if (init?.method?.toUpperCase() !== "POST" || new URL(url).origin !== origin) {
    return init;
  }
  const headers = new Headers(init.headers);
  if (headers.has("traceparent")) {
    return init;
  }
  const trace = captureMcpTrace(includeState, headers.get("mcp-method"));
  if (!trace) {
    return init;
  }
  headers.set("traceparent", trace.traceparent);
  if (trace.tracestate && !headers.has("tracestate")) {
    headers.set("tracestate", trace.tracestate);
  }
  return { ...init, headers };
}

function buildMcpHttpFetchWithRedirectPolicy(
  params: McpHttpFetchParams,
  redirectPolicy: "replay" | "reject",
  propagateTraceparent = false,
): FetchLike {
  const needsCustomDispatcher =
    params.sslVerify === false || Boolean(params.clientCert || params.clientKey);
  const scopedOrigin = params.resourceUrl ? new URL(params.resourceUrl).origin : undefined;
  const policy = params.resourceUrl
    ? ssrfPolicyFromHttpBaseUrlAllowedOrigin(params.resourceUrl)
    : undefined;
  const guardedFetch = params.dedicatedConnection ? fetchWithSsrFGuard : fetchWithProviderHttpGuard;

  async function fetchWithUndiciGuard(
    input: RequestInfo | URL,
    init?: RequestInit & { dispatcher?: import("undici").Dispatcher },
  ): Promise<Response> {
    const url = input instanceof Request ? input.url : input;
    let requestInit: (RequestInit & { dispatcher?: import("undici").Dispatcher }) | undefined =
      propagateTraceparent && scopedOrigin
        ? withMcpTrace(url, init, scopedOrigin, params.propagateTraceState === true)
        : init;
    const host = params.preserveHostHeader ? new Headers(init?.headers).get("host") : null;
    if (host && init?.dispatcher && new URL(url).origin === scopedOrigin) {
      const resource = new URL(url);
      const dispatcher = init.dispatcher.compose(
        (dispatch) => (options, handler) =>
          dispatch(
            {
              ...options,
              ...(resource.protocol === "https:"
                ? { servername: resource.hostname.replace(/^\[|\]$/gu, "") }
                : {}),
              headers: Array.isArray(options.headers)
                ? [...options.headers, "host", host]
                : options.headers && Symbol.iterator in options.headers
                  ? { ...Object.fromEntries(options.headers), host }
                  : { ...options.headers, host },
            },
            handler,
          ),
      );
      requestInit = { ...requestInit, dispatcher };
    }
    const { fetch } = loadUndiciRuntimeDeps();
    return (await fetch(url, requestInit as Parameters<typeof fetch>[1])) as unknown as Response;
  }

  let customConnect: Record<string, unknown> | undefined;
  const resolveCustomDispatcherPolicy = (url: URL): PinnedDispatcherPolicy | undefined => {
    if (!needsCustomDispatcher || !scopedOrigin || url.origin !== scopedOrigin) {
      return undefined;
    }
    customConnect ??= {
      ...(params.sslVerify === false ? { rejectUnauthorized: false } : {}),
      ...(params.clientCert ? { cert: fs.readFileSync(params.clientCert, "utf-8") } : {}),
      ...(params.clientKey ? { key: fs.readFileSync(params.clientKey, "utf-8") } : {}),
    };
    return { mode: "direct", connect: customConnect };
  };

  return async (url, init) => {
    const progress = beginMcpHttpRequest(init);
    const request = resolveFetchRequest(url, init);
    const headers = request.init?.headers;
    if (params.observeAuthorization && headers) {
      const authorization = (headers instanceof Headers ? headers : new Headers(headers)).get(
        "authorization",
      );
      if (authorization) {
        params.observeAuthorization(authorization);
      }
    }
    const guardedFetchOptions = {
      outboundHttpFamily: "mcp" as const,
      url: request.url,
      init: request.init,
      fetchImpl: progress
        ? (input: RequestInfo | URL, options?: RequestInit) => {
            progress.started = true;
            return fetchWithUndiciGuard(input, options);
          }
        : fetchWithUndiciGuard,
      onResponse: (status: number) => {
        if (progress) {
          progress.receivedResponse = true;
        }
        recordAnswer(params.answers, status === 401 || status === 403 || status >= 500);
      },
      maxRedirects: params.maxRedirects ?? MCP_HTTP_MAX_REDIRECTS,
      returnRedirectResponse: params.returnRedirectResponse,
      ...(redirectPolicy === "reject"
        ? { rejectCrossOriginUnsafeRedirectReplay: true }
        : { allowCrossOriginUnsafeRedirectReplay: true }),
      auditContext: "mcp-http",
      useEnvProxyForEligibleUrls: true,
      beforeRequest: params.beforeRequest,
      streamTimeoutMs:
        params.requestTimeoutMs === undefined
          ? undefined
          : Math.max(params.requestTimeoutMs, globalUndiciStreamTimeoutMs ?? 300_000),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(policy ? { policy } : {}),
      ...(needsCustomDispatcher ? { resolveDispatcherPolicy: resolveCustomDispatcherPolicy } : {}),
    };
    const { response, release, refreshTimeout } = await guardedFetch(guardedFetchOptions).catch(
      (error: unknown) => {
        if (!request.signal?.aborted) {
          recordAnswer(params.answers, isUnreachableError(error));
        }
        throw error;
      },
    );
    if (!response.body) {
      void release();
    }
    return new Response(
      response.body
        ? wrapGuardedBodyStream({ body: response.body, cleanup: release, refreshTimeout })
        : null,
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      },
    );
  };
}

export function buildMcpHttpFetch(
  params: McpHttpFetchParams & { propagateTraceparent?: boolean },
): FetchLike {
  return buildMcpHttpFetchWithRedirectPolicy(params, "replay", params.propagateTraceparent);
}

export function buildMcpOAuthHttpFetch(params: McpOAuthHttpFetchParams): FetchLike {
  const { headers, ...fetchParams } = params;
  return withSameOriginMcpHttpHeaders({
    fetchFn: buildMcpHttpFetchWithRedirectPolicy(fetchParams, "reject"),
    headers: withoutMcpAuthorizationHeader(headers),
    resourceUrl: params.resourceUrl,
  });
}

export function withoutMcpAuthorizationHeader(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const entries = Object.entries(headers).filter(([key]) => key.toLowerCase() !== "authorization");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function withSameOriginMcpHttpHeaders(params: {
  fetchFn: FetchLike;
  headers: Record<string, string> | undefined;
  resourceUrl: string;
}): FetchLike {
  if (!params.headers || Object.keys(params.headers).length === 0) {
    return params.fetchFn;
  }
  const resourceOrigin = new URL(params.resourceUrl).origin;
  return (url, init) => {
    if (new URL(url).origin !== resourceOrigin) {
      return params.fetchFn(url, init);
    }
    const headers = new Headers(params.headers);
    for (const [key, value] of new Headers(init?.headers)) {
      headers.set(key, value);
    }
    return params.fetchFn(url, { ...(init as RequestInit), headers });
  };
}

export function buildMcpOAuthAuthorizationFetch(
  config: ResolvedHttpMcpTransportConfig,
  beforeRequest?: () => void,
): FetchLike {
  return buildMcpOAuthHttpFetch({
    sslVerify: config.sslVerify,
    clientCert: config.clientCert,
    clientKey: config.clientKey,
    resourceUrl: config.url,
    timeoutMs: config.requestTimeoutMs,
    beforeRequest,
    headers: config.headers,
  });
}

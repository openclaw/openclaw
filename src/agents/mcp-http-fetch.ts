/**
 * MCP HTTP fetch wrappers.
 * Adds SSRF protection, scoped TLS/client-cert dispatchers, response cleanup,
 * and same-origin header handling around the MCP SDK fetch contract.
 */
import fs from "node:fs";
import type { FetchLike } from "@modelcontextprotocol/client";
import { wrapGuardedBodyStream } from "../infra/net/guarded-body-stream.js";
import {
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
  type PinnedDispatcherPolicy,
} from "../infra/net/ssrf.js";
import { globalUndiciStreamTimeoutMs } from "../infra/net/undici-dispatcher-options.js";
import { loadUndiciRuntimeDeps } from "../infra/net/undici-runtime.js";
import { collectRequestHeaderSecretValues } from "../infra/request-header-secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { containsSecretSentinel, resolveSecretSentinel } from "../secrets/sentinel.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";
import { fetchWithProviderHttpGuard } from "./provider-transport-dispatcher-pool.js";

const fetchWithUndiciGuard = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> =>
  (await loadUndiciRuntimeDeps().fetch(
    input instanceof Request ? input.url : input,
    init as Parameters<ReturnType<typeof loadUndiciRuntimeDeps>["fetch"]>[1],
  )) as unknown as Response;

const MCP_HTTP_MAX_REDIRECTS = 20;

type McpHttpFetchParams = {
  sslVerify?: boolean;
  clientCert?: string;
  clientKey?: string;
  resourceUrl?: string;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  beforeRequest?: () => void;
  observeAuthorization?: (value: string) => void;
  observeSecretHeader?: (name: string, value: string) => void;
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

function buildMcpHttpFetchWithRedirectPolicy(
  params: McpHttpFetchParams,
  redirectPolicy: "replay" | "reject",
): FetchLike {
  const needsCustomDispatcher =
    params.sslVerify === false || Boolean(params.clientCert || params.clientKey);
  const scopedOrigin = params.resourceUrl ? new URL(params.resourceUrl).origin : undefined;
  const policy = params.resourceUrl
    ? ssrfPolicyFromHttpBaseUrlAllowedOrigin(params.resourceUrl)
    : undefined;

  const fetchImpl: typeof fetchWithUndiciGuard = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const headers = new Headers(init?.headers);
    let protectedHeaders = false;
    for (const [name, value] of Array.from(headers)) {
      if (!containsSecretSentinel(value)) {
        continue;
      }
      protectedHeaders = true;
      if (!scopedOrigin) {
        throw new Error("MCP header credentials require a configured resource origin.");
      }
      if (new URL(url).origin !== scopedOrigin) {
        headers.delete(name);
        continue;
      }
      const resolved = resolveSecretSentinel(value);
      if (resolved === undefined) {
        throw new Error(
          "MCP header credential is unavailable; reload secrets before reconnecting.",
        );
      }
      try {
        headers.set(name, resolved);
        for (const secret of collectRequestHeaderSecretValues([[name, resolved]], {
          includeCookieComponents: true,
        })) {
          registerSecretValueForRedaction(secret);
        }
        params.observeSecretHeader?.(name, resolved);
      } catch {
        throw new Error("MCP header credential is not a valid HTTP header value.");
      }
    }
    return fetchWithUndiciGuard(input, protectedHeaders ? { ...init, headers } : init);
  };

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
      fetchImpl,
      maxRedirects: MCP_HTTP_MAX_REDIRECTS,
      ...(redirectPolicy === "reject"
        ? { rejectCrossOriginUnsafeRedirectReplay: true }
        : { allowCrossOriginUnsafeRedirectReplay: true }),
      auditContext: "mcp-http",
      useEnvProxyForEligibleUrls: true,
      beforeRequest: params.beforeRequest,
      // Keep Undici's existing stream default unless the MCP request needs longer.
      streamTimeoutMs:
        params.requestTimeoutMs === undefined
          ? undefined
          : Math.max(params.requestTimeoutMs, globalUndiciStreamTimeoutMs ?? 300_000),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(policy ? { policy } : {}),
      ...(needsCustomDispatcher ? { resolveDispatcherPolicy: resolveCustomDispatcherPolicy } : {}),
    };
    const { response, release, refreshTimeout } =
      await fetchWithProviderHttpGuard(guardedFetchOptions);
    if (!response.body) {
      void release();
    }
    // A body-less foreign Response exposes no bounded reader. Never materialize it
    // with text() or arrayBuffer() before the transport's response cap can apply.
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

/** Builds an MCP resource fetch with optional TLS/client-cert dispatcher support. */
export function buildMcpHttpFetch(params: McpHttpFetchParams): FetchLike {
  return buildMcpHttpFetchWithRedirectPolicy(params, "replay");
}

/** Builds an OAuth fetch with scoped resource headers and fail-closed redirect replay. */
export function buildMcpOAuthHttpFetch(params: McpOAuthHttpFetchParams): FetchLike {
  const { headers, ...fetchParams } = params;
  return withSameOriginMcpHttpHeaders({
    fetchFn: buildMcpHttpFetchWithRedirectPolicy(fetchParams, "reject"),
    headers: withoutMcpAuthorizationHeader(headers),
    resourceUrl: params.resourceUrl,
  });
}

/** Removes Authorization from MCP headers before forwarding to non-authorized paths. */
export function withoutMcpAuthorizationHeader(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const entries = Object.entries(headers).filter(([key]) => key.toLowerCase() !== "authorization");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Wraps MCP fetch so configured headers are applied only to the resource origin. */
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

/** OAuth discovery and token responses are short-lived, so the deadline covers their bodies. */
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

import fs from "node:fs";
import type { FetchLike } from "@modelcontextprotocol/client";
import { isHttpsOrHttpLoopback } from "@openclaw/net-policy/url-protocol";
import {
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { getActiveDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { formatPropagatedDiagnosticTraceparent } from "../infra/diagnostic-trace-propagation.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { wrapGuardedBodyStream } from "../infra/net/guarded-body-stream.js";
import {
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
  type PinnedDispatcherPolicy,
} from "../infra/net/ssrf.js";
import { globalUndiciStreamTimeoutMs } from "../infra/net/undici-dispatcher-options.js";
import { loadUndiciRuntimeDeps } from "../infra/net/undici-runtime.js";
import { inspectTlsCertificateError } from "../infra/tls-certificate-errors.js";
import type { McpOAuthConfig } from "./mcp-oauth-provider.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";
import { fetchWithProviderHttpGuard } from "./provider-transport-dispatcher-pool.js";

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
  dedicatedConnection?: boolean;
};

type McpOAuthHttpFetchParams = McpHttpFetchParams & {
  resourceUrl: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
};

export class McpOAuthTransportError extends Error {
  override name = "McpOAuthTransportError";

  constructor(
    message: string,
    readonly requestSent: boolean,
    options?: ErrorOptions & {
      reason?: "insecure-redirect" | "tls-certificate";
      requestMethod?: string;
    },
  ) {
    super(message, options);
    this.reason = options?.reason;
    this.requestMethod = options?.requestMethod;
  }

  readonly reason: "insecure-redirect" | "tls-certificate" | undefined;
  readonly requestMethod: string | undefined;
}

export function findMcpOAuthTransportError(error: unknown): McpOAuthTransportError | undefined {
  return collectErrorGraphCandidates(error, readErrorCauses).find(
    (candidate) => candidate instanceof McpOAuthTransportError,
  );
}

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

function withMcpTraceparent(url: string | URL, init: RequestInit | undefined, origin: string) {
  if (init?.method?.toUpperCase() !== "POST" || new URL(url).origin !== origin) {
    return init;
  }
  const headers = new Headers(init.headers);
  if (headers.has("traceparent")) {
    return init;
  }
  const parent = formatPropagatedDiagnosticTraceparent(getActiveDiagnosticTraceContext(), {
    requireSampledExport: true,
  });
  if (!parent) {
    return init;
  }
  headers.set("traceparent", parent);
  return { ...init, headers };
}

function buildMcpHttpFetchWithRedirectPolicy(
  params: McpHttpFetchParams,
  redirectPolicy: "replay" | "reject",
  propagateTraceparent = false,
  oauth?: McpOAuthConfig,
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
    init?: RequestInit,
  ): Promise<Response> {
    const url = input instanceof Request ? input.url : input;
    const requestInit =
      propagateTraceparent && scopedOrigin ? withMcpTraceparent(url, init, scopedOrigin) : init;
    const { fetch } = loadUndiciRuntimeDeps();
    return (await fetch(url, requestInit as Parameters<typeof fetch>[1])) as unknown as Response;
  }

  const issuer = typeof oauth?.issuer === "string" ? URL.parse(oauth.issuer) : null;
  const issuerIsServerRoot =
    params.resourceUrl !== undefined && issuer?.href === new URL("/", params.resourceUrl).href;

  const buildPreRegisteredClientTransport = (requestMethod: string) => {
    let requestSent = false;
    const refusal = (
      message: string,
      options: ErrorOptions & {
        reason: "insecure-redirect" | "tls-certificate";
        requestMethod?: string;
      },
    ) => {
      const error = new McpOAuthTransportError(message, requestSent, options);
      // For resource metadata, the MCP SDK rethrows only a TypeError. After any other error it
      // tries the server root as the issuer, which can succeed only if that issuer is configured.
      return issuerIsServerRoot ? error : new TypeError(message, { cause: error });
    };
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      try {
        const response = await fetchWithUndiciGuard(input, init);
        requestSent = true;
        return response;
      } catch (error) {
        const code = inspectTlsCertificateError(error)?.code;
        if (!code) {
          throw error;
        }
        throw refusal(
          `OpenClaw could not verify the TLS certificate of ${url.origin} (${code}) and sent no credentials there. ` +
            `Fix the certificate. If a private CA issued it, set NODE_EXTRA_CA_CERTS to that CA's PEM file before OpenClaw starts.` +
            (params.sslVerify === false
              ? " sslVerify: false does not cover this OAuth request."
              : ""),
          {
            cause: error,
            reason: "tls-certificate",
            requestMethod,
          },
        );
      }
    };
    return {
      fetch,
      validateRedirect(from: URL, to: URL) {
        if (isHttpsOrHttpLoopback(from) && !isHttpsOrHttpLoopback(to)) {
          throw refusal(
            "OAuth discovery was redirected from HTTPS to insecure HTTP. " +
              "Pre-registered OAuth discovery URLs must use https or http loopback. " +
              "Use an HTTPS discovery endpoint, or ask the provider for one.",
            { reason: "insecure-redirect" },
          );
        }
      },
    };
  };

  const allowsTlsOptOut = (url: string, method = "GET"): boolean =>
    params.sslVerify === false &&
    (oauth?.clientSecret === undefined ||
      (method.toUpperCase() === "GET" &&
        issuer !== null &&
        issuer.origin !== scopedOrigin &&
        issuer.origin !== new URL(url).origin));

  let clientIdentity: Record<string, unknown> | undefined;
  const resolveCustomDispatcherPolicy = (
    url: URL,
    skipVerification: boolean,
  ): PinnedDispatcherPolicy | undefined => {
    if (!needsCustomDispatcher || !scopedOrigin || url.origin !== scopedOrigin) {
      return undefined;
    }
    clientIdentity ??= {
      ...(params.clientCert ? { cert: fs.readFileSync(params.clientCert, "utf-8") } : {}),
      ...(params.clientKey ? { key: fs.readFileSync(params.clientKey, "utf-8") } : {}),
    };
    return {
      mode: "direct",
      connect: { ...clientIdentity, ...(skipVerification ? { rejectUnauthorized: false } : {}) },
    };
  };

  return async (url, init) => {
    const request = resolveFetchRequest(url, init);
    const preRegisteredClientTransport = oauth?.clientId
      ? buildPreRegisteredClientTransport(request.init?.method?.toUpperCase() ?? "GET")
      : undefined;
    const headers = request.init?.headers;
    if (params.observeAuthorization && headers) {
      const authorization = (headers instanceof Headers ? headers : new Headers(headers)).get(
        "authorization",
      );
      if (authorization) {
        params.observeAuthorization(authorization);
      }
    }
    const skipVerification = allowsTlsOptOut(request.url, request.init?.method);
    const guardedFetchOptions = {
      outboundHttpFamily: "mcp" as const,
      url: request.url,
      init: request.init,
      fetchImpl: preRegisteredClientTransport?.fetch ?? fetchWithUndiciGuard,
      maxRedirects: MCP_HTTP_MAX_REDIRECTS,
      ...(preRegisteredClientTransport
        ? { validateRedirect: preRegisteredClientTransport.validateRedirect }
        : {}),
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
      ...(needsCustomDispatcher
        ? {
            resolveDispatcherPolicy: (target: URL) =>
              resolveCustomDispatcherPolicy(target, skipVerification),
          }
        : {}),
    };
    const { response, release, refreshTimeout } = await guardedFetch(guardedFetchOptions);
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
  const { headers, oauth, ...fetchParams } = params;
  return withSameOriginMcpHttpHeaders({
    fetchFn: buildMcpHttpFetchWithRedirectPolicy(fetchParams, "reject", false, oauth),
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
    oauth: config.oauth,
  });
}

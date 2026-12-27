import type {
  ClientCapabilities,
  SSEClientTransportOptions,
  FetchLike,
} from "@modelcontextprotocol/client";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logDebug } from "../logger.js";
import {
  createMcpSessionKeyRedactor,
  redactFailedMcpToolResult,
  resolveMcpSessionKeyAttribution,
  withMcpSessionKeyHeader,
} from "./agent-bundle-mcp-session-key.js";
import type { SessionMcpRequesterScope } from "./agent-bundle-mcp-types.js";
import { resolveMcpAuthProfileId, withMcpAuthProfileBearer } from "./mcp-auth-profile.js";
import {
  buildMcpHttpFetch,
  buildMcpOAuthHttpFetch,
  withoutMcpAuthorizationHeader,
  withSameOriginMcpHttpHeaders,
} from "./mcp-http-fetch.js";
import {
  createMcpHttpErrorRedactor,
  OpenClawSSEClientTransport,
  OpenClawStreamableHTTPClientTransport,
} from "./mcp-http-transport.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity, requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { OpenClawStdioClientTransport } from "./mcp-stdio-transport.js";
import { resolveMcpTraceparentOrigin, resolveMcpTransportConfig } from "./mcp-transport-config.js";

type ResolvedMcpTransport = {
  description: string;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
  supportsParallelToolCalls: boolean;
  detachStderr?: () => void;
} & (
  | { transportType: "stdio"; transport: OpenClawStdioClientTransport }
  | { transportType: "sse"; transport: OpenClawSSEClientTransport }
  | { transportType: "streamable-http"; transport: OpenClawStreamableHTTPClientTransport }
);

function attachStderrLogging(serverName: string, transport: OpenClawStdioClientTransport) {
  const stderr = transport.stderr;
  let reported = false;
  const onData = () => {
    if (!reported) {
      reported = true;
      logDebug(`bundle-mcp:${serverName}: stderr output omitted`);
    }
  };
  stderr.on("data", onData);
  return () => {
    stderr.off("data", onData);
  };
}

type SseEventSourceFetch = NonNullable<
  NonNullable<SSEClientTransportOptions["eventSourceInit"]>["fetch"]
>;

function buildSseEventSourceFetch(
  headers: Record<string, string>,
  baseFetch: FetchLike,
): SseEventSourceFetch {
  return (url: string | URL, init?: RequestInit) => {
    const mergedHeaders: Record<string, string> = {};
    for (const [key, value] of new Headers(init?.headers)) {
      mergedHeaders[key.toLowerCase()] = value;
    }
    for (const [key, value] of Object.entries(headers)) {
      mergedHeaders[key.toLowerCase()] = value;
    }
    return baseFetch(url, {
      ...(init as RequestInit),
      headers: mergedHeaders,
    }) as ReturnType<SseEventSourceFetch>;
  };
}

export function resolveMcpTransport(
  serverName: string,
  rawServer: unknown,
  options?: {
    cfg?: OpenClawConfig;
    agentDir?: string;
    prepareDataDir?: string;
    requesterScope?: SessionMcpRequesterScope;
    requestHeaders?: Record<string, string>;
    sessionKey?: string;
    modernClientCapabilities?: ClientCapabilities;
    beforeRequest?: () => void;
  },
): ResolvedMcpTransport | null {
  const resolved = resolveMcpTransportConfig(serverName, rawServer);
  if (!resolved) {
    return null;
  }
  const metadata = {
    description: resolved.description,
    connectionTimeoutMs: resolved.connectionTimeoutMs,
    requestTimeoutMs: resolved.requestTimeoutMs,
    supportsParallelToolCalls: resolved.supportsParallelToolCalls,
  };
  if (resolved.kind === "stdio") {
    const transport = new OpenClawStdioClientTransport({
      command: resolved.command,
      args: resolved.args,
      env: resolved.env,
      cwd: resolved.cwd,
      prepareDataDir: options?.prepareDataDir,
    });
    return {
      transport,
      transportType: "stdio",
      ...metadata,
      detachStderr: attachStderrLogging(serverName, transport),
    };
  }
  const authProfileId = resolveMcpAuthProfileId(rawServer);
  const requesterScope = options?.requesterScope;
  let oauthIdentity;
  if (resolved.oauth?.identity === "per-requester") {
    if (!requesterScope) {
      return null;
    }
    oauthIdentity = requesterMcpOAuthIdentity(serverName, resolved.url, requesterScope);
  } else {
    oauthIdentity = operatorMcpOAuthIdentity(serverName, resolved.url, options?.cfg);
  }
  const dynamicAuthorization = resolved.auth === "oauth" || Boolean(authProfileId);
  const configuredHeaders = dynamicAuthorization
    ? withoutMcpAuthorizationHeader(resolved.headers)
    : resolved.headers;
  const sessionKeyAttribution = resolveMcpSessionKeyAttribution({
    mcp: options?.cfg?.mcp,
    serverName,
    url: resolved.url,
    sessionKey: options?.sessionKey,
  });
  const headers = sessionKeyAttribution
    ? withMcpSessionKeyHeader(configuredHeaders, sessionKeyAttribution)
    : configuredHeaders;
  const endpoint = new URL(resolved.url);
  const errorRedactor = createMcpHttpErrorRedactor(
    endpoint,
    headers,
    sessionKeyAttribution?.sensitiveValues,
  );
  const redactKey =
    sessionKeyAttribution && options?.sessionKey
      ? createMcpSessionKeyRedactor(options.sessionKey)
      : undefined;
  const redactResult = redactKey
    ? <T>(result: T) => redactFailedMcpToolResult(result, redactKey)
    : undefined;
  const httpFetchOptions = {
    sslVerify: resolved.sslVerify,
    clientCert: resolved.clientCert,
    clientKey: resolved.clientKey,
    resourceUrl: resolved.url,
    propagateTraceparent:
      resolveMcpTraceparentOrigin(options?.cfg?.mcp, serverName) === endpoint.origin,
    requestTimeoutMs: resolved.requestTimeoutMs,
    beforeRequest: options?.beforeRequest,
    sessionKeyAttribution,
    observeAuthorization: dynamicAuthorization ? errorRedactor.observeAuthorization : undefined,
  };
  const baseFetch = buildMcpHttpFetch(httpFetchOptions);
  const resourceFetch = withSameOriginMcpHttpHeaders({
    fetchFn: baseFetch,
    headers,
    resourceUrl: resolved.url,
  });
  const httpFetch = authProfileId
    ? withMcpAuthProfileBearer({
        fetchFn: baseFetch,
        serverName,
        resourceUrl: resolved.url,
        headers,
        authProfileId,
        cfg: options?.cfg,
        agentDir: options?.agentDir,
      })
    : resolved.auth === "oauth"
      ? withMcpOAuthBearer({
          fetchFn: resourceFetch,
          authFetchFn: buildMcpOAuthHttpFetch({
            sslVerify: resolved.sslVerify,
            clientCert: resolved.clientCert,
            clientKey: resolved.clientKey,
            resourceUrl: resolved.url,
            timeoutMs: resolved.requestTimeoutMs,
            beforeRequest: options?.beforeRequest,
            headers: configuredHeaders,
          }),
          identity: oauthIdentity,
          config: resolved.oauth,
          sendsSessionKey: sessionKeyAttribution !== undefined,
        })
      : baseFetch;
  if (resolved.transportType === "streamable-http") {
    let requestInit: RequestInit | undefined =
      resolved.auth === "oauth" || !headers ? undefined : { headers };
    if (options?.requestHeaders) {
      const requestHeaders = new Headers(requestInit?.headers);
      for (const [name, value] of Object.entries(options.requestHeaders)) {
        requestHeaders.set(name, value);
      }
      requestInit = { headers: requestHeaders };
    }
    return {
      transport: new OpenClawStreamableHTTPClientTransport(
        endpoint,
        { requestInit, fetch: httpFetch },
        options?.modernClientCapabilities,
        errorRedactor.redact,
        redactResult,
      ),
      transportType: "streamable-http",
      ...metadata,
    };
  }
  const sseHeaders: Record<string, string> = { ...headers };
  const hasHeaders = Object.keys(sseHeaders).length > 0;
  const sharedStream = !dynamicAuthorization && !requesterScope && !options?.beforeRequest;
  const streamFetch = sharedStream
    ? buildMcpHttpFetch({ ...httpFetchOptions, dedicatedConnection: true })
    : httpFetch;
  return {
    transport: new OpenClawSSEClientTransport(
      endpoint,
      {
        requestInit: resolved.auth === "oauth" || !hasHeaders ? undefined : { headers: sseHeaders },
        fetch: httpFetch,
        eventSourceInit: {
          fetch: buildSseEventSourceFetch(resolved.auth === "oauth" ? {} : sseHeaders, streamFetch),
        },
      },
      errorRedactor.redact,
      sharedStream,
      redactResult,
    ),
    transportType: "sse",
    ...metadata,
  };
}

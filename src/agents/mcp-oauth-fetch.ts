import { extractWWWAuthenticateParams, type FetchLike } from "@modelcontextprotocol/client";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import type { McpOAuthConfig } from "./mcp-oauth.js";

type McpOAuthFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function withBearerHeader(init: RequestInit, accessToken: string): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${accessToken}`);
  return { ...init, headers };
}

async function toFetchInit(request: Request): Promise<RequestInit> {
  const body = request.body ? await request.arrayBuffer() : undefined;
  return {
    method: request.method,
    headers: request.headers,
    body,
    cache: request.cache,
    credentials: request.credentials,
    integrity: request.integrity,
    keepalive: request.keepalive,
    mode: request.mode,
    redirect: request.redirect,
    referrer: request.referrer,
    referrerPolicy: request.referrerPolicy,
    signal: request.signal,
  };
}

export function withMcpOAuthBearer(params: {
  fetchFn: FetchLike;
  authFetchFn: FetchLike;
  identity: McpOAuthIdentity;
  config?: McpOAuthConfig;
  unattributedFetchFn?: FetchLike;
}): McpOAuthFetch {
  const resourceOrigin = new URL(params.identity.serverUrl).origin;
  const readRejection = (response: Response) => {
    const challenge = extractWWWAuthenticateParams(response);
    const insufficientScope = response.status === 403 && challenge.error === "insufficient_scope";
    return response.status === 401 || insufficientScope
      ? { ...challenge, insufficientScope }
      : undefined;
  };
  const exchange = async (url: string, init: RequestInit) => {
    const response = await params.fetchFn(url, init);
    const rejection = readRejection(response);
    if (!rejection || !params.unattributedFetchFn) {
      return { response, rejection };
    }
    // A challenge can repeat the session key, and OAuth stores its values and follows them later.
    // Repeat the rejected request without the key, and take the challenge from that response.
    await response.body?.cancel().catch(() => undefined);
    const unattributed = await params.unattributedFetchFn(url, init);
    return { response: unattributed, rejection: readRejection(unattributed) };
  };
  return async (input, init) => {
    const source = input instanceof Request ? input.clone() : input;
    const request = new Request(source, init);
    const requestUrl = request.url;
    if (new URL(requestUrl).origin !== resourceOrigin) {
      return await params.fetchFn(requestUrl, await toFetchInit(request));
    }

    const { recordMcpOAuthAuthorizationRequired, resolveMcpOAuthAccessToken } =
      await import("./mcp-oauth.js");
    const accessToken = await resolveMcpOAuthAccessToken({
      identity: params.identity,
      config: params.config,
      fetchFn: params.authFetchFn,
      acceptUnknownExpiry: true,
      allowMissingToken: true,
      signal: request.signal,
    });
    const fetchInit = await toFetchInit(request);
    const firstInit = accessToken ? withBearerHeader(fetchInit, accessToken) : fetchInit;
    const { response, rejection } = await exchange(requestUrl, firstInit);
    if (!rejection) {
      return response;
    }

    await response.body?.cancel().catch(() => undefined);
    const nextAccessToken = await resolveMcpOAuthAccessToken({
      identity: params.identity,
      config: params.config,
      fetchFn: params.authFetchFn,
      acceptUnknownExpiry: true,
      authorizationChallenge: true,
      interactiveAuthorizationRequired: rejection.insufficientScope,
      rejectedAccessToken: accessToken,
      resourceMetadataUrl: rejection.resourceMetadataUrl,
      signal: request.signal,
      scope: rejection.scope,
    });
    const retryInit = withBearerHeader(fetchInit, nextAccessToken);
    const retry = await exchange(requestUrl, retryInit);
    if (retry.rejection) {
      const rejectedAccessToken = nextAccessToken;
      await recordMcpOAuthAuthorizationRequired({
        identity: params.identity,
        rejectedAccessToken,
        resourceMetadataUrl: retry.rejection.resourceMetadataUrl ?? rejection.resourceMetadataUrl,
        scope: retry.rejection.scope ?? rejection.scope,
        signal: request.signal,
      });
    }
    return retry.response;
  };
}

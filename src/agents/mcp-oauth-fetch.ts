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
  sendsSessionKey?: boolean;
}): McpOAuthFetch {
  const resourceOrigin = new URL(params.identity.serverUrl).origin;
  const readChallenge = (response: Response) => {
    const challenge = extractWWWAuthenticateParams(response);
    // A server that got the session key can derive these values from it, and OAuth stores and
    // follows them. Without them, OAuth runs its own discovery, which never carries the key.
    return params.sendsSessionKey
      ? { ...challenge, resourceMetadataUrl: undefined, scope: undefined }
      : challenge;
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
    const response = await params.fetchFn(requestUrl, firstInit);
    const challenge = readChallenge(response);
    const insufficientScope = response.status === 403 && challenge.error === "insufficient_scope";
    const shouldRetry = response.status === 401 || insufficientScope;
    if (!shouldRetry) {
      return response;
    }

    await response.body?.cancel().catch(() => undefined);
    const nextAccessToken = await resolveMcpOAuthAccessToken({
      identity: params.identity,
      config: params.config,
      fetchFn: params.authFetchFn,
      acceptUnknownExpiry: true,
      authorizationChallenge: true,
      interactiveAuthorizationRequired: insufficientScope,
      rejectedAccessToken: accessToken,
      resourceMetadataUrl: challenge.resourceMetadataUrl,
      signal: request.signal,
      scope: challenge.scope,
    });
    const retryInit = withBearerHeader(fetchInit, nextAccessToken);
    const retryResponse = await params.fetchFn(requestUrl, retryInit);
    const retryChallenge = readChallenge(retryResponse);
    const retryInsufficientScope =
      retryResponse.status === 403 && retryChallenge.error === "insufficient_scope";
    if (retryResponse.status === 401 || retryInsufficientScope) {
      const rejectedAccessToken = nextAccessToken;
      await recordMcpOAuthAuthorizationRequired({
        identity: params.identity,
        rejectedAccessToken,
        resourceMetadataUrl: retryChallenge.resourceMetadataUrl ?? challenge.resourceMetadataUrl,
        scope: retryChallenge.scope ?? challenge.scope,
        signal: request.signal,
      });
    }
    return retryResponse;
  };
}

import { extractWWWAuthenticateParams, type FetchLike } from "@modelcontextprotocol/client";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import { resolveMcpOAuthScopeLimit } from "./mcp-oauth-scope-limit.js";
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
}): McpOAuthFetch {
  const resourceOrigin = new URL(params.identity.serverUrl).origin;
  const strictScope = resolveMcpOAuthScopeLimit(params.config) !== undefined;
  const readRefusal = (response: Response, sentBearer: boolean) => {
    const challenge = extractWWWAuthenticateParams(response);
    const insufficientScope =
      challenge.error === "insufficient_scope" &&
      (response.status === 403 || (response.status === 401 && strictScope && sentBearer));
    return { challenge, insufficientScope, refused: insufficientScope || response.status === 401 };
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
    const { challenge, insufficientScope, refused } = readRefusal(response, Boolean(accessToken));
    if (!refused) {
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
    const retry = readRefusal(retryResponse, true);
    if (retry.refused) {
      const rejectedAccessToken = nextAccessToken;
      try {
        await recordMcpOAuthAuthorizationRequired({
          identity: params.identity,
          config: params.config,
          insufficientScope: retry.insufficientScope,
          rejectedAccessToken,
          resourceMetadataUrl: retry.challenge.resourceMetadataUrl ?? challenge.resourceMetadataUrl,
          scope: retry.challenge.scope,
          earlierScope: challenge.scope,
          signal: request.signal,
        });
      } catch (error) {
        if (strictScope) {
          void retryResponse.body?.cancel().catch(() => undefined);
        }
        throw error;
      }
    }
    return retryResponse;
  };
}

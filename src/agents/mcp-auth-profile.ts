import crypto from "node:crypto";
import type { FetchLike } from "@modelcontextprotocol/client";
import { filterStringRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { BundleMcpConfig, BundleMcpServerConfig } from "../plugins/bundle-mcp.types.js";
import { createLazyRuntimeMethod } from "../shared/lazy-runtime.js";
import {
  isSessionMcpReadOnlyProbeContext,
  SessionMcpReadOnlyProbeUnavailableError,
} from "./agent-bundle-mcp-request-context.js";
import {
  buildMcpOAuthAuthorizationFetch,
  withoutMcpAuthorizationHeader,
} from "./mcp-http-fetch.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

type McpAuthProfileOptions = {
  cfg?: OpenClawConfig;
  agentDir?: string;
};

export function resolveMcpAuthProfileId(rawServer: unknown): string | undefined {
  if (!isRecord(rawServer) || rawServer.auth !== "oauth" || !isRecord(rawServer.oauth)) {
    return undefined;
  }
  return normalizeOptionalString(rawServer.oauth.authProfileId);
}

export function requiresMcpBearerProjection(rawServer: unknown): boolean {
  if (!isRecord(rawServer) || rawServer.auth !== "oauth") {
    return false;
  }
  return Boolean(resolveMcpAuthProfileId(rawServer) || typeof rawServer.url === "string");
}

const resolveMcpAuthProfileBearerToken: typeof import("./mcp-auth-profile.runtime.js").resolveMcpAuthProfileBearerToken =
  createLazyRuntimeMethod(
    () => import("./mcp-auth-profile.runtime.js"),
    (runtime) => runtime.resolveMcpAuthProfileBearerToken,
  );

async function resolveMcpBearerToken(params: {
  serverName: string;
  server: BundleMcpServerConfig;
  cfg?: OpenClawConfig;
  agentDir?: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const authProfileId = resolveMcpAuthProfileId(params.server);
  if (authProfileId) {
    return await resolveMcpAuthProfileBearerToken({
      serverName: params.serverName,
      profileId: authProfileId,
      cfg: params.cfg,
      agentDir: params.agentDir,
      signal: params.signal,
    });
  }
  if (params.server.auth !== "oauth") {
    return undefined;
  }
  const resolved = resolveMcpTransportConfig(params.serverName, params.server);
  if (!resolved || resolved.kind !== "http") {
    return undefined;
  }
  const [{ operatorMcpOAuthIdentity }, { resolveMcpOAuthAccessToken }] = await Promise.all([
    import("./mcp-oauth-identity.js"),
    import("./mcp-oauth.js"),
  ]);
  return await resolveMcpOAuthAccessToken({
    identity: operatorMcpOAuthIdentity(params.serverName, resolved.url),
    config: resolved.oauth,
    fetchFn: buildMcpOAuthAuthorizationFetch(resolved),
    signal: params.signal,
  });
}

export function withMcpAuthProfileBearer(
  params: {
    fetchFn: FetchLike;
    serverName: string;
    resourceUrl: string;
    headers?: Record<string, string>;
    authProfileId: string;
  } & McpAuthProfileOptions,
): FetchLike {
  const resourceOrigin = new URL(params.resourceUrl).origin;
  const configuredHeaders = withoutMcpAuthorizationHeader(params.headers);
  return async (url, init) => {
    if (new URL(url).origin !== resourceOrigin) {
      return params.fetchFn(url, init);
    }
    const headers = new Headers(configuredHeaders);
    for (const [key, value] of new Headers(init?.headers)) {
      if (key.toLowerCase() !== "authorization") {
        headers.set(key, value);
      }
    }
    const readOnlyProbe = isSessionMcpReadOnlyProbeContext();
    const token = readOnlyProbe
      ? await resolveMcpAuthProfileBearerToken({
          serverName: params.serverName,
          profileId: params.authProfileId,
          cfg: params.cfg,
          agentDir: params.agentDir,
          signal: init?.signal ?? undefined,
          readOnly: true,
        })
      : await resolveMcpAuthProfileBearerToken({
          serverName: params.serverName,
          profileId: params.authProfileId,
          cfg: params.cfg,
          agentDir: params.agentDir,
          signal: init?.signal ?? undefined,
        });
    if (token === undefined) {
      throw new SessionMcpReadOnlyProbeUnavailableError();
    }
    headers.set("authorization", `Bearer ${token}`);
    return params.fetchFn(url, { ...(init as RequestInit), headers });
  };
}

function buildTokenEnvVarName(serverName: string): string {
  const hash = crypto.createHash("sha256").update(serverName).digest("hex").slice(0, 12);
  return `OPENCLAW_MCP_AUTH_${hash.toUpperCase()}_TOKEN`;
}

export async function resolveMcpBearerBundleConfig(
  params: {
    config: BundleMcpConfig;
    env?: Record<string, string>;
    tokenProjection?: "env" | "literal";
    omitUnavailableOAuthServers?: boolean;
    onServerUnavailable?: (serverName: string, error: unknown) => void;
    signal?: AbortSignal;
  } & McpAuthProfileOptions,
): Promise<{ config: BundleMcpConfig; env?: Record<string, string> }> {
  let nextServers: Record<string, BundleMcpServerConfig> | undefined;
  let nextEnv = params.env;
  const tokenProjection = params.tokenProjection ?? "env";

  for (const [serverName, server] of Object.entries(params.config.mcpServers)) {
    let token: string | undefined;
    params.signal?.throwIfAborted();
    try {
      token = await resolveMcpBearerToken({
        serverName,
        server,
        cfg: params.cfg,
        agentDir: params.agentDir,
        signal: params.signal,
      });
    } catch (error) {
      if (
        params.signal?.aborted ||
        !params.omitUnavailableOAuthServers ||
        !requiresMcpBearerProjection(server)
      ) {
        throw error;
      }
      nextServers ??= { ...params.config.mcpServers };
      delete nextServers[serverName];
      params.onServerUnavailable?.(serverName, error);
      continue;
    }
    if (!token) {
      continue;
    }
    let authorization: string;
    if (tokenProjection === "literal") {
      authorization = `Bearer ${token}`;
    } else {
      const envVar = buildTokenEnvVarName(serverName);
      if (!nextEnv || nextEnv === params.env) {
        nextEnv = { ...params.env };
      }
      nextEnv[envVar] = token;
      authorization = `Bearer \${${envVar}}`;
    }
    const headers = withoutMcpAuthorizationHeader(filterStringRecord(server.headers));
    nextServers ??= { ...params.config.mcpServers };
    const { auth: _auth, oauth: _oauth, ...externalServer } = server;
    Object.defineProperty(nextServers, serverName, {
      value: { ...externalServer, headers: { ...headers, Authorization: authorization } },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return {
    config: nextServers ? { mcpServers: nextServers } : params.config,
    env: nextEnv,
  };
}

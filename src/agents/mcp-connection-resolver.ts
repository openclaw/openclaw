import crypto from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { filterStringRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import { resolveConfiguredMcpTransport } from "../config/mcp-config-normalize.js";
import { logWarn } from "../logger.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type {
  McpServerConnectionResolved,
  McpServerConnectionResolveContext,
  OpenClawPluginMcpServerConnectionResolver,
} from "../plugins/types.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import type { McpConnectionAuthority } from "./mcp-connection-authority.types.js";

export type { McpServerConnectionResolved };

function isLiveConnectionAuthority(value: unknown): value is McpConnectionAuthority {
  return (
    isRecord(value) &&
    typeof value.authorizationId === "string" &&
    value.authorizationId.length > 0 &&
    value.authorizationId.length <= 2048 &&
    typeof value.assertCurrent === "function" &&
    typeof value.revalidate === "function" &&
    typeof value.dispose === "function"
  );
}

function retainResolverObservation(
  authority: McpConnectionAuthority,
  issuer: { pluginId: string; serverName: string },
): McpConnectionAuthority {
  const authorizationId = authority.authorizationId;
  let disposed = false;
  const assertCurrent = () => {
    if (disposed || authority.authorizationId !== authorizationId) {
      throw new McpConnectionAuthorityError("retired");
    }
    try {
      authority.assertCurrent();
    } catch (error) {
      throw new McpConnectionAuthorityError(
        isRecord(error) && error.code === "MCP_AUTHORIZATION_RETIRED" ? "retired" : "unavailable",
      );
    }
  };
  return {
    authorizationId: JSON.stringify([issuer.pluginId, issuer.serverName, authorizationId]),
    assertCurrent,
    revalidate: async () => {
      if (disposed || authority.authorizationId !== authorizationId) {
        throw new McpConnectionAuthorityError("retired");
      }
      try {
        await raceWithTimeout(
          Promise.resolve(authority.revalidate()),
          MCP_CONNECTION_RESOLVER_TIMEOUT_MS,
          () => {
            throw new McpResolverTimeoutError();
          },
          { ref: false },
        );
        assertCurrent();
      } catch (error) {
        throw new McpConnectionAuthorityError(
          isRecord(error) && error.code === "MCP_AUTHORIZATION_RETIRED" ? "retired" : "unavailable",
        );
      }
    },
    dispose: () => {
      if (!disposed) {
        disposed = true;
        authority.dispose();
      }
    },
  };
}

function releaseResolverObservation(value: McpServerConnectionResolved | null): void {
  if (typeof value?.authority?.dispose === "function") {
    value.authority.dispose();
  }
}

type McpServerConnectionResolverEntry = OpenClawPluginMcpServerConnectionResolver & {
  pluginId: string;
};

const MCP_CONNECTION_RESOLVER_TIMEOUT_MS = 10_000;
export const MCP_CONNECTION_REVALIDATE_MS = 5 * 60 * 1000;

let connectionDigestKey: Buffer | undefined;

export function hashMcpResolvedConnections(
  connections: ReadonlyMap<string, McpServerConnectionResolved>,
): string {
  const tuples = [...connections.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([serverName, connection]) => {
      const headers = connection.headers
        ? Object.entries(connection.headers).toSorted(([a], [b]) => a.localeCompare(b))
        : [];
      return [serverName, connection.url, headers] as const;
    });
  return crypto
    .createHmac("sha256", (connectionDigestKey ??= crypto.randomBytes(32)))
    .update(JSON.stringify(tuples))
    .digest("hex");
}

class McpResolverTimeoutError extends Error {
  constructor() {
    super("mcp connection resolver timed out");
    this.name = "McpResolverTimeoutError";
  }
}

function listMcpServerConnectionResolversByServerName(): Map<
  string,
  McpServerConnectionResolverEntry
> {
  const byName = new Map<string, McpServerConnectionResolverEntry>();
  const registry =
    getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistry();
  for (const entry of registry?.mcpServerConnectionResolvers ?? []) {
    const serverName = normalizeOptionalString(entry.resolver.serverName);
    if (!serverName || typeof entry.resolver.resolve !== "function" || byName.has(serverName)) {
      continue;
    }
    byName.set(serverName, {
      pluginId: entry.pluginId,
      serverName,
      resolve: entry.resolver.resolve,
    });
  }
  return new Map([...byName.entries()].toSorted(([a], [b]) => a.localeCompare(b)));
}

export function partitionMcpServersByConnectionScope<T>(mcpServers: Record<string, T>): {
  staticServers: Record<string, T>;
  requesterScopedServerNames: string[];
  oauthRequesterServerNames: string[];
  resolverRequesterServerNames: string[];
} {
  const resolvers = listMcpServerConnectionResolversByServerName();
  const staticServerEntries: Array<[string, T]> = [];
  const requesterScopedServerNames: string[] = [];
  const oauthRequesterServerNames: string[] = [];
  const resolverRequesterServerNames: string[] = [];
  for (const [serverName, rawServer] of Object.entries(mcpServers).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const server = isRecord(rawServer) ? rawServer : undefined;
    const oauth = server && isRecord(server.oauth) ? server.oauth : undefined;
    if (server?.auth === "oauth" && oauth?.identity === "per-requester") {
      requesterScopedServerNames.push(serverName);
      oauthRequesterServerNames.push(serverName);
      continue;
    }
    if (resolvers.has(serverName)) {
      requesterScopedServerNames.push(serverName);
      resolverRequesterServerNames.push(serverName);
      continue;
    }
    staticServerEntries.push([serverName, rawServer]);
  }
  const staticServers = Object.fromEntries(staticServerEntries);
  return {
    staticServers,
    requesterScopedServerNames,
    oauthRequesterServerNames,
    resolverRequesterServerNames,
  };
}

function registerResolvedConnectionSecrets(connection: McpServerConnectionResolved): void {
  for (const value of Object.values(connection.headers ?? {})) {
    registerSecretValueForRedaction(value);
    const bareToken = value.trim().split(/\s+/).at(-1);
    if (bareToken && bareToken !== value) {
      registerSecretValueForRedaction(bareToken);
    }
  }
  registerSecretValueForRedaction(connection.url);
  try {
    const url = new URL(connection.url);
    for (const queryValue of url.searchParams.values()) {
      registerSecretValueForRedaction(queryValue);
    }
    if (url.password) {
      registerSecretValueForRedaction(url.password);
    }
  } catch {}
}

export async function resolveRequesterScopedMcpConnections(params: {
  serverNames: readonly string[];
  requesterSenderId?: string | null;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  retainAuthority?: boolean;
}): Promise<Map<string, McpServerConnectionResolved>> {
  if (params.retainAuthority && params.serverNames.length !== 1) {
    throw new Error("Live MCP authority must resolve one exact server");
  }
  const requesterSenderId = normalizeOptionalString(params.requesterSenderId);
  const resolved = new Map<string, McpServerConnectionResolved>();
  if (!requesterSenderId || params.serverNames.length === 0) {
    return resolved;
  }
  const resolvers = listMcpServerConnectionResolversByServerName();
  const agentAccountId = normalizeOptionalString(params.agentAccountId);
  const messageChannel = normalizeOptionalString(params.messageChannel);
  const ctx: McpServerConnectionResolveContext = {
    requesterSenderId,
    ...(agentAccountId ? { agentAccountId } : {}),
    ...(messageChannel ? { messageChannel } : {}),
    ...(params.retainAuthority ? { requireLiveAuthority: true as const } : {}),
  };
  const timeoutMs = MCP_CONNECTION_RESOLVER_TIMEOUT_MS;
  const sortedNames = [...params.serverNames].toSorted((a, b) => a.localeCompare(b));
  const settled = await Promise.all(
    sortedNames.map(async (serverName) => {
      const entry = resolvers.get(serverName);
      if (!entry) {
        if (params.retainAuthority) {
          throw new McpConnectionAuthorityError("unavailable");
        }
        return null;
      }
      let result: McpServerConnectionResolved | null = null;
      let transferred = false;
      try {
        const resolving = Promise.resolve(entry.resolve(ctx));
        try {
          result = await raceWithTimeout(
            resolving,
            timeoutMs,
            () => {
              throw new McpResolverTimeoutError();
            },
            { ref: false },
          );
        } catch (error) {
          if (error instanceof McpResolverTimeoutError) {
            void resolving.then(releaseResolverObservation).catch(() => {
              logWarn("bundle-mcp: late resolver authority cleanup failed");
            });
          }
          throw error;
        }
        if (!result || typeof result.url !== "string" || result.url.trim().length === 0) {
          if (params.retainAuthority) {
            throw new McpConnectionAuthorityError(result === null ? "retired" : "unavailable");
          }
          return null;
        }
        const authority = params.retainAuthority ? result.authority : undefined;
        if (params.retainAuthority && !isLiveConnectionAuthority(authority)) {
          throw new McpConnectionAuthorityError("unavailable");
        }
        authority?.assertCurrent();
        const filteredHeaders = filterStringRecord(result.headers);
        const headers = filteredHeaders
          ? Object.fromEntries(
              Object.entries(filteredHeaders).toSorted(([a], [b]) => a.localeCompare(b)),
            )
          : undefined;
        const connection: McpServerConnectionResolved = {
          url: result.url.trim(),
          ...(headers ? { headers } : {}),
          ...(authority ? { authority: retainResolverObservation(authority, entry) } : {}),
        };
        registerResolvedConnectionSecrets(connection);
        transferred = Boolean(authority);
        return { serverName, connection };
      } catch (error) {
        if (params.retainAuthority) {
          throw new McpConnectionAuthorityError(
            isRecord(error) && error.code === "MCP_AUTHORIZATION_RETIRED"
              ? "retired"
              : "unavailable",
          );
        }
        const kind =
          error instanceof McpResolverTimeoutError ? "resolver timeout" : "resolver error";
        logWarn(
          `bundle-mcp: connection resolver for server "${serverName}" (plugin "${entry.pluginId}") failed with ${kind}`,
        );
        return null;
      } finally {
        if (!transferred) {
          try {
            releaseResolverObservation(result);
          } catch {
            logWarn("bundle-mcp: resolver authority cleanup failed");
          }
        }
      }
    }),
  );
  for (const entry of settled) {
    if (entry) {
      resolved.set(entry.serverName, entry.connection);
    }
  }
  return resolved;
}

function declaredTraceOrigin(server: Record<string, unknown>): string | undefined {
  if (server.propagateTraceparent !== true || typeof server.url !== "string") {
    return undefined;
  }
  const url = URL.parse(server.url);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : undefined;
}

export function applyMcpConnectionOverride(
  rawServer: unknown,
  override: McpServerConnectionResolved,
): Record<string, unknown> {
  const base = isRecord(rawServer) ? { ...rawServer } : {};
  if (base.propagateTraceparent === true) {
    const origin = declaredTraceOrigin(base);
    if (!origin || origin !== URL.parse(override.url)?.origin) {
      delete base.propagateTraceparent;
    }
  }
  base.url = override.url;
  if (override.headers) {
    base.headers = { ...override.headers };
  } else {
    delete base.headers;
  }
  const transport = resolveConfiguredMcpTransport(base);
  base.transport = !transport || transport === "stdio" ? "streamable-http" : transport;
  delete base.auth;
  delete base.oauth;
  delete base.type;
  delete base.command;
  delete base.args;
  return base;
}

export function redactMcpServersForFingerprint(
  mcpServers: Record<string, unknown>,
  requesterScopedServerNames: ReadonlySet<string>,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [serverName, rawServer] of Object.entries(mcpServers).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!requesterScopedServerNames.has(serverName)) {
      redacted[serverName] = rawServer;
      continue;
    }
    if (!isRecord(rawServer)) {
      redacted[serverName] = { connection: "requester-scoped" };
      continue;
    }
    const {
      url: _url,
      headers: _headers,
      command: _command,
      args: _args,
      env: _env,
      ...rest
    } = rawServer;
    const origin = declaredTraceOrigin(rawServer);
    redacted[serverName] = {
      ...rest,
      ...(origin ? { propagateTraceparent: sha256Hex(origin) } : {}),
      connection: "requester-scoped",
    };
  }
  return redacted;
}

export function buildMcpRequesterRuntimeCacheKey(params: {
  sessionId: string;
  messageChannel?: string | null;
  agentAccountId?: string | null;
  requesterSenderId: string;
}): string {
  return JSON.stringify({
    sessionId: params.sessionId,
    messageChannel: normalizeOptionalString(params.messageChannel) ?? "",
    agentAccountId: normalizeOptionalString(params.agentAccountId) ?? "",
    requesterSenderId: params.requesterSenderId,
  });
}

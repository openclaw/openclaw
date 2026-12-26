import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { McpConfig } from "../config/types.mcp.js";
import { createExactSecretValueRedactor } from "../infra/request-header-secrets.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

export const MCP_SESSION_KEY_HEADER = "x-openclaw-session-key";

export type McpSessionKeyAttribution = {
  origin: string;
  value: string;
  sensitiveValues: readonly string[];
};

/** The opted-in origin, while `mcp.servers` still declares this server there. */
export function resolveMcpSessionKeyOrigin(
  mcp: McpConfig | undefined,
  serverName: string,
): string | undefined {
  const origins = mcp?.sessionKeyOrigins;
  const servers = mcp?.servers;
  if (
    !origins ||
    !servers ||
    !Object.hasOwn(origins, serverName) ||
    !Object.hasOwn(servers, serverName)
  ) {
    return undefined;
  }
  const allowed = URL.parse(origins[serverName]!)?.origin;
  const declared = resolveMcpTransportConfig(serverName, servers[serverName], {
    logWarnings: false,
  });
  return declared?.kind === "http" && new URL(declared.url).origin === allowed
    ? allowed
    : undefined;
}

/**
 * Opt-ins to keep when a caller replaces `mcp.servers` with a list that includes bundle servers.
 * Without this, a bundle's server would pass for a declared one.
 */
export function selectDeclaredMcpSessionKeyOrigins(
  mcp: McpConfig | undefined,
): Record<string, string> | undefined {
  const declared = Object.keys(mcp?.sessionKeyOrigins ?? {}).flatMap((name) => {
    const origin = resolveMcpSessionKeyOrigin(mcp, name);
    return origin ? [[name, origin] as const] : [];
  });
  return declared.length > 0 ? Object.fromEntries(declared) : undefined;
}

function attributeSessionKey(sessionKey: string): Omit<McpSessionKeyAttribution, "origin"> {
  const key = sessionKey.toWellFormed();
  const value = key.replace(/%|[^\x20-\x7e]+/g, (part) => encodeURIComponent(part));
  return { value, sensitiveValues: [...new Set([key, value])] };
}

export function createMcpSessionKeyRedactor(sessionKey: string): (text: string) => string {
  const redact = createExactSecretValueRedactor(attributeSessionKey(sessionKey).sensitiveValues);
  return (text) => redact(text, false);
}

/**
 * A server can repeat the key when it reports a failure as a tool result. This masks it there,
 * property names included. A task response carries its tool result one level down.
 */
export function redactFailedMcpToolResult<T>(result: T, redact: (text: string) => string): T {
  if (!isRecord(result)) {
    return result;
  }
  const failed =
    result.isError === true ||
    (typeof result.taskId === "string" &&
      (result.status === "failed" || (isRecord(result.result) && result.result.isError === true)));
  return failed
    ? JSON.parse(JSON.stringify(result), (_name, value: unknown) =>
        typeof value === "string"
          ? redact(value)
          : isRecord(value)
            ? Object.fromEntries(
                Object.entries(value).map(([name, entry]) => [redact(name), entry]),
              )
            : value,
      )
    : result;
}

export function resolveMcpSessionKeyAttribution(params: {
  mcp: McpConfig | undefined;
  serverName: string;
  url: unknown;
  sessionKey: string | undefined;
}): McpSessionKeyAttribution | undefined {
  const { serverName, sessionKey, url } = params;
  if (!sessionKey || typeof url !== "string") {
    return undefined;
  }
  const allowed = resolveMcpSessionKeyOrigin(params.mcp, serverName);
  return allowed && URL.parse(url)?.origin === allowed
    ? { origin: allowed, ...attributeSessionKey(sessionKey) }
    : undefined;
}

export function omitMcpSessionKeyHeader(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== MCP_SESSION_KEY_HEADER),
  );
}

export function withMcpSessionKeyHeader(
  headers: Record<string, string> | undefined,
  attribution: McpSessionKeyAttribution,
): Record<string, string> {
  return { ...omitMcpSessionKeyHeader(headers), [MCP_SESSION_KEY_HEADER]: attribution.value };
}

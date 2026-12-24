import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { McpConfig } from "../config/types.mcp.js";
import { toMcpStringRecord } from "./mcp-config-shared.js";

export type HttpMcpTransportType = "sse" | "streamable-http";

type HttpMcpServerLaunchConfig = {
  transportType: HttpMcpTransportType;
  url: string;
  headers?: Record<string, string>;
};

type HttpMcpServerLaunchResult =
  | { ok: true; config: HttpMcpServerLaunchConfig }
  | { ok: false; reason: string };

export function resolveMcpTraceparentOrigin(
  mcp: McpConfig | undefined,
  name: string,
): string | undefined {
  const origins = mcp?.traceparentOrigins;
  const servers = mcp?.servers;
  if (!origins || !servers || !Object.hasOwn(origins, name) || !Object.hasOwn(servers, name)) {
    return undefined;
  }
  const allowed = origins[name];
  const server = servers[name];
  if (
    typeof allowed !== "string" ||
    typeof server?.url !== "string" ||
    server.command ||
    server.transport === "stdio"
  ) {
    return undefined;
  }
  const declared = URL.parse(server.url);
  if (
    !declared ||
    (declared.protocol !== "http:" && declared.protocol !== "https:") ||
    declared.username ||
    declared.password
  ) {
    return undefined;
  }
  return URL.parse(allowed)?.href === `${declared.origin}/` ? declared.origin : undefined;
}

export function resolveHttpMcpServerLaunchConfig(
  raw: unknown,
  options?: {
    transportType?: HttpMcpTransportType;
    onDroppedHeader?: (key: string, value: unknown) => void;
    onMalformedHeaders?: (value: unknown) => void;
  },
): HttpMcpServerLaunchResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "server config must be an object" };
  }
  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    return { ok: false, reason: "its url is missing" };
  }
  const url = raw.url.trim();
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return { ok: false, reason: "its url must be a valid HTTP or HTTPS URL" };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "its url contains a username or password; use an authorization header instead",
    };
  }

  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined && raw.headers !== null) {
    if (!isRecord(raw.headers)) {
      options?.onMalformedHeaders?.(raw.headers);
    } else {
      headers = toMcpStringRecord(raw.headers, {
        onDroppedEntry: options?.onDroppedHeader,
      });
    }
  }

  return {
    ok: true,
    config: {
      transportType: options?.transportType ?? "sse",
      url,
      headers,
    },
  };
}

import {
  clampPositiveTimerTimeoutMs,
  resolvePositiveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { resolveConfiguredMcpTransport } from "../config/mcp-config-normalize.js";
import { parseMcpTraceparentOrigin } from "../config/mcp-traceparent-origin.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { McpConfig } from "../config/types.mcp.js";
import { createDedupeCache } from "../infra/dedupe.js";
import { logWarn } from "../logger.js";
import { resolveHttpMcpServerLaunchConfig, type HttpMcpTransportType } from "./mcp-http.js";
import type { McpOAuthConfig } from "./mcp-oauth-provider.js";
import {
  describeStdioMcpServerLaunchConfig,
  resolveStdioMcpServerLaunchConfig,
  type StdioMcpServerLaunchConfig,
} from "./mcp-stdio.js";

type ResolvedBaseMcpTransportConfig = {
  description: string;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
  supportsParallelToolCalls: boolean;
};

type ResolvedStdioMcpTransportConfig = ResolvedBaseMcpTransportConfig &
  StdioMcpServerLaunchConfig & { kind: "stdio"; transportType: "stdio" };

type ResolvedMcpOAuthConfig = McpOAuthConfig & {
  identity?: "shared" | "per-requester";
  authProfileId?: unknown;
};

export type ResolvedHttpMcpTransportConfig = ResolvedBaseMcpTransportConfig & {
  kind: "http";
  transportType: HttpMcpTransportType;
  url: string;
  headers?: Record<string, string>;
  auth?: "oauth";
  oauth?: ResolvedMcpOAuthConfig;
  sslVerify?: boolean;
  clientCert?: string;
  clientKey?: string;
};

type ResolvedMcpTransportConfig = ResolvedStdioMcpTransportConfig | ResolvedHttpMcpTransportConfig;

const DEFAULT_CONNECTION_TIMEOUT_MS = 30_000;
const getDefaultRequestTimeoutMs = () =>
  resolveTimeoutMs("agents.mcp-transport-config.request", 60_000);
const MAX_WARNED_DROPPED_STDIO_ENV_KEYS = 4096;
const warnedDroppedStdioEnvKeys = createDedupeCache({
  ttlMs: 0,
  maxSize: MAX_WARNED_DROPPED_STDIO_ENV_KEYS,
});

function warnDroppedStdioEnvOnce(serverName: string, key: string): void {
  const logServerName = sanitizeForLog(serverName);
  const logKey = sanitizeForLog(key);
  if (warnedDroppedStdioEnvKeys.check(JSON.stringify([serverName, key]))) {
    return;
  }
  logWarn(
    `bundle-mcp: server "${logServerName}": env "${logKey}" is blocked for stdio startup safety and was ignored.`,
  );
}

export function resolveMcpRequestTimeoutMs(
  rawServer: unknown,
  fallbackMs = getDefaultRequestTimeoutMs(),
): number {
  return (
    clampPositiveTimerTimeoutMs(asOptionalObjectRecord(rawServer)?.requestTimeoutMs) ??
    resolvePositiveTimerTimeoutMs(fallbackMs, getDefaultRequestTimeoutMs())
  );
}

export function resolveMcpTraceparentOrigin(
  mcp: McpConfig | undefined,
  name: string,
): string | undefined {
  const origins = mcp?.traceparentOrigins;
  const servers = mcp?.servers;
  if (!origins || !servers || !Object.hasOwn(origins, name) || !Object.hasOwn(servers, name)) {
    return undefined;
  }
  const allowed = parseMcpTraceparentOrigin(origins[name]);
  if (!allowed) {
    return undefined;
  }
  const declared = resolveMcpTransportConfig(name, servers[name], { logWarnings: false });
  return declared?.kind === "http" && new URL(declared.url).origin === allowed
    ? allowed
    : undefined;
}

export function resolveMcpTransportConfig(
  serverName: string,
  rawServer: unknown,
  options?: { logWarnings?: boolean },
): ResolvedMcpTransportConfig | null {
  const record = asOptionalObjectRecord(rawServer);
  const common = () => ({
    connectionTimeoutMs: resolvePositiveTimerTimeoutMs(
      record?.connectionTimeoutMs,
      resolveTimeoutMs("agents.mcp-transport-config.connection", DEFAULT_CONNECTION_TIMEOUT_MS),
    ),
    requestTimeoutMs: resolveMcpRequestTimeoutMs(rawServer),
    supportsParallelToolCalls: record?.supportsParallelToolCalls === true,
  });
  const logWarnings = options?.logWarnings !== false;
  const effectiveTransport = resolveConfiguredMcpTransport(rawServer);
  const stdioLaunch = resolveStdioMcpServerLaunchConfig(
    rawServer,
    logWarnings
      ? {
          onDroppedEnv: (key: string) => {
            warnDroppedStdioEnvOnce(serverName, key);
          },
        }
      : undefined,
  );
  if (stdioLaunch.ok) {
    return {
      kind: "stdio",
      transportType: "stdio",
      ...stdioLaunch.config,
      description: describeStdioMcpServerLaunchConfig(stdioLaunch.config),
      ...common(),
    };
  }

  if (
    effectiveTransport &&
    effectiveTransport !== "sse" &&
    effectiveTransport !== "streamable-http"
  ) {
    if (logWarnings) {
      logWarn(
        `bundle-mcp: skipped server "${sanitizeForLog(serverName)}" because transport "${sanitizeForLog(effectiveTransport)}" is not supported.`,
      );
    }
    return null;
  }

  const transportType = effectiveTransport === "streamable-http" ? "streamable-http" : "sse";
  const launch = resolveHttpMcpServerLaunchConfig(
    rawServer,
    logWarnings
      ? {
          transportType,
          onDroppedHeader: (key: string) => {
            logWarn(
              `bundle-mcp: server "${serverName}": header "${key}" has an unsupported value type and was ignored.`,
            );
          },
          onMalformedHeaders: () => {
            logWarn(
              `bundle-mcp: server "${serverName}": "headers" must be a JSON object; the value was ignored.`,
            );
          },
        }
      : { transportType },
  );
  if (!launch.ok) {
    if (logWarnings) {
      logWarn(
        `bundle-mcp: skipped server "${sanitizeForLog(serverName)}" because ${stdioLaunch.reason} and ${launch.reason}.`,
      );
    }
    return null;
  }
  const oauth = record?.oauth;
  const clientCert = readNonBlankString(record?.clientCert);
  const clientKey = readNonBlankString(record?.clientKey);
  return {
    kind: "http",
    transportType: launch.config.transportType,
    url: launch.config.url,
    headers: launch.config.headers,
    ...(record?.auth === "oauth" ? { auth: "oauth" as const } : {}),
    ...(isRecord(oauth) ? { oauth: oauth as ResolvedMcpOAuthConfig } : {}),
    ...(typeof record?.sslVerify === "boolean" ? { sslVerify: record.sslVerify } : {}),
    ...(clientCert ? { clientCert } : {}),
    ...(clientKey ? { clientKey } : {}),
    description: new URL(launch.config.url).origin,
    ...common(),
  };
}

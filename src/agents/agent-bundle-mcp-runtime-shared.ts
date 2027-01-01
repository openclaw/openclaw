import type { Client, Transport, McpSubscription } from "@modelcontextprotocol/client";
import type { SessionToolOverrides } from "../config/sessions/types.js";
/** Shared session MCP runtime constants and ownership contracts. */
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { McpToolCatalog, McpToolCatalogDiagnostic } from "./agent-bundle-mcp-catalog.types.js";
import type {
  RequesterMcpConnect,
  SessionMcpRequesterScope,
  SessionMcpRuntime,
  SessionMcpRuntimeManager,
} from "./agent-bundle-mcp-types.js";
import type { bindMcpClientElicitation } from "./mcp-client-elicitation.runtime.js";
import type { McpServerConnectionResolved } from "./mcp-connection-resolver.js";
import { McpOAuthDiagnosticError } from "./mcp-oauth-identity.js";
import { McpStartupBackoffError } from "./mcp-startup-backoff.js";
import type { McpToolCatalogMetadata } from "./mcp-tool-metadata.js";
import type { createNativeMcpClientBridge } from "./native-mcp-runtime-client.js";

export const SESSION_MCP_RUNTIME_MANAGER_KEY = Symbol.for("openclaw.sessionMcpRuntimeManager");
export const SESSION_MCP_RUNTIME_SWEEP_INTERVAL_MS = 60 * 1000;
// Includes runtimes being created or drained; idle owners yield capacity at the limit.
export const SESSION_MCP_MAX_LIVE_RUNTIMES = 256;

export type McpServerBackoffState = {
  session: BundleMcpSession;
  failures: number;
  retryAfterMs?: number;
};

function projectBundleMcpCatalogFailure(
  catalog: McpToolCatalog | undefined,
  diagnostic: McpToolCatalogDiagnostic,
  error?: unknown,
): McpToolCatalog {
  const launchHint = error instanceof McpStartupBackoffError ? error.launchHint : undefined;
  const promptMessage =
    error instanceof McpStartupBackoffError || error instanceof McpOAuthDiagnosticError
      ? error.promptMessage
      : undefined;
  return {
    ...(catalog ?? { version: 1, servers: {}, tools: [] }),
    generatedAt: Date.now(),
    diagnostics: [
      {
        ...diagnostic,
        ...(promptMessage ? { promptMessage } : {}),
        ...(launchHint ? { launchHint } : {}),
      },
    ],
  };
}

/** One server's failure projection, keeping its last listed tools when known. */
export function projectServerCatalogFailure(
  serverName: string,
  safeServerName: string,
  previous: McpToolCatalog | undefined,
  launchSummary: string,
  message: string,
  error?: unknown,
): McpToolCatalog {
  return projectBundleMcpCatalogFailure(
    previous,
    { serverName, safeServerName, launchSummary, message },
    error,
  );
}

/** Reuse known server metadata when a live catalog needs an immediate retry. */
export function projectBundleMcpCatalogRetry(
  catalog: McpToolCatalog | undefined,
  serverName: string,
  message: string,
): McpToolCatalog | undefined {
  const server = catalog?.servers[serverName];
  return server
    ? projectBundleMcpCatalogFailure(catalog, {
        serverName,
        safeServerName: server.safeServerName ?? serverName,
        launchSummary: server.launchSummary,
        message,
      })
    : undefined;
}

export class SessionMcpRuntimeCapacityError extends Error {
  constructor(
    readonly notify: boolean,
    message = "MCP tools are temporarily unavailable: all 256 Gateway MCP runtimes are in use. This turn will continue without MCP tools; retry on the next turn.",
  ) {
    super(message);
  }
}

/** TTL eviction is opt-in; capacity eviction also applies when zero. */
export function resolveSessionMcpRuntimeIdleTtlMs(cfg?: OpenClawConfig): number {
  return Math.floor(cfg?.mcp?.sessionIdleTtlMs ?? 0);
}

/** Checks whether harness-scoped MCP can affect a turn without loading its runtime graph. */
export function shouldLoadRequesterScopedMcpHarnessRuntime(params: {
  sessionId: string;
  requesterSenderId?: string | null;
  policyContext?: {
    operatorProfileId?: string;
    messageChannel?: string | null;
    messageProvider?: string | null;
  };
}): boolean {
  // This is a load hint only. The runtime requires the host's live turn capture.
  if (
    params.requesterSenderId?.trim() ||
    (params.policyContext?.operatorProfileId &&
      (params.policyContext.messageChannel ?? params.policyContext.messageProvider) === "webchat")
  ) {
    return true;
  }

  const manager = (globalThis as Record<PropertyKey, unknown>)[SESSION_MCP_RUNTIME_MANAGER_KEY] as
    | SessionMcpRuntimeManager
    | undefined;
  return (manager?.getAdvertisedScopedCatalog(params.sessionId)?.tools.length ?? 0) > 0;
}

/**
 * Last complete tool catalog per server identity, shared by every session of that
 * identity. Sessions advertise it without starting their own server, so a server
 * process exists only for sessions that use it.
 */
export type ServerMcpCatalogs = {
  get(identity: string): McpToolCatalog | undefined;
  remember(identity: string, catalog: McpToolCatalog): void;
  forget(identity: string): void;
  /**
   * Returns the identity's catalog. A cold identity runs `list` once; concurrent
   * callers join it, and list for themselves only when that listing failed.
   */
  discover(identity: string, list: () => Promise<McpToolCatalog>): Promise<McpToolCatalog>;
  clear(): void;
};

export type CreateSessionMcpRuntime = (params: {
  serverCatalogs?: ServerMcpCatalogs;
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  workspaceDir: string;
  agentDir?: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  includeServerNames?: ReadonlySet<string>;
  excludeServerNames?: ReadonlySet<string>;
  safeServerNamesByServer?: ReadonlyMap<string, string>;
  connectionOverrides?: ReadonlyMap<string, McpServerConnectionResolved>;
  redactConnectionServerNames?: ReadonlySet<string>;
  requesterScope?: SessionMcpRequesterScope;
  requesterConnect?: RequesterMcpConnect;
  configFingerprint?: string;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  toolDenylist?: string[];
}) => SessionMcpRuntime | Promise<SessionMcpRuntime>;

export type BundleMcpSession = {
  serverName: string;
  client: Client;
  transport: Transport;
  transportType: "stdio" | "sse" | "streamable-http";
  requestTimeoutMs: number;
  connected: boolean;
  disconnectReason?: string;
  retiring: boolean;
  connectPromise?: Promise<void>;
  disposePromise?: Promise<void>;
  detachStderr?: () => void;
  toolMetadata?: McpToolCatalogMetadata;
  withElicitation?: ReturnType<typeof bindMcpClientElicitation>;
  nativeBridge?: ReturnType<typeof createNativeMcpClientBridge>;
  catalogSubscription?: McpSubscription;
};

export type ServerMcpRuntime = SessionMcpRuntime & {
  readonly pluginOwned: boolean;
  resetStartupBackoff: () => void;
  readonly nativeContextKey: string | undefined;
  readonly nativeCapabilityContext: object | undefined;
  readonly nativeViewCount: number;
};

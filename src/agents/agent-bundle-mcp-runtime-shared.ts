import type { Client, Transport, McpSubscription } from "@modelcontextprotocol/client";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { McpToolCatalog, McpToolCatalogDiagnostic } from "./agent-bundle-mcp-catalog.types.js";
import type {
  RequesterMcpConnect,
  SessionMcpRequesterScope,
  SessionMcpRuntime,
  SessionMcpRuntimeManager,
} from "./agent-bundle-mcp-types.js";
import type { bindMcpClientElicitation } from "./mcp-client-elicitation.runtime.js";
import type { McpServerConnectionResolved } from "./mcp-connection-resolver.js";
import type { McpServerAnswers } from "./mcp-http-fetch.js";
import { McpOAuthDiagnosticError } from "./mcp-oauth-identity.js";
import { McpStartupBackoffError } from "./mcp-startup-backoff.js";
import type { McpToolCatalogMetadata } from "./mcp-tool-metadata.js";
import type { createNativeMcpClientBridge } from "./native-mcp-runtime-client.js";

export const SESSION_MCP_RUNTIME_MANAGER_KEY = Symbol.for("openclaw.sessionMcpRuntimeManager");
export const SESSION_MCP_RUNTIME_SWEEP_INTERVAL_MS = 60 * 1000;
export const SESSION_MCP_MAX_LIVE_RUNTIMES = 256;

export type McpServerBackoffState = {
  session: BundleMcpSession;
  failures: number;
  retryAfterMs?: number;
};

const unavailableServerDiagnostics = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpUnavailableServerDiagnostics"),
  () => new WeakSet<McpToolCatalogDiagnostic>(),
);

export function markMcpServerUnavailable(catalog: McpToolCatalog): void {
  for (const diagnostic of catalog.diagnostics ?? []) {
    unavailableServerDiagnostics.add(diagnostic);
  }
}

export function isMcpServerUnavailableDiagnostic(diagnostic: McpToolCatalogDiagnostic): boolean {
  return unavailableServerDiagnostics.has(diagnostic);
}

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

export function resolveSessionMcpRuntimeIdleTtlMs(cfg?: OpenClawConfig): number {
  return Math.floor(cfg?.mcp?.sessionIdleTtlMs ?? 0);
}

export function shouldLoadRequesterScopedMcpHarnessRuntime(params: {
  sessionId: string;
  requesterSenderId?: string | null;
  policyContext?: {
    operatorProfileId?: string;
    messageChannel?: string | null;
    messageProvider?: string | null;
  };
}): boolean {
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

export type ServerMcpCatalogs = {
  get(identity: string): McpToolCatalog | undefined;
  remember(identity: string, catalog: McpToolCatalog): void;
  forget(identity: string): void;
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
  answers?: McpServerAnswers;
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

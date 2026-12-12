import type {
  CallToolResult,
  GetPromptResult,
  ListResourceTemplatesResult,
  ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { SessionMcpStoreSource } from "../config/sessions/session-mcp-store-admission.js";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.types.js";
import type { McpToolCatalog, McpToolCatalogDiagnostic } from "./agent-bundle-mcp-catalog.types.js";
import type { AnyAgentTool } from "./tools/common.js";

export type SessionMcpConfigReload = {
  cfg: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  reloadPlugins?: boolean;
};

/** Materialized MCP tools plus diagnostics and cleanup handle for one run. */
export type BundleMcpToolRuntime = {
  tools: AnyAgentTool[];
  /** All MCP tool-call projections, including App-only tools, for policy evaluation. */
  appTools?: AnyAgentTool[];
  diagnostics?: readonly McpToolCatalogDiagnostic[];
  restrictAppTools?: (tools: readonly AnyAgentTool[]) => void;
  dispose: () => Promise<void>;
};

/** Transient requester sign-in surface kept outside the remembered live catalog. */
export type RequesterMcpConnect = {
  catalog: McpToolCatalog;
  authorizedServerNames: readonly string[];
  /** Personal tool definitions depend on the admitted principal as well as its signed-in servers. */
  requesterListingKey?: string;
  configFingerprint: string;
  createExecute: (
    serverName: string,
    options?: { assertCurrent: () => void },
  ) => AnyAgentTool["execute"] | undefined;
};

type PreparedNativeMcpServerPolicy = {
  serverName: string;
  safeServerName: string;
  allowedTools: string[];
  deniedTools: string[];
};

/** Concrete raw/safe policy fact prepared once for native MCP adapters. */
export type PreparedNativeMcpPolicy = {
  servers: Record<string, PreparedNativeMcpServerPolicy>;
};

export type McpRequestOptions = {
  failureBackoff?: "track" | "ignore";
  _meta?: Record<string, unknown>;
};

/** Trusted requester identity used to scope per-user MCP connections. */
export type SessionMcpRequesterScope = {
  requesterSenderId: string;
  agentAccountId?: string;
  messageChannel?: string;
};

/** Supplied only by the authenticated Gateway profile owner, never inferred from a channel sender. */
export type McpAppRequesterIdentity = { kind: "gateway-profile"; profileId: string };

/** Live MCP runtime bound to one session/workspace. */
export type SessionMcpRuntime = {
  appRequester?: McpAppRequesterIdentity;
  sessionId: string;
  sessionKey?: string;
  workspaceDir: string;
  agentDir?: string;
  configFingerprint: string;
  /** Present when this runtime is keyed by requester-scoped connection identity. */
  requesterScope?: SessionMcpRequesterScope;
  requesterConnect?: RequesterMcpConnect;
  /**
   * True when the named server's connection is requester-scoped. App producers
   * require an explicit Gateway-profile mapping before minting a private view.
   * Transport sender ids must never be used as Gateway profile identities.
   */
  isRequesterScopedServer?: (serverName: string) => boolean;
  /** True only when the existing server transport can read files on this host. */
  canReadLocalFiles?: (serverName: string) => boolean;
  mcpAppsEnabled?: boolean;
  /** Native adapter proves its exact thread/client binding is still current. */
  assertOwnerCurrent?: () => void;
  /** Blocks a deferred-retirement view from restoring context across reset. */
  mcpAppModelContextRevoked?: boolean;
  createdAt: number;
  lastUsedAt: number;
  activeLeases?: number;
  acquireLease?: () => () => void;
  /** Terminal server outcome recorded at retirement, with no callable tools. */
  readonly retiredCatalog?: McpToolCatalog;
  /** Lists tools if needed and may connect MCP transports. */
  getCatalog: () => Promise<McpToolCatalog>;
  /** Returns the cached catalog only; must not start runtimes, connect transports, or issue tools/list. */
  peekCatalog: () => McpToolCatalog | null;
  /** Returns the configured request timeout for a server from the connected session, without touching the catalog. */
  getServerRequestTimeoutMs?: (serverName: string) => number | undefined;
  markUsed: () => void;
  awaitExpiredStartupRecovery?: () => Promise<McpToolCatalog>;
  callTool: (
    serverName: string,
    toolName: string,
    input: unknown,
    options?: { _meta?: Record<string, unknown>; assertCurrent?: () => void },
  ) => Promise<CallToolResult>;
  listTools?: (serverName: string, params?: { cursor?: string }) => Promise<ListToolsResult>;
  listResources?: (serverName: string, options?: McpRequestOptions) => Promise<unknown>;
  readResource?: (serverName: string, uri: string, options?: McpRequestOptions) => Promise<unknown>;
  listResourceTemplates?: (
    serverName: string,
    params?: { cursor?: string },
  ) => Promise<ListResourceTemplatesResult>;
  listPrompts?: (serverName: string) => Promise<unknown>;
  getPrompt?: (
    serverName: string,
    name: string,
    args?: Record<string, string>,
  ) => Promise<GetPromptResult>;
  /** Joins cleanup already owned by this runtime, without closing live shared peers.
   * Rejects when an earlier retirement or disposal could not confirm closure. */
  joinCleanup?: () => Promise<void>;
  dispose: () => Promise<void>;
};

/** Acquisition owns a lease before any caller can observe the runtime. */
export type SessionMcpRuntimeLease = {
  runtime: SessionMcpRuntime;
  releaseLease: () => void;
  /** Retires unleased discovery servers outside the final prepared bundle. */
  retireUnusedServers?: (retainedServerNames: ReadonlySet<string>) => Promise<void>;
};

/** One requester call's lease and immutable catalog publication version. */
export type RequesterScopedMcpRuntimeHandle = SessionMcpRuntimeLease & {
  advertisedCatalogConfigFingerprint: string;
};

/** Manager for session-scoped MCP runtimes and their idle lifecycle. */
export type SessionMcpRuntimeManager = {
  acquire: (params: {
    storeAdmission?: object;
    sessionId: string;
    sessionKey?: string;
    agentId?: string;
    workspaceDir: string;
    agentDir?: string;
    cfg?: OpenClawConfig;
    manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
    /** Trusted sender id; required to materialize requester-scoped MCP servers. */
    requesterSenderId?: string | null;
    /** Turn-owned authority for the personal partition, never cached with a runtime. */
    assertRequesterCurrent?: () => void;
    agentAccountId?: string | null;
    messageChannel?: string | null;
    toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
    toolDenylist?: string[];
  }) => Promise<SessionMcpRuntimeLease>;
  /**
   * Requester-scoped partition only — never creates static transports.
   * Undefined when no scoped servers, no senderId, or nothing resolves.
   */
  acquireRequesterScoped: (
    params: Parameters<SessionMcpRuntimeManager["acquire"]>[0],
  ) => Promise<RequesterScopedMcpRuntimeHandle | undefined>;
  /**
   * Session-stable advertised catalog for scoped servers. Used by shared-thread
   * harnesses so dynamic tool specs do not rotate per sender.
   */
  rememberAdvertisedScopedCatalog: (
    handle: RequesterScopedMcpRuntimeHandle,
    catalog: McpToolCatalog,
  ) => void;
  getAdvertisedScopedCatalog: (sessionId: string) => McpToolCatalog | null;
  resolveSessionId: (sessionKey: string) => string | undefined;
  /** Looks up an existing runtime only; must not create runtimes or connect transports. */
  peekSession: (params: {
    sessionId?: string;
    sessionKey?: string;
  }) => SessionMcpRuntime | undefined;
  captureSessionRetirement: (params: {
    sessionId?: string;
    sessionKey?: string;
  }) => { sessionId: string; retire: (assertCurrent: () => void) => Promise<void> } | undefined;
  captureStoreRetirement: (
    sessionId: string,
  ) => ((source: SessionMcpStoreSource) => Promise<void>) | undefined;
  disposeSession: (sessionId: string) => Promise<void>;
  /** Required retirement stays armed when a stopping run creates or reuses a runtime. */
  deferRetirement: (sessionId: string, opts?: { retainAcrossReuse?: boolean }) => boolean;
  completeDeferredRetirement: (sessionId: string, runtime?: SessionMcpRuntime) => Promise<boolean>;
  reloadConfig: (params: SessionMcpConfigReload) => Promise<void>;
  disposeAll: () => Promise<void>;
  sweepIdleRuntimes: () => Promise<void>;
  listSessionIds: () => string[];
  /** All managed cache keys (session ids and requester composite keys). */
  listRuntimeKeys: () => string[];
  /** Sum of active leases across every runtime key for this session. */
  totalActiveLeasesForSession: (sessionId: string) => number;
};

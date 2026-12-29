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

export type BundleMcpToolRuntime = {
  tools: AnyAgentTool[];
  appTools?: AnyAgentTool[];
  diagnostics?: readonly McpToolCatalogDiagnostic[];
  restrictAppTools?: (tools: readonly AnyAgentTool[]) => void;
  dispose: () => Promise<void>;
};

export type RequesterMcpConnect = {
  catalog: McpToolCatalog;
  authorizedServerNames: readonly string[];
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

export type PreparedNativeMcpPolicy = {
  servers: Record<string, PreparedNativeMcpServerPolicy>;
};

export type McpFollowedTask<Result = CallToolResult> = {
  settle: (options?: {
    signal?: AbortSignal;
    onStatus?: (message: string, status?: string) => void;
  }) => Promise<Result>;
  cancel: () => Promise<Result | undefined>;
};

export type McpTaskFollower = (
  task: McpFollowedTask,
  call: {
    serverName: string;
    toolName: string;
    label: string;
    waits: boolean;
    acquireLease: () => () => void;
  },
  signal?: AbortSignal,
) => Promise<CallToolResult>;

export type McpRequestOptions = {
  failureBackoff?: "track" | "ignore";
  _meta?: Record<string, unknown>;
};

export type SessionMcpRequesterScope = {
  requesterSenderId: string;
  agentAccountId?: string;
  messageChannel?: string;
};

export type McpAppRequesterIdentity = { kind: "gateway-profile"; profileId: string };

export type SessionMcpRuntime = {
  appRequester?: McpAppRequesterIdentity;
  sessionId: string;
  sessionKey?: string;
  workspaceDir: string;
  agentDir?: string;
  configFingerprint: string;
  requesterScope?: SessionMcpRequesterScope;
  requesterConnect?: RequesterMcpConnect;
  isRequesterScopedServer?: (serverName: string) => boolean;
  canReadLocalFiles?: (serverName: string) => boolean;
  mcpAppsEnabled?: boolean;
  assertOwnerCurrent?: () => void;
  mcpAppModelContextRevoked?: boolean;
  createdAt: number;
  lastUsedAt: number;
  activeLeases?: number;
  acquireLease?: () => () => void;
  readonly retiredCatalog?: McpToolCatalog;
  getCatalog: (options?: { awaitStartupRetry?: boolean }) => Promise<McpToolCatalog>;
  peekCatalog: () => McpToolCatalog | null;
  getServerRequestTimeoutMs?: (serverName: string) => number | undefined;
  markUsed: () => void;
  callTool: (
    serverName: string,
    toolName: string,
    input: unknown,
    options?: {
      _meta?: Record<string, unknown>;
      assertCurrent?: () => void;
      followTask?: (task: McpFollowedTask) => Promise<CallToolResult>;
    },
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
  joinCleanup?: () => Promise<void>;
  dispose: () => Promise<void>;
};

export type SessionMcpRuntimeLease = {
  runtime: SessionMcpRuntime;
  releaseLease: () => void;
  retireUnusedServers?: (retainedServerNames: ReadonlySet<string>) => Promise<void>;
};

export type RequesterScopedMcpRuntimeHandle = SessionMcpRuntimeLease & {
  advertisedCatalogConfigFingerprint: string;
};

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
    requesterSenderId?: string | null;
    assertRequesterCurrent?: () => void;
    agentAccountId?: string | null;
    messageChannel?: string | null;
    toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
    toolDenylist?: string[];
    includeServerNames?: ReadonlySet<string>;
  }) => Promise<SessionMcpRuntimeLease>;
  acquireRequesterScoped: (
    params: Parameters<SessionMcpRuntimeManager["acquire"]>[0],
  ) => Promise<RequesterScopedMcpRuntimeHandle | undefined>;
  rememberAdvertisedScopedCatalog: (
    handle: RequesterScopedMcpRuntimeHandle,
    catalog: McpToolCatalog,
  ) => void;
  getAdvertisedScopedCatalog: (sessionId: string) => McpToolCatalog | null;
  resolveSessionId: (sessionKey: string) => string | undefined;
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
  deferRetirement: (sessionId: string, opts?: { retainAcrossReuse?: boolean }) => boolean;
  completeDeferredRetirement: (sessionId: string, runtime?: SessionMcpRuntime) => Promise<boolean>;
  reloadConfig: (params: SessionMcpConfigReload) => Promise<void>;
  disposeAll: () => Promise<void>;
  sweepIdleRuntimes: () => Promise<void>;
  listSessionIds: () => string[];
  listRuntimeKeys: () => string[];
  totalActiveLeasesForSession: (sessionId: string) => number;
};

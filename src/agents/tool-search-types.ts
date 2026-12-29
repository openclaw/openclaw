import type { TSchema } from "typebox";
import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginToolMcpMeta } from "../plugins/tool-metadata.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import type { HookContext } from "./agent-tools.before-tool-call.js";
import type { AgentToolResult, AgentToolUpdateCallback } from "./runtime/index.js";
import type { ToolDefinition } from "./sessions/index.js";
import type {
  CatalogSource,
  CatalogVisibilityOptions,
  ToolSearchConfig,
  UnknownToolErrorOptions,
} from "./tool-search-protocol.js";
import type { AnyAgentTool } from "./tools/common.js";

export type CatalogTool = AnyAgentTool | ToolDefinition;
export type ToolSearchCallOptions = CatalogVisibilityOptions &
  UnknownToolErrorOptions & {
    parentToolCallId?: string;
    signal?: AbortSignal;
    onUpdate?: AgentToolUpdateCallback;
    mcpNamespaceGuest?: boolean;
  };

export type ToolSearchExactCallOptions = Pick<
  ToolSearchCallOptions,
  "parentToolCallId" | "signal" | "onUpdate" | "recoverySurface" | "mcpNamespaceGuest"
>;

export type ToolSearchCatalogToolExecutor = (params: {
  tool: CatalogTool;
  toolId: string;
  toolName: string;
  source: CatalogSource;
  sourceName?: string;
  toolCallId: string;
  parentToolCallId?: string;
  replaySafe?: boolean;
  input: unknown;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
  acceptResultBeforeProjection: (
    result: AgentToolResult<unknown>,
  ) => Promise<AgentToolResult<unknown>>;
}) => Promise<AgentToolResult<unknown>>;

export type ToolSearchToolContext = {
  subagentResultSource?: "gateway" | { sessionKey: string };
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  modelContextWindowTokens?: number;
  config?: OpenClawConfig;
  runtimeConfig?: OpenClawConfig;
  toolSearchConfig?: ToolSearchConfig;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  catalogRef?: ToolSearchCatalogRef;
  abortSignal?: AbortSignal;
  executeTool?: ToolSearchCatalogToolExecutor;
  toolExecutionAllow?: readonly string[];
  codeModeSkills?: Readonly<AgentToolSurfacePresentation["skills"]>;
};

export type ToolSearchCatalogEntry = {
  id: string;
  source: CatalogSource;
  sourceName?: string;
  mcp?: PluginToolMcpMeta;
  name: string;
  label?: string;
  description: string;
  directVisible?: boolean;
  deferredByPin?: true;
  requiresExactId?: boolean;
  onDemand?: true;
  listedMcpInputSchema?: AnyAgentTool["parameters"] | null;
  parameters?: unknown;
  outputSchema?: TSchema;
  tool: CatalogTool;
};

export type ToolSearchCatalogSession = {
  entries: ToolSearchCatalogEntry[];
  counterScope: string;
  searchCount: number;
  describeCount: number;
  callCount: number;
};

export type ToolSearchCatalogTelemetry = Omit<ToolSearchCatalogSession, "entries"> & {
  catalogSize: number;
  sources: Record<CatalogSource, number>;
};

export type ToolSearchCatalogRef = {
  current?: ToolSearchCatalogSession;
  loadsOnDemandTools?: true;
  promotedToolNames?: ReadonlySet<string>;
  sessionPinnedToolNames?: ReadonlySet<string>;
  resolvePluginNames?: (
    inventory: readonly AnyAgentTool[],
    required: (tool: AnyAgentTool) => boolean,
  ) => (extra: readonly string[]) => ReadonlyMap<string, readonly string[]>;
  directClientToolNames?: ReadonlySet<string>;
  displacedPluginNames?: ReadonlySet<string>;
  hasSessionToolListing?: boolean;
  loadOnDemandTool?: (name: string) => void;
  directOnlyToolNames?: ReadonlySet<string>;
  baselineDirectOnlyToolNames?: ReadonlySet<string>;
  closedTelemetry?: ToolSearchCatalogTelemetry;
  onDispose?: Set<() => void>;
  recordSearchDiscovery?: (data: { parentToolCallId: string; toolIds: string[] }) => void;
};

export type ToolSearchCatalogApplyResult = {
  promotedToolNames?: ReadonlySet<string>;
  tools: AnyAgentTool[];
  compacted: boolean;
  catalogToolCount: number;
  catalogRegistered: boolean;
  catalogReused: boolean;
};

export type ToolSearchCatalogCompactionParams = {
  selectPluginTools?: (
    tools: readonly CatalogTool[],
    alreadyDirect: ReadonlySet<string>,
    publishedNames?: ReadonlyMap<string, readonly string[]>,
    project?: (selected: readonly string[]) => ReadonlyMap<string, readonly string[]>,
  ) => string[];
  config?: OpenClawConfig;
  tools: AnyAgentTool[];
  enabled: boolean;
  catalogRef?: ToolSearchCatalogRef;
  toolHookContext?: HookContext;
  toolExecutionAllow?: readonly string[];
  isVisibleControlTool: (tool: AnyAgentTool) => boolean;
  isVisibleCatalogTool?: (tool: AnyAgentTool) => boolean;
  shouldCatalogTool?: (tool: AnyAgentTool) => boolean;
  selection?: Pick<ToolSearchConfig, "include" | "exclude">;
};

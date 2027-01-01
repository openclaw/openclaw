import type { McpCodexToolAnnotations } from "../agents/mcp-codex-tool-approval.js";
import { normalizeToolPolicyName } from "../agents/tool-policy-shared.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { McpCodexToolApprovalMode } from "../config/types.mcp.js";
import type { PluginToolMetadataRegistration } from "./host-hooks.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import type { OpenClawPluginToolOptions } from "./tool-types.js";

export const MCP_LISTED_INPUT_SCHEMA = Symbol("mcpListedInputSchema");

export type PluginToolMcpMeta = {
  [MCP_LISTED_INPUT_SCHEMA]?: AnyAgentTool["parameters"] | null;
  serverName: string;
  safeServerName: string;
  toolName: string;
  operation: "tool" | "resources_list" | "resources_read" | "prompts_list" | "prompts_get";
  excludedFromOpenClawCatalog?: true;
  deniedBySession?: true;
  closedWorld?: true;
  instructions?: string;
  oauthConnectBootstrap?: true;
  codexApproval?: {
    mode?: McpCodexToolApprovalMode;
    annotations?: McpCodexToolAnnotations;
  };
  node?: {
    id: string;
    displayName?: string;
  };
};

type PluginToolMeta = {
  pluginId: string;
  nodeToolOffer?: OpenClawPluginToolOptions["nodeToolOffer"];
  kind?: PluginManifestRecord["kind"];
  optional: boolean;
  workspaceAccess?: boolean | "execute";
  replaySafe?: boolean;
  sideEffecting?: boolean;
  alwaysLoadedRank?: number;
  alwaysLoadedPluginId?: string;
  trustedLocalMedia?: boolean;
  ownerUnverified?: true;
  mcp?: PluginToolMcpMeta;
};

const pluginToolMeta = new WeakMap<object, PluginToolMeta>();

export function setPluginToolMeta(tool: AnyAgentTool, meta: PluginToolMeta): void {
  pluginToolMeta.set(tool, meta);
}

export function getPluginToolMeta(tool: Pick<AnyAgentTool, "name">): PluginToolMeta | undefined {
  return pluginToolMeta.get(tool);
}

export function classifyAgentToolSource(tool: object): {
  source: "openclaw" | "mcp";
  sourceName: string;
  mcp?: PluginToolMcpMeta;
} {
  const meta = pluginToolMeta.get(tool);
  const pluginId = meta?.pluginId?.trim();
  const mcp = meta?.mcp;
  if (mcp) {
    return { source: "mcp", sourceName: mcp.safeServerName || pluginId || "mcp", mcp };
  }
  if (pluginId === "bundle-mcp") {
    return { source: "mcp", sourceName: pluginId };
  }
  return { source: "openclaw", sourceName: pluginId || "core" };
}

export function copyPluginToolMeta(source: AnyAgentTool, target: AnyAgentTool): void {
  const meta = pluginToolMeta.get(source);
  if (meta) {
    pluginToolMeta.set(target, meta);
  }
}

export function buildPluginToolMetadataKey(pluginId: string, toolName: string): string {
  return JSON.stringify([pluginId, toolName]);
}

export function createPluginToolMetadataLookup(
  entries: readonly { pluginId: string; metadata: PluginToolMetadataRegistration }[] = [],
) {
  const byOwnerAndName = new Map<string, PluginToolMetadataRegistration>();
  for (const { pluginId, metadata } of entries) {
    byOwnerAndName.set(buildPluginToolMetadataKey(pluginId, metadata.toolName), metadata);
  }
  return (pluginId: string, toolName: string) =>
    byOwnerAndName.get(buildPluginToolMetadataKey(pluginId, toolName));
}

export function getPluginToolSideEffectOwnerKey(tool: AnyAgentTool): string | undefined {
  const meta = getPluginToolMeta(tool);
  const toolName = normalizeToolPolicyName(tool.name);
  return meta?.sideEffecting && toolName
    ? buildPluginToolMetadataKey(meta.pluginId, toolName)
    : undefined;
}

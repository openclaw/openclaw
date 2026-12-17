/** Plugin-owned MCP server connection resolver contracts. */
import type { AuthProfileAuthorization as McpConnectionAuthority } from "../agents/auth-profiles/authorization-contract.js";

export type McpServerConnectionResolveContext = {
  requesterSenderId: string;
  agentAccountId?: string;
  messageChannel?: string;
  requireLiveAuthority?: true;
};

export type McpServerConnectionResolved = {
  url: string;
  headers?: Record<string, string>;
  authority?: McpConnectionAuthority;
};

export type OpenClawPluginMcpServerConnectionResolver = {
  serverName: string;
  resolve: (
    ctx: McpServerConnectionResolveContext,
  ) => McpServerConnectionResolved | null | Promise<McpServerConnectionResolved | null>;
};

export type PluginMcpServerConnectionResolverRegistration = {
  pluginId: string;
  pluginName?: string;
  resolver: OpenClawPluginMcpServerConnectionResolver;
  source: string;
  rootDir?: string;
};

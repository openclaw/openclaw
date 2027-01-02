import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { BundleMcpDiagnostic } from "../plugins/bundle-mcp.types.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";

export type CodexMcpServersConfig = Record<string, Record<string, unknown>>;

export type LocalCodexMcpConnection = {
  signal: AbortSignal;
  bindingKey: string;
  projection?: object;
};

export type CodexBundleMcpThreadConfig = {
  configPatch?: {
    mcp_servers: CodexMcpServersConfig;
  };
  diagnostics: BundleMcpDiagnostic[];
  evaluated: boolean;
  fingerprint?: string;
  staticServerNames: string[];
  userStaticServerNames: string[];
};

export type LoadCodexBundleMcpThreadConfigParams = {
  workspaceDir: string;
  agentId?: string;
  oauthProjection?: {
    agentDir?: string;
    allowLiteralOAuthProjection: boolean;
    localCodex?: LocalCodexMcpConnection;
    onServerUnavailable?: (serverName: string, error: unknown) => void;
    signal?: AbortSignal;
  };
  preparationOnly?: true;
  cfg?: OpenClawConfig;
  toolsEnabled?: boolean;
  disableTools?: boolean;
  toolsAllow?: string[];
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
};

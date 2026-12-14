import type { TSchema } from "typebox";
import type { McpCodexToolApprovalMode, McpServerToolFilterConfig } from "../config/types.mcp.js";
import type {
  McpAppIcon,
  McpAppSettingsCapability,
  McpAppToolExtensions,
} from "../shared/mcp-app-extensions.js";
import type { McpCodexToolAnnotations } from "./mcp-codex-tool-approval.js";

export type McpServerCatalog = {
  serverName: string;
  safeServerName?: string;
  launchSummary: string;
  pluginId?: string;
  marketplace?: string;
  title?: string;
  icons?: McpAppIcon[];
  instructions?: string;
  settings?: McpAppSettingsCapability;
  toolCount: number;
  resources?: {
    listChanged?: boolean;
  };
  prompts?: {
    listChanged?: boolean;
  };
  tools?: {
    listChanged?: boolean;
    filteredCount?: number;
  };
  requestTimeoutMs?: number;
  supportsParallelToolCalls?: boolean;
  toolFilter?: McpServerToolFilterConfig;
  deniedToolNames?: string[];
  codexApprovalMode?: McpCodexToolApprovalMode;
};

export type McpCatalogTool = {
  serverName: string;
  safeServerName: string;
  toolName: string;
  title?: string;
  description?: string;
  inputSchema: TSchema;
  fallbackDescription: string;
  appExtensions?: McpAppToolExtensions;
  uiResourceUri?: string;
  uiVisibility?: Array<"app" | "model">;
  excludedFromOpenClawCatalog?: true;
  deniedBySession?: true;
  codexAnnotations?: McpCodexToolAnnotations;
  oauthConnectBootstrap?: true;
  closedWorld?: true;
};

export type McpToolCatalog = {
  version: number;
  generatedAt: number;
  servers: Record<string, McpServerCatalog>;
  tools: McpCatalogTool[];
  policyTools?: McpCatalogTool[];
  sessionDeniedTools?: McpCatalogTool[];
  appSignInRequired?: readonly string[];
  diagnostics?: readonly McpToolCatalogDiagnostic[];
};

export type McpToolCatalogDiagnostic = {
  serverName: string;
  safeServerName: string;
  launchSummary: string;
  message: string;
  promptMessage?: string;
};

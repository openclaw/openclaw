import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sanitizeServerName } from "./agent-bundle-mcp-names.js";
import type { SessionMcpRequesterScope } from "./agent-bundle-mcp-types.js";
import { markMcpOAuthAuthorizationLoss } from "./mcp-oauth-authorization-loss.js";

export type McpOAuthIdentity = {
  storeKey: string;
  principal: "operator" | "requester";
  serverName: string;
  serverUrl: string;
  configured?: boolean;
};

export function operatorMcpOAuthIdentity(
  serverName: string,
  serverUrl: string,
  cfg?: OpenClawConfig,
): McpOAuthIdentity {
  const safeServerName = sanitizeServerName(serverName, new Set<string>());
  const hash = sha256Hex(`${serverName}\0${serverUrl}`);
  return {
    storeKey: `${safeServerName}-${hash.slice(0, 16)}`,
    principal: "operator",
    serverName,
    serverUrl,
    ...(cfg ? { configured: Object.hasOwn(cfg.mcp?.servers ?? {}, serverName) } : {}),
  };
}

export function mcpOAuthCliLoginSteps(identity: McpOAuthIdentity): string | undefined {
  if (identity.principal !== "operator") {
    return undefined;
  }
  const login = formatCliCommand(`openclaw mcp login ${quoteCliArg(identity.serverName)}`);
  return `run ${login} (works while the Gateway runs), or ask the agent to connect in a direct chat`;
}

function mcpOAuthSettingsHint(identity: McpOAuthIdentity): string {
  return identity.configured === false
    ? "Select Connect on the plugin's page in Settings"
    : "Sign in from Settings → MCP";
}

function mcpOAuthPromptSignInHint(identity: McpOAuthIdentity): string {
  return identity.principal === "requester"
    ? "Reconnect from the channel through the MCP connect flow."
    : `${mcpOAuthSettingsHint(identity)}, or ask the agent to connect in a direct chat.`;
}

function mcpOAuthSignInHint(identity: McpOAuthIdentity): string {
  if (identity.principal === "requester") {
    return mcpOAuthPromptSignInHint(identity);
  }
  const steps = mcpOAuthCliLoginSteps(identity);
  return `${mcpOAuthSettingsHint(identity)}, or from the Gateway's terminal: ${steps}.`;
}

export class McpOAuthDiagnosticError extends Error {
  readonly promptMessage: string;

  constructor(identity: McpOAuthIdentity, reason: string, options?: ErrorOptions) {
    super(`MCP server "${identity.serverName}" ${reason} ${mcpOAuthSignInHint(identity)}`, options);
    this.promptMessage = `${reason} ${mcpOAuthPromptSignInHint(identity)}`;
    markMcpOAuthAuthorizationLoss(this);
  }
}

export function requesterMcpOAuthIdentity(
  serverName: string,
  serverUrl: string,
  scope: SessionMcpRequesterScope,
): McpOAuthIdentity {
  const operator = operatorMcpOAuthIdentity(serverName, serverUrl);
  const requesterHash = sha256Hex(
    `${scope.messageChannel ?? ""}\0${scope.agentAccountId ?? ""}\0${scope.requesterSenderId}`,
  );
  return {
    ...operator,
    storeKey: `${operator.storeKey}-r-${requesterHash.slice(0, 16)}`,
    principal: "requester",
  };
}

export function requesterMcpOAuthStoreKeyPrefix(serverName: string, serverUrl: string): string {
  return `${operatorMcpOAuthIdentity(serverName, serverUrl).storeKey}-r-`;
}

export function mcpOAuthStoreKeyFromLegacyFileName(fileName: string): string | null {
  return /^[A-Za-z][A-Za-z0-9_-]{0,29}-[0-9a-f]{16}\.json$/u.test(fileName)
    ? fileName.slice(0, -".json".length)
    : null;
}

import type { TranslationMap } from "../lib/types.ts";
import { mcpRuntimeCopy } from "./en-mcp.ts";
import { en } from "./en.ts";

const enMcp = {
  mcpServers: {
    signIn: "Sign in",
    signInNamed: "Sign in to {name}",
    authenticationSaved: "Signed in",
    signInFailed: "Couldn’t sign in. Check the MCP server settings and try again.",
    signInExpired: "This sign-in session ended. Close the dialog and sign in again.",
    profileSignIn: "Sign in through the linked account in Models.",
    requesterSignIn: "Each person signs in to this MCP server in Chat.",
    add: "Add server",
    adding: "Adding…",
    nameLabel: "Name",
    transportLabel: "Transport",
    transportStreamableHttp: "Streamable HTTP",
    transportSse: "SSE",
    transportStdio: "Stdio",
    targetLabel: "URL or command",
    nameInvalid: mcpRuntimeCopy.mcpServers.nameInvalid,
    targetInvalid: mcpRuntimeCopy.mcpServers.targetInvalid,
    sessionEnableFailed: mcpRuntimeCopy.mcpServers.sessionEnableFailed,
    sessionChanged: mcpRuntimeCopy.mcpServers.sessionChanged,
    sessionUnavailable: mcpRuntimeCopy.mcpServers.sessionUnavailable,
    nameTaken: mcpRuntimeCopy.mcpServers.nameTaken,
    missing: mcpRuntimeCopy.mcpServers.missing,
    missingTransport: "No URL or command",
    addedSuccess: "Added MCP server {name}.",
    enabledSuccess: "Enabled MCP server {name}.",
    disabledSuccess: "Disabled MCP server {name}.",
    removedSuccess: "Removed MCP server {name}.",
    configUnavailable: mcpRuntimeCopy.mcpServers.configUnavailable,
    connectRequired: "Reconnect to the Gateway to change MCP servers.",
    adminRequired: "Only admins can change MCP servers. Ask an admin to make the change.",
    removeNamed: "Remove {name}",
    removeConfirmTitle: "Remove {name}?",
    removeConfirmMessage:
      "This deletes the server’s saved command or URL, arguments, headers, and environment. You can’t undo this.",
    statusToolsListed: "Tools listed",
    statusFailing: "Issue reported",
    statusNoTools: "No tools in this session",
    statusPending: "Not connected yet",
    pendingHint: "Connects the next time an agent uses it.",
    noToolsHint: "No tools from this server in this session. It may be failing or have none.",
    signInHint: "Anyone allowed to use this Gateway connection can use the account you connect.",
    noToolsSignInHint:
      "This session has no tools from the server yet. Anyone allowed to use this Gateway connection can use the account you connect.",
    missingScopesSignInHint:
      "This sign-in doesn’t include every allowed scope. Sign in again to ask for the rest. Anyone allowed to use this Gateway connection can use the account you connect.",
    tools: "Tools",
    fieldCommand: "Command",
    commandRequired:
      "OpenClaw kept the previous command because this MCP server needs one to start. Enter a replacement command.",
    fieldArgs: "Arguments",
    fieldArgsHint: "One per line.",
    fieldCwd: "Working directory",
    fieldEnv: "Environment",
    fieldUrl: "URL",
    fieldHeaders: "Headers",
    fieldOauth: "OAuth sign-in",
  },
  mcpPage: mcpRuntimeCopy.mcpPage,
} satisfies TranslationMap;

export const registerMcpManagementEnglish = Object.assign(
  () => {
    Object.assign(en.mcpServers, enMcp.mcpServers);
    Object.assign(en.mcpPage, enMcp.mcpPage);
  },
  { catalog: enMcp },
);

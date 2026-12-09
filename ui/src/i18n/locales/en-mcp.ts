import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Submission and config validation run before the optional editors load.
// Keep their errors and early MCP page labels available during locale warm-up.
export const mcpRuntimeCopy = {
  mcpServers: {
    nameInvalid:
      "Start the name with A–Z, a–z, or 0–9. After that, you can also use dots, dashes, and underscores.",
    targetInvalid:
      "For Streamable HTTP or SSE, enter an HTTP or HTTPS URL. For Stdio, enter a command line with matching quotes if needed.",
    sessionEnableFailed:
      "The server was saved but is still disabled. Couldn’t enable it for this session. {error}",
    sessionChanged: "The active session changed before OpenClaw could enable the server.",
    sessionUnavailable: "Couldn’t open the active session. Refresh and try again.",
    nameTaken: "An MCP server named “{name}” already exists. Choose an unused name.",
    missing: "Couldn’t find MCP server “{name}” in the settings returned by the Gateway.",
    configUnavailable: "Couldn’t confirm the MCP server change.",
  },
  mcpPage: {
    settings: "Settings",
    apps: "MCP Apps",
    operatorCommands: "Command line",
  },
} satisfies TranslationMap;

export function registerMcpEnglish(): void {
  Object.assign(en.mcpServers, mcpRuntimeCopy.mcpServers);
  Object.assign(en.mcpPage, mcpRuntimeCopy.mcpPage);
}

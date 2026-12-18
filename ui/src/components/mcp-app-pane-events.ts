import type { ContentBlock } from "@modelcontextprotocol/client";

export const WIDGET_PROMPT_EVENT = "openclaw-widget-prompt";
export type WidgetPromptEventDetail = {
  text: string;
  widgetPrompt?: true;
};

export const MCP_APP_MESSAGE_EVENT = "openclaw-mcp-app-message";
export const MCP_APP_CONTEXT_EVENT = "openclaw-mcp-app-context";
export const MCP_APP_FILE_OPEN_EVENT = "openclaw-mcp-app-file-open";
export type McpAppMessageEventDetail = {
  sessionKey: string;
  viewId: string;
  content: ContentBlock[];
  target: "active" | "new";
  respond: (accepted: boolean) => void;
};
export type McpAppContextState = {
  updateId: string;
  content?: ContentBlock[];
  structuredContent?: Record<string, unknown>;
} | null;
export type McpAppContextEventDetail = {
  sessionKey: string;
  viewId: string;
  state: McpAppContextState;
};
export type McpAppFileOpenEventDetail = {
  sessionKey: string;
  viewId: string;
  path: string;
  name: string;
  respond: (accepted: boolean) => void;
};

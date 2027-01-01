export type AgentRunTerminalReplySnapshot =
  | { disposition: "visible"; text: string; modelRouteChange?: string; modelFallback?: true }
  | { disposition: "silent" }
  | { disposition: "empty"; code?: "message-tool-not-called"; modelFallback?: true };

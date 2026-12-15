export type AgentRunTerminalReplySnapshot =
  | { disposition: "visible"; text: string; truncated?: true; modelRouteChange?: string }
  | { disposition: "silent" }
  | { disposition: "empty"; code?: "message-tool-not-called" };
